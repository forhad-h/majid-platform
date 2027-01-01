/**
 * Checks the platform's schema registry calls against a real registry (the
 * production one, deploy/helm/schema-registry), as region b of two; region a is
 * an in-memory registry that can be taken down:
 *
 *   before  - with a down, the telemetry schema is registered here with an id
 *             from b's block; with a up, a new schema registered at a arrives here
 *             with a's id (an import with an explicit id); two versions copied
 *             from a keep their ids and versions; two histories that diverged
 *             (each side added its own version) settle on the same order here
 *             and at a; the same schema under a second subject keeps its id.
 *   after   - (run once a node has been lost) every subject still holds the same
 *             ids, and a new registration still gets the next id in b's block.
 *
 *   node --import tsx scripts/registry-check.ts before|after <registry url> <state file>
 *
 * Prints one "registry check: ok: ..." line per step; exits non-zero on failure.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { copySchemas, idBlock, registerSchema, SchemaRegistryClient, TELEMETRY_COMPATIBILITY, TELEMETRY_SUBJECT, type RegionRegistry } from "@majid/kafka";
import { TELEMETRY_PROTO } from "@majid/contracts";
import { fakeRegistry } from "../packages/kafka/src/fake-registry.ts";

const [phase = "", url = "", stateFile = ""] = process.argv.slice(2);
if (!url || !stateFile || !["before", "after"].includes(phase)) {
  console.error("usage: registry-check.ts before|after <registry url> <state file>");
  process.exit(2);
}

const here = new SchemaRegistryClient({ url, timeoutMs: 10_000 });
const blockA = idBlock(0);
const blockB = idBlock(1);
const ok = (msg: string) => console.log(`registry check: ok: ${msg}`);
const fail = (msg: string): never => {
  console.error(`registry check: FAIL: ${msg}`);
  process.exit(1);
};
const inB = (id: number) => id >= blockB.first && id <= blockB.last;
// Each run's schemas are its own (the package names the run): the registry keeps one
// id per schema text across subjects.
let runId = "";
const proto = (name: string, fields: string[]) =>
  ({ schema: `syntax = "proto3";\npackage check.r${runId};\nmessage ${name} {\n${fields.map((f, i) => `  ${f} = ${i + 1};`).join("\n")}\n}\n`, schemaType: "PROTOBUF" }) as const;
const ids = async (registry: SchemaRegistryClient, subject: string) => {
  const out: number[] = [];
  for (const v of await registry.listVersions(subject)) out.push((await registry.getVersion(subject, v)).id);
  return out;
};

// A unique suffix, so the check can run again against the same registry.
type State = { run: string; subjects: Record<string, number[]> };

/** A direct call first, so a registry that can't be reached fails with its cause. */
async function reachable() {
  try {
    await here.listSubjects();
    await here.setCompatibility(`check-probe-value`, "BACKWARD");
  } catch (e) {
    const cause = (e as { cause?: unknown }).cause;
    fail(`${url} did not answer: ${(e as Error).message}${cause ? ` (${String((cause as Error).message ?? cause)})` : ""}`);
  }
}

async function before() {
  await reachable();
  const run = Date.now().toString(36);
  runId = run;
  const a = fakeRegistry("http://region-a");
  // Region a holds what this registry holds, as the state mirror keeps regions in
  // step (and a rerun against the same registry then meets no ids it has used).
  const seeded = await copySchemas(here, a.client, { settle: true });
  if (seeded.conflicts.length > 0) fail(`could not seed region a: ${JSON.stringify(seeded.conflicts)}`);
  const regions: RegionRegistry[] = [
    { region: "a", client: a.client, block: blockA, local: false },
    { region: "b", client: here, block: blockB, local: true },
  ];

  // 1. Region a down: the telemetry schema is registered here, in b's block.
  a.state.down = true;
  const telemetry = await registerSchema(here, TELEMETRY_SUBJECT, { schema: TELEMETRY_PROTO, schemaType: "PROTOBUF" }, TELEMETRY_COMPATIBILITY, regions);
  if (!(telemetry.registeredIn === "b" && inB(telemetry.id)) && telemetry.registeredIn !== undefined)
    fail(`telemetry registered in ${telemetry.registeredIn}, id ${telemetry.id}`);
  ok(`with region a down, ${TELEMETRY_SUBJECT} is held here with id ${telemetry.id} (${inB(telemetry.id) ? "b's block" : "already held"})`);

  // 2. Region a up: a new schema is registered there and arrives here with a's id.
  a.state.down = false;
  const alerts = `check-alerts-${run}-value`;
  const reg = await registerSchema(here, alerts, proto("Alert", ["string id"]), "BACKWARD", regions);
  if (reg.registeredIn !== "a" || reg.id > blockA.last) fail(`${alerts} registered in ${reg.registeredIn} with id ${reg.id}, expected region a's block`);
  const held = await here.getVersion(alerts, 1);
  if (held.id !== reg.id) fail(`${alerts} holds id ${held.id} here, ${reg.id} at a`);
  ok(`a schema registered at region a (id ${reg.id}) is held here with the same id`);

  // 3. Two versions copied from a keep their ids and versions.
  const copied = `check-copied-${run}-value`;
  await a.client.setCompatibility(copied, "BACKWARD");
  const c1 = await a.client.register(copied, proto("Copied", ["string id"]));
  const c2 = await a.client.register(copied, proto("Copied", ["string id", "double speed"]));
  const result = await copySchemas(a.client, here, { subjects: [copied] });
  if (result.conflicts.length > 0) fail(`copy conflicts: ${JSON.stringify(result.conflicts)}`);
  const copiedIds = await ids(here, copied);
  if (JSON.stringify(copiedIds) !== JSON.stringify([c1, c2])) fail(`${copied} holds ${JSON.stringify(copiedIds)} here, ${JSON.stringify([c1, c2])} at a`);
  ok(`two versions copied from region a keep their ids (${c1}, ${c2}) and versions`);

  // 4. Diverged histories: each side adds its own version 2; both settle on one order.
  const split = `check-split-${run}-value`;
  await a.client.setCompatibility(split, "BACKWARD");
  await a.client.register(split, proto("Split", ["string id"]));
  await copySchemas(a.client, here, { subjects: [split] });
  await registerSchema(here, split, proto("Split", ["string id", "string from_a"]), "BACKWARD", [regions[0]!]);
  await registerSchema(here, split, proto("Split", ["string id", "string from_b"]), "BACKWARD", [regions[1]!]);
  await copySchemas(a.client, here, { subjects: [split], settle: true });
  await copySchemas(here, a.client, { subjects: [split], settle: true });
  const [hereIds, aIds] = [await ids(here, split), await ids(a.client, split)];
  if (hereIds.length !== 3 || JSON.stringify(hereIds) !== JSON.stringify(aIds))
    fail(`${split} did not settle: here ${JSON.stringify(hereIds)}, at a ${JSON.stringify(aIds)}`);
  ok(`histories that diverged settle on the same three versions here and at a (${hereIds.join(", ")})`);

  // 5. The same schema under a second subject keeps its one id (bayt-al-hikma 0.26.0;
  // the registry refuses it another id).
  const twin = `check-twin-${run}-value`;
  const twinReg = await registerSchema(here, twin, proto("Alert", ["string id"]), "BACKWARD", regions);
  if (twinReg.id !== reg.id) fail(`the schema ${alerts} holds as id ${reg.id} got id ${twinReg.id} under ${twin}`);
  ok(`the same schema under a second subject keeps its id (${twinReg.id})`);

  const subjects: Record<string, number[]> = {};
  for (const s of [TELEMETRY_SUBJECT, alerts, copied, split, twin]) subjects[s] = await ids(here, s);
  writeFileSync(stateFile, JSON.stringify({ run, subjects } satisfies State));
}

async function after() {
  await reachable();
  const state = JSON.parse(readFileSync(stateFile, "utf8")) as State;
  runId = state.run;
  for (const [subject, expected] of Object.entries(state.subjects)) {
    const now = await ids(here, subject);
    if (JSON.stringify(now) !== JSON.stringify(expected)) fail(`${subject} holds ${JSON.stringify(now)}, held ${JSON.stringify(expected)} before`);
  }
  ok(`all ${Object.keys(state.subjects).length} subjects hold the same ids after losing a node`);
  const a = fakeRegistry("http://region-a");
  a.state.down = true;
  const regions: RegionRegistry[] = [
    { region: "a", client: a.client, block: blockA, local: false },
    { region: "b", client: here, block: blockB, local: true },
  ];
  const fresh = await registerSchema(here, `check-after-${state.run}-value`, proto("After", ["string id"]), "BACKWARD", regions);
  if (fresh.registeredIn !== "b" || !inB(fresh.id)) fail(`a new schema got id ${fresh.id} from ${fresh.registeredIn}`);
  ok(`a new schema still registers here, with id ${fresh.id} from b's block`);
}

await (phase === "before" ? before() : after()).catch((e: unknown) => fail((e as Error).stack ?? String(e)));
