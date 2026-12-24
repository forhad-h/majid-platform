/**
 * Plan 16's demo: three regions, active-active. One edge agent records a signed fix
 * every 200 ms and uploads to region a, its preferred region. Then region a goes
 * away at once (broker, MirrorMaker 2, gateway and writer killed). The agent fails
 * over to region b and keeps reporting; region a comes back, the agent returns to
 * it, and every region ends up with every fix.
 *
 * Checks: failover in under 60 seconds, no fix lost in any region, the agent back
 * on region a, nothing left in its buffer. Writes .tmp/regions/report.json.
 *
 *   make regions-up && make regions-demo
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { EdgeAgent } from "../../services/edge-agent/src/agent.ts";
import { FixBuffer } from "../../services/edge-agent/src/buffer.ts";
import { failoverSender, gatewayPool } from "../../services/edge-agent/src/transport.ts";
import { Uploader, type SendBatch } from "../../services/edge-agent/src/uploader.ts";
import { Observer, RegionStack, percentile, waitFor } from "./harness.ts";
import { REGIONS } from "./topology.ts";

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
say("all three regions up (gateway and writer each)");

const observer = new Observer(["b", "c"], device.source);
await observer.start();

// The edge agent, as services/edge-agent runs it, with three regional gateways.
const bufferPath = join(work, `${device.deviceId}.sqlite`);
rmSync(bufferPath, { force: true });
const buffer = new FixBuffer(bufferPath);
const agent = new EdgeAgent({ deviceId: device.deviceId, source: device.source, externalId: device.deviceId, assetType: "vehicle" }, device.signingKey, buffer);
const regions = gatewayPool({
  urls: stack.gatewayUrls(),
  tls: device.tls,
  intervalMs: 1000,
  onSwitch: (e) => say(`agent: ${e.reason} ${e.from?.name} -> ${e.to.name} (${e.detail})`),
}).start();
const acked = new Map<string, { region: string; at: number }>();
const acks: { region: string; at: number }[] = [];
const inner = failoverSender(regions, device.tls);
const send: SendBatch = async (events, key) => {
  const r = await inner(events, key);
  if (r.status >= 200 && r.status < 300) {
    const at = Date.now();
    for (const e of events as { event_id: string }[]) acked.set(e.event_id, { region: r.region!, at });
    acks.push({ region: r.region!, at });
  }
  return r;
};
const uploader = new Uploader(buffer, send, device.deviceId, 200);

let recording = true;
const recorder = (async () => {
  while (recording) {
    await agent.record(Date.now());
    await sleep(200);
  }
})();
let uploading = true;
const upload = (async () => {
  while (uploading) {
    await uploader.flush().catch(() => false);
    await sleep(250);
  }
})();

say(`edge agent recording every 200 ms, uploading to ${regions.current().name}`);
await sleep(STEADY_MS);

// Region a goes away.
const sentToABeforeKill = [...acked].filter(([, v]) => v.region === "a").map(([id]) => id);
const killAt = Date.now();
await stack.killRegion("a");
say("region a killed: broker, MirrorMaker 2, gateway and writer");
const notYetInB = sentToABeforeKill.filter((id) => !observer.seenIn("b", killAt).has(id));
await waitFor("first fix accepted by another region", () => acks.some((a) => a.at > killAt && a.region !== "a"), RTO_LIMIT_MS, 50).catch(() => {});
const firstElsewhere = acks.find((a) => a.at > killAt && a.region !== "a");
const rtoMs = firstElsewhere ? firstElsewhere.at - killAt : null;
say(rtoMs === null ? "no region took over within 60 s" : `region ${firstElsewhere!.region} took over after ${rtoMs} ms`);
await sleep(OUTAGE_MS);

// Region a comes back.
const restoreAt = Date.now();
await stack.restoreRegion("a");
say(`region a restored in ${Date.now() - restoreAt} ms`);
await waitFor("agent back on region a", () => acks.some((x) => x.at > restoreAt && x.region === "a"), 60_000, 100).catch(() => {});
const backOnA = acks.find((x) => x.at > restoreAt && x.region === "a");
await sleep(AFTER_MS);

recording = false;
await recorder;
await waitFor("buffer empty", () => buffer.pending() === 0, 60_000, 100).catch(() => {});
uploading = false;
await upload;
regions.stop();
say(`recorded ${agent.recorded} fixes; ${buffer.pending()} left in the buffer`);

// Every region should converge on every fix.
const converge = Date.now();
const stored: Record<string, number> = {};
await waitFor(
  "every region stores every fix",
  async () => {
    for (const r of REGIONS) stored[r] = await stack.stored(r, device.source);
    return REGIONS.every((r) => stored[r] === agent.recorded);
  },
  120_000,
  500,
).catch(() => {});
const convergedMs = Date.now() - converge;
for (const r of REGIONS) stored[r] = await stack.stored(r, device.source);

const lags = observer.copyLagsMs();
const published = new Map<string, number>();
for (const list of observer.seen.values()) for (const from of new Set(list.map((s) => s.from))) published.set(from, (published.get(from) ?? 0) + 1);

const checks = [
  { name: "failover under 60 s", ok: rtoMs !== null && rtoMs < RTO_LIMIT_MS, detail: rtoMs === null ? "no failover" : `${rtoMs} ms` },
  ...REGIONS.map((r) => ({ name: `region ${r} stores every fix`, ok: stored[r] === agent.recorded, detail: `${stored[r]} of ${agent.recorded}` })),
  { name: "agent back on region a", ok: backOnA !== undefined, detail: backOnA ? `${backOnA.at - restoreAt} ms after the restore began` : "never" },
  { name: "agent buffer empty", ok: buffer.pending() === 0, detail: `${buffer.pending()} left` },
];
const report = {
  scenario: "region a killed under load, then restored",
  at: new Date(t0).toISOString(),
  regions: REGIONS,
  fixes_recorded: agent.recorded,
  failover_ms: rtoMs,
  failover_to: firstElsewhere?.region ?? null,
  failback_ms: backOnA ? backOnA.at - restoreAt : null,
  // Fixes region a had accepted but not yet copied to b when it died: safe on a's
  // disk and copied once it was back, but lost if a's disk had gone too.
  not_yet_copied_at_kill: notYetInB.length,
  copy_lag_ms: { p50: percentile(lags, 50), p99: percentile(lags, 99), max: lags.at(-1) ?? null, samples: lags.length },
  // Accepted by more than one region: a batch whose answer was lost before the switch. Stored once.
  published_by_region: Object.fromEntries(published),
  stored,
  converged_ms: convergedMs,
  checks,
  pass: checks.every((c) => c.ok),
};
writeFileSync(join(work, "report.json"), `${JSON.stringify(report, null, 2)}\n`);

await observer.stop();
buffer.close();
await stack.shutdown();
console.log("");
for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}: ${c.detail}`);
console.log(
  `copy lag p50 ${report.copy_lag_ms.p50} ms, p99 ${report.copy_lag_ms.p99} ms; ${report.not_yet_copied_at_kill} fixes not yet copied out of region a when it died`,
);
console.log(`report: ${join(work, "report.json")}`);
process.exit(report.pass ? 0 : 1);

