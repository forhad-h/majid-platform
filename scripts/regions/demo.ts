/**
 * Plan 16's demo: three regions, active-active. One edge agent records a signed fix
 * every 200 ms and uploads to region a, its preferred region. Then region a goes
 * away at once (broker, MirrorMaker 2, gateway and writer killed). The agent fails
 * over to region b and keeps reporting; region a comes back, the agent returns to
 * it, and every region ends up with every fix.
 *
 * Checks: failover in under 60 seconds, no fix lost in any region, the agent back
 * on region a, nothing left in its buffer, and a vehicle state edit made in region
 * a before the outage and one made in region b during it in every region's
 * document, and a geofence and a device made in region a and changed in region b
 * during the outage, the same in every region. Schema ids are region a's in every
 * region's registry: the telemetry schema's, and a new schema registered in a
 * during the run reaches b and c with its id, and a gateway restarted in region c
 * while a (the leader registry) is down starts with c's copy. Writes
 * .tmp/regions/report.json.
 *
 *   make regions-up && make regions-demo
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SchemaRegistryClient, TELEMETRY_SUBJECT } from "@majid/kafka";
import { AgentDriver, Observer, RegionStack, converge, missingFixes, percentile, waitFor } from "./harness.ts";
import { PORTS, REGIONS, SCHEMA_LEADER } from "./topology.ts";

const env = process.env;
const STEADY_MS = Number(env.REGIONS_STEADY_MS ?? 15_000);
const OUTAGE_MS = Number(env.REGIONS_OUTAGE_MS ?? 20_000);
const AFTER_MS = Number(env.REGIONS_AFTER_MS ?? 15_000);
const RTO_LIMIT_MS = 60_000;

const work = resolve(env.REGIONS_WORK ?? ".tmp/regions");
mkdirSync(work, { recursive: true });
const t0 = Date.now();
const say = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${m}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const stack = new RegionStack(work, say);
await stack.prepare();
const run = Date.now().toString(36);
const device = await stack.device(`van-regions-${run}`, `regions-demo-${run}`);
for (const r of REGIONS) await stack.startRegion(r);
stack.superviseMirrors();
say("all three regions up (gateway and writer each)");

// One schema registry gives out ids (region a's); b and c hold copies with the same
// ids, so a record copied between regions means the same schema everywhere.
const telemetryIds = await stack.schemaIds(TELEMETRY_SUBJECT);
say(`telemetry schema ids: ${JSON.stringify(telemetryIds)}`);
const newSubject = `regions-demo-${run}-value`;
const newId = await new SchemaRegistryClient({ url: `http://localhost:${PORTS[SCHEMA_LEADER].schemaRegistry}` }).register(newSubject, {
  schema: `syntax = "proto3"; package regions_demo; message Probe${run.replace(/[^a-z0-9]/gi, "")} { string note = 1; }`,
  schemaType: "PROTOBUF",
});
const schemaCopyStart = Date.now();
let newIds: Record<string, number | null> = {};
const schemaCopied = await waitFor(
  "the new schema in every region's registry",
  async () => {
    newIds = await stack.schemaIds(newSubject);
    return REGIONS.every((r) => newIds[r] === newId);
  },
  30_000,
  500,
).then(
  () => true,
  () => false,
);
const schemaCopyMs = Date.now() - schemaCopyStart;
say(schemaCopied ? `a new schema registered in region a reached b and c with id ${newId} after ${schemaCopyMs} ms` : `the new schema did not reach every region: ${JSON.stringify(newIds)}`);

const observer = new Observer(["b", "c"], device.source);
await observer.start();

const driver = new AgentDriver(stack, device, REGIONS, { onSwitch: say }).start();
say(`edge agent recording every 200 ms, uploading to ${driver.regions.current().name}`);
await sleep(STEADY_MS);

// Vehicle state: a dispatcher in region a sets the van's driver before the outage.
const assetKey = `${device.source}:${device.deviceId}`;
await stack.editState("a", assetKey, { driver: "Lina", status: "en_route" });
say("vehicle state edited in region a (driver, status)");
// Geofences and devices: a dispatcher in region a draws a depot, and a spare van is
// registered in region a only.
const fenceId = await stack.createGeofence("a", `Depot ${run}`, 8.54, 47.37);
const spare = `van-spare-${run}`;
await stack.registerIn("a", spare, device.source);
say("geofence drawn and spare van registered in region a");
// Both reach region b before a goes away (the outbox relay, then MirrorMaker 2):
// what b changes during the outage must already exist there.
const copyStart = Date.now();
await waitFor("the depot and the spare van in region b", async () => (await stack.geofenceName("b", fenceId)) !== null && (await stack.deviceStatus("b", spare)) === "active", 60_000, 250);
say(`geofence and spare van reached region b after ${Date.now() - copyStart} ms`);

// Region a goes away.
const killAt = Date.now();
const acceptedByA = [...driver.accepted].filter(([, a]) => a.region === "a").map(([id]) => id);
await stack.killRegion("a");
say("region a killed: broker, MirrorMaker 2, gateway and writer");
// A gateway starting in region c while the leader registry is down (a new pod, a
// deploy) takes the telemetry schema's id from c's copy.
const restartAt = Date.now();
await stack.restart("c", "gateway");
const gatewayStartedWithoutLeader = await stack.waitGatewayReady("c").then(
  () => true,
  () => false,
);
say(gatewayStartedWithoutLeader ? `gateway c restarted with region a down, ready after ${Date.now() - restartAt} ms` : "gateway c did not start with region a down");
// Fixes a had accepted that b had not seen when a died: they waited on a's disk.
const inB = observer.seenIn("b", killAt);
const notYetCopied = acceptedByA.filter((id) => !inB.has(id)).length;
await waitFor("another region accepting fixes", () => driver.firstAck(killAt, (a) => a.region !== "a") !== undefined, RTO_LIMIT_MS, 50).catch(() => {});
const firstElsewhere = driver.firstAck(killAt, (a) => a.region !== "a");
const rtoMs = firstElsewhere ? firstElsewhere.at - killAt : null;
say(rtoMs === null ? "no region took over within 60 s" : `region ${firstElsewhere!.region} took over after ${rtoMs} ms`);
// While a is down, a dispatcher in region b adds a note.
await stack.editState("b", assetKey, { add_note: "rerouted while region a was down" });
say("vehicle state edited in region b (note)");
// Region b renames the depot and revokes the spare van, while a is down.
await stack.renameGeofence("b", fenceId, `Depot ${run} (north gate)`);
await stack.setDeviceStatus("b", spare, "revoked");
say("geofence renamed and spare van revoked in region b");
await sleep(OUTAGE_MS);

// Region a comes back.
const restoreAt = Date.now();
await stack.restoreRegion("a");
say(`region a restored in ${Date.now() - restoreAt} ms`);
await waitFor("agent back on region a", () => driver.firstAck(restoreAt, (a) => a.region === "a") !== undefined, 60_000, 100).catch(() => {});
const backOnA = driver.firstAck(restoreAt, (a) => a.region === "a");
await sleep(AFTER_MS);

await driver.stop();
const recorded = driver.agent.recorded;
say(`recorded ${recorded} fixes; ${driver.buffer.pending()} left in the buffer`);
const { stored, ms: convergedMs, ok: converged } = await converge(stack, device.source, recorded);
// Name what a region is missing: who accepted each lost fix and when, relative to the kill.
const missing = converged ? {} : await missingFixes(stack, driver, killAt);

// Every region ends up with both edits: a's from before the outage, b's from during it.
const stateStart = Date.now();
const stateOk = (st: Awaited<ReturnType<typeof stack.vehicleState>>) =>
  st?.driver === "Lina" && st.status === "en_route" && st.notes.includes("rerouted while region a was down");
const stateByRegion: Record<string, unknown> = {};
const stateConverged = await waitFor(
  "vehicle state in every region",
  async () => {
    for (const r of REGIONS) stateByRegion[r] = await stack.vehicleState(r, assetKey);
    return REGIONS.every((r) => stateOk(stateByRegion[r] as Awaited<ReturnType<typeof stack.vehicleState>>));
  },
  60_000,
  500,
).then(
  () => true,
  () => false,
);
const stateMs = Date.now() - stateStart;

// Every region ends up with b's rename and b's revocation.
const records: Record<string, { geofence: string | null; spare: string | null }> = {};
const recordsOk = (r: { geofence: string | null; spare: string | null } | undefined) => r?.geofence === `Depot ${run} (north gate)` && r.spare === "revoked";
await waitFor(
  "the geofence and the spare van in every region",
  async () => {
    for (const r of REGIONS) records[r] = { geofence: await stack.geofenceName(r, fenceId), spare: await stack.deviceStatus(r, spare) };
    return REGIONS.every((r) => recordsOk(records[r]));
  },
  60_000,
  500,
).catch(() => {});

const lags = observer.copyLagsMs();
const published: Record<string, number> = {};
for (const list of observer.seen.values()) for (const from of new Set(list.map((s) => s.from))) published[from] = (published[from] ?? 0) + 1;

const checks = [
  { name: "failover under 60 s", ok: rtoMs !== null && rtoMs < RTO_LIMIT_MS, detail: rtoMs === null ? "no failover" : `${rtoMs} ms` },
  ...REGIONS.map((r) => ({ name: `region ${r} stores every fix`, ok: stored[r] === recorded, detail: `${stored[r]} of ${recorded}` })),
  { name: "agent back on region a", ok: backOnA !== undefined, detail: backOnA ? `${backOnA.at - restoreAt} ms after the restore began` : "never" },
  { name: "agent buffer empty", ok: driver.buffer.pending() === 0, detail: `${driver.buffer.pending()} left` },
  {
    name: "telemetry schema id the same in every region",
    ok: REGIONS.every((r) => telemetryIds[r] !== null && telemetryIds[r] === telemetryIds[SCHEMA_LEADER]),
    detail: JSON.stringify(telemetryIds),
  },
  { name: "new schema copied to every region with its id", ok: schemaCopied, detail: schemaCopied ? `id ${newId} after ${schemaCopyMs} ms` : JSON.stringify(newIds) },
  { name: "gateway starts with the leader registry down", ok: gatewayStartedWithoutLeader, detail: gatewayStartedWithoutLeader ? "region c" : "not ready" },
  ...REGIONS.map((r) => ({
    name: `region ${r} has the renamed geofence and the revoked van`,
    ok: recordsOk(records[r]),
    detail: `geofence ${JSON.stringify(records[r]?.geofence ?? null)}, spare van ${records[r]?.spare ?? "missing"}`,
  })),
  ...REGIONS.map((r) => {
    const st = stateByRegion[r] as Awaited<ReturnType<typeof stack.vehicleState>>;
    return {
      name: `region ${r} has both vehicle state edits`,
      ok: stateOk(st),
      detail: st ? `driver ${st.driver ?? "none"}, status ${st.status}, ${st.notes.length} note(s)` : "no state",
    };
  }),
];
const report = {
  scenario: "region a killed under load, then restored",
  at: new Date(t0).toISOString(),
  regions: REGIONS,
  fixes_recorded: recorded,
  failover_ms: rtoMs,
  failover_to: firstElsewhere?.region ?? null,
  failback_ms: backOnA ? backOnA.at - restoreAt : null,
  // Accepted by region a but not yet copied to b when a died: safe on a's disk and
  // copied once it was back, but lost if a's disk had gone too.
  not_yet_copied_at_kill: notYetCopied,
  copy_lag_ms: { p50: percentile(lags, 50), p99: percentile(lags, 99), max: lags.at(-1) ?? null, samples: lags.length },
  // A fix accepted by two regions (its answer lost just before a switch) counts in both. Stored once.
  published_by_region: published,
  stored,
  missing,
  converged_ms: convergedMs,
  vehicle_state: { converged: stateConverged, ms: stateMs, by_region: stateByRegion },
  records: { geofence: fenceId, spare_van: spare, by_region: records },
  schemas: { leader: SCHEMA_LEADER, telemetry_ids: telemetryIds, copied_subject: newSubject, copied_id: newId, copy_ms: schemaCopied ? schemaCopyMs : null },
  checks,
  pass: checks.every((c) => c.ok),
};
writeFileSync(join(work, "report.json"), `${JSON.stringify(report, null, 2)}\n`);

await observer.stop();
driver.close();
await stack.shutdown();
console.log("");
for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}: ${c.detail}`);
console.log(`copy lag p50 ${report.copy_lag_ms.p50} ms, p99 ${report.copy_lag_ms.p99} ms; ${notYetCopied} fixes not yet copied out of region a when it died`);
for (const [r, list] of Object.entries(missing)) {
  for (const m of list) console.log(`region ${r} is missing the fix of ${m.ts}, accepted by ${m.acceptedBy ?? "nobody"} ${m.acceptedAfterMs ?? "?"} ms after the kill`);
}
console.log(`report: ${join(work, "report.json")}`);
process.exit(report.pass ? 0 : 1);
