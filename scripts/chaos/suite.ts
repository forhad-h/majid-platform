/**
 * Plan 17's chaos suite on the three local regions (`make regions-up`): five faults,
 * each under load from real edge agents, each with pass/fail checks on data loss
 * and recovery time.
 *
 *   broker-partition   region a's broker freezes (connections hang) for 20 s
 *   region-failover    region c dies at once (broker, MirrorMaker 2, gateway, writer)
 *   network-partition  region a is cut off from b and c for 30 s; clients reach all three
 *   gateway-crash      region b's gateway is SIGKILLed and comes back 15 s later
 *   writer-crash       region c's writer is SIGKILLed and comes back 15 s later
 *
 * The same faults as Chaos Mesh experiments for a cluster are in deploy/chaos.
 * Writes .tmp/chaos/report.json and report.md; exits 1 if any check fails.
 *
 *   make regions-up && make chaos
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AgentDriver, RegionStack, converge, missingFixes, waitFor, type DeviceFiles } from "../regions/harness.ts";
import { REGIONS, type Region } from "../regions/topology.ts";

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}
interface Result {
  scenario: string;
  fault: string;
  /** The recovery time the scenario is judged on, in ms. */
  recovery_ms: number | null;
  recovery: string;
  /** From the end of the fault until every region held every fix. */
  caught_up_ms: number | null;
  fixes: number;
  lost: number;
  checks: Check[];
  pass: boolean;
  seconds: number;
  /** Services the supervisor restarted during the scenario (a crash, or MirrorMaker 2 failing its liveness check). */
  restarts?: string[];
}

const RECOVERY_LIMIT_MS = 60_000;
const env = process.env;
const only = env.CHAOS_ONLY?.split(",").filter(Boolean);
const work = resolve(env.CHAOS_WORK ?? ".tmp/chaos");
mkdirSync(work, { recursive: true });
const t0 = Date.now();
const say = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${m}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const run = Date.now().toString(36);

const stack = new RegionStack(work, say);
await stack.prepare();
for (const r of REGIONS) await stack.startRegion(r);
stack.superviseMirrors();
say("three regions up");

let n = 0;
async function device(): Promise<DeviceFiles> {
  n += 1;
  return stack.device(`van-chaos-${run}-${n}`, `chaos-${run}-${n}`);
}

/** Stops the drivers, waits for every region to hold every fix, and returns loss checks. */
async function settle(drivers: AgentDriver[]): Promise<{ checks: Check[]; fixes: number; lost: number; convergedMs: number; doneAt: number }> {
  await Promise.all(drivers.map((d) => d.stop()));
  const checks: Check[] = [];
  let fixes = 0;
  let lost = 0;
  let convergedMs = 0;
  for (const d of drivers) {
    const recorded = d.agent.recorded;
    fixes += recorded;
    const c = await converge(stack, d.device.source, recorded);
    convergedMs = Math.max(convergedMs, c.ms);
    // Name the missing fixes: who accepted each, and when (ms after the suite began).
    const missing = c.ok ? {} : await missingFixes(stack, d, t0);
    for (const r of REGIONS) {
      lost += Math.max(0, recorded - c.stored[r]!);
      const gone = (missing[r] ?? []).map((m) => `${m.ts} accepted by ${m.acceptedBy ?? "nobody"} at +${m.acceptedAfterMs ?? "?"} ms`);
      checks.push({
        name: `agent ${d.device.deviceId.split("-").pop()}: region ${r} stores every fix`,
        ok: c.stored[r] === recorded,
        detail: `${c.stored[r]} of ${recorded}${gone.length ? `; missing ${gone.join(", ")}` : ""}`,
      });
    }
    checks.push({ name: `agent ${d.device.deviceId.split("-").pop()}: buffer empty`, ok: d.buffer.pending() === 0, detail: `${d.buffer.pending()} left` });
    d.close();
  }
  return { checks, fixes, lost, convergedMs, doneAt: Date.now() };
}

function rtoCheck(name: string, ms: number | null): Check {
  return { name, ok: ms !== null && ms < RECOVERY_LIMIT_MS, detail: ms === null ? "never" : `${ms} ms` };
}

/** A fault on the preferred region: the agent fails over, the region recovers, the agent comes back. */
async function failoverScenario(
  scenario: string,
  fault: string,
  order: Region[],
  inject: () => Promise<void> | void,
  recover: () => Promise<void> | void,
  holdMs: number,
): Promise<Result> {
  const started = Date.now();
  const home = order[0]!;
  const d = new AgentDriver(stack, await device(), order, { onSwitch: say }).start();
  await sleep(8_000);
  const faultAt = Date.now();
  await inject();
  say(`${scenario}: ${fault}`);
  await waitFor("another region accepting", () => d.firstAck(faultAt, (a) => a.region !== home) !== undefined, RECOVERY_LIMIT_MS, 50).catch(() => {});
  const away = d.firstAck(faultAt, (a) => a.region !== home);
  const rto = away ? away.at - faultAt : null;
  say(`${scenario}: ${away ? `region ${away.region} took over after ${rto} ms` : "no region took over"}`);
  await sleep(holdMs);
  const recoverAt = Date.now();
  await recover();
  await waitFor(`agent back on ${home}`, () => d.firstAck(recoverAt, (a) => a.region === home) !== undefined, RECOVERY_LIMIT_MS, 100).catch(() => {});
  const back = d.firstAck(recoverAt, (a) => a.region === home);
  await sleep(5_000);
  const s = await settle([d]);
  const caughtUp = s.lost === 0 ? s.doneAt - recoverAt : null;
  const checks = [
    rtoCheck("failover under 60 s", rto),
    { name: `agent back on region ${home}`, ok: back !== undefined, detail: back ? `${back.at - recoverAt} ms after recovery began` : "never" },
    ...s.checks,
  ];
  return {
    scenario,
    fault,
    recovery_ms: rto,
    recovery: rto === null ? "no failover" : `failover in ${rto} ms`,
    caught_up_ms: caughtUp,
    fixes: s.fixes,
    lost: s.lost,
    checks,
    pass: checks.every((c) => c.ok),
    seconds: Math.round((Date.now() - started) / 1000),
  };
}

const scenarios: Record<string, () => Promise<Result>> = {
  "broker-partition": () =>
    failoverScenario(
      "broker-partition",
      "region a's broker frozen for 20 s (its gateway and writer stay up, connections hang)",
      ["a", "b", "c"],
      () => stack.pauseBroker("a"),
      () => stack.unpauseBroker("a"),
      20_000,
    ),

  "region-failover": () =>
    failoverScenario(
      "region-failover",
      "region c killed at once (broker, MirrorMaker 2, gateway, writer), restored after 20 s",
      ["c", "a", "b"],
      () => stack.killRegion("c"),
      () => stack.restoreRegion("c"),
      20_000,
    ),

  "gateway-crash": () =>
    failoverScenario(
      "gateway-crash",
      "region b's gateway SIGKILLed, restarted after 15 s",
      ["b", "a", "c"],
      () => stack.stop("b", "gateway"),
      async () => {
        stack.start("b", "gateway");
        await stack.waitGatewayReady("b");
      },
      15_000,
    ),

  "network-partition": async () => {
    const started = Date.now();
    const da = new AgentDriver(stack, await device(), ["a", "b", "c"], { onSwitch: say }).start();
    const db = new AgentDriver(stack, await device(), ["b", "c", "a"], { onSwitch: say }).start();
    await sleep(8_000);
    const cutAt = Date.now();
    stack.partition("a");
    say("network-partition: region a cut off from b and c for 30 s");
    await sleep(30_000);
    const healAt = Date.now();
    stack.heal("a");
    say("network-partition: healed");
    const during = (d: AgentDriver, r: Region) => d.acks.filter((x) => x.at > cutAt && x.at < healAt);
    const aDuring = during(da, "a");
    const bDuring = during(db, "b");
    const switches = da.regions.switches.length + db.regions.switches.length;
    await sleep(8_000);
    const stopAt = Date.now();
    const s = await settle([da, db]);
    // Recovery: from the heal until every region holds every fix.
    const recovered = stopAt + s.convergedMs - healAt;
    const checks: Check[] = [
      { name: "region a kept taking its agent's fixes", ok: aDuring.length > 0 && aDuring.every((x) => x.region === "a"), detail: `${aDuring.length} batches, all in a` },
      { name: "region b kept taking its agent's fixes", ok: bDuring.length > 0 && bDuring.every((x) => x.region === "b"), detail: `${bDuring.length} batches, all in b` },
      { name: "no client failed over", ok: switches === 0, detail: `${switches} switches` },
      rtoCheck("regions caught up within 60 s of the heal", s.lost === 0 ? recovered : null),
      ...s.checks,
    ];
    return {
      scenario: "network-partition",
      fault: "region a cut off from b and c for 30 s (MirrorMaker 2 links down both ways); clients still reach every region",
      recovery_ms: s.lost === 0 ? recovered : null,
      recovery: `caught up ${recovered} ms after the heal`,
      caught_up_ms: s.lost === 0 ? recovered : null,
      fixes: s.fixes,
      lost: s.lost,
      checks,
      pass: checks.every((c) => c.ok),
      seconds: Math.round((Date.now() - started) / 1000),
    };
  },

  "writer-crash": async () => {
    const started = Date.now();
    const d = new AgentDriver(stack, await device(), ["a", "b", "c"], { onSwitch: say }).start();
    await sleep(8_000);
    await stack.stop("c", "writer");
    say("writer-crash: region c's writer SIGKILLed for 15 s");
    await sleep(15_000);
    const restartAt = Date.now();
    stack.start("c", "writer");
    // Recovery: from the restart until c holds everything recorded before it.
    const target = d.agent.recorded;
    await waitFor("region c caught up", async () => (await stack.stored("c", d.device.source)) >= target, RECOVERY_LIMIT_MS, 250).catch(() => {});
    const caughtUp = (await stack.stored("c", d.device.source)) >= target ? Date.now() - restartAt : null;
    await sleep(5_000);
    const s = await settle([d]);
    const dupes = await stack.db("c").query<{ n: string }>(
      "SELECT count(*) AS n FROM (SELECT ts FROM telemetry WHERE source = $1 GROUP BY ts HAVING count(*) > 1) t",
      [d.device.source],
    );
    const checks: Check[] = [
      rtoCheck("region c caught up within 60 s of the restart", caughtUp),
      { name: "no fix stored twice in region c", ok: Number(dupes.rows[0]!.n) === 0, detail: `${dupes.rows[0]!.n} duplicates` },
      ...s.checks,
    ];
    return {
      scenario: "writer-crash",
      fault: "region c's writer SIGKILLed, restarted after 15 s",
      recovery_ms: caughtUp,
      recovery: caughtUp === null ? "did not catch up" : `caught up ${caughtUp} ms after the restart`,
      caught_up_ms: s.lost === 0 ? s.doneAt - restartAt : null,
      fixes: s.fixes,
      lost: s.lost,
      checks,
      pass: checks.every((c) => c.ok),
      seconds: Math.round((Date.now() - started) / 1000),
    };
  },
};

const results: Result[] = [];
for (const [name, scenario] of Object.entries(scenarios)) {
  if (only && !only.includes(name)) continue;
  say(`--- ${name}`);
  const restartsBefore = stack.restarts.length;
  try {
    results.push(await scenario());
    results.at(-1)!.restarts = stack.restarts.slice(restartsBefore).map((x) => (x.code === null ? `${x.service} (failed its liveness check)` : `${x.service} (exited ${x.code})`));
  } catch (err) {
    results.push({ scenario: name, fault: "", recovery_ms: null, recovery: "error", caught_up_ms: null, fixes: 0, lost: 0, checks: [{ name: "ran", ok: false, detail: String(err) }], pass: false, seconds: 0 });
  }
  const r = results.at(-1)!;
  say(`${r.pass ? "PASS" : "FAIL"} ${name}: ${r.recovery}, ${r.lost} lost of ${r.fixes}`);
}
await stack.shutdown();

const report = { at: new Date(t0).toISOString(), recovery_limit_ms: RECOVERY_LIMIT_MS, pass: results.length > 0 && results.every((r) => r.pass), results };
writeFileSync(join(work, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
const md = [
  `# Chaos suite: ${report.pass ? "all scenarios passed" : "FAILED"}`,
  "",
  `Run ${report.at} on three local regions (Redpanda and MirrorMaker 2 each), under load from edge agents recording a fix every 200 ms. Every scenario must lose no fix in any region and recover within ${RECOVERY_LIMIT_MS / 1000} s.`,
  "",
  "| Scenario | Fault | Recovery | All regions caught up | Fixes | Lost | Result |",
  "| --- | --- | --- | --- | ---: | ---: | --- |",
  ...results.map(
    (r) =>
      `| ${r.scenario} | ${r.fault} | ${r.recovery} | ${r.caught_up_ms === null ? "no" : `within ${Math.round(r.caught_up_ms / 100) / 10} s of the fault ending`} | ${r.fixes} | ${r.lost} | ${r.pass ? "pass" : "**fail**"} |`,
  ),
  "",
  ...results.flatMap((r) => [
    `## ${r.scenario}`,
    "",
    ...r.checks.map((c) => `- ${c.ok ? "✅" : "❌"} ${c.name}: ${c.detail}`),
    ...(r.restarts?.length ? [`- Restarted by the supervisor: ${r.restarts.join(", ")}`] : []),
    "",
  ]),
].join("\n");
writeFileSync(join(work, "report.md"), md);
console.log(`\n${md}`);
process.exit(report.pass ? 0 : 1);
