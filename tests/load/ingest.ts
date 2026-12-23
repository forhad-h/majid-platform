/**
 * Plan 07 load test: how many telemetry events a second go from Kafka into
 * TimescaleDB, end to end through the real writer service.
 *
 * Starts `--writers` telemetry-writer processes in their own consumer group, then
 * produces `--events` v2 Protobuf fixes for `--assets` assets straight to
 * `telemetry.raw` as fast as `--producers` producers can (or at `--rate`), waits
 * until every fix is in the database, and reports:
 *   - produce rate (events/s into Kafka)
 *   - store rate (events/s into TimescaleDB, first to last insert)
 *   - end-to-end rate (first produce to last insert)
 *   - consumer lag at its peak
 *   - latency from produce to insert (p50, p95, p99), from `received_at - ts`
 *
 *   make up && npm run load:ingest -- --events 1000000 --writers 2
 *
 * Rows go under their own source (`load-<run>`) and are deleted afterwards unless
 * `--keep`. `--assert-rate N` fails the run if the store rate is below N.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { parseArgs } from "node:util";
import { assetKey, telemetryEncoder, Topics, type TelemetryEvent } from "@majid/contracts";
import { createPool } from "@majid/db";
import { createKafka, registerTelemetrySchema, schemaRegistryFromEnv, type Producer } from "@majid/kafka";

const { values: args } = parseArgs({
  options: {
    events: { type: "string", default: "1000000" },
    assets: { type: "string", default: "10000" },
    producers: { type: "string", default: "4" },
    "batch-size": { type: "string", default: "2000" },
    "in-flight": { type: "string", default: "4" },
    rate: { type: "string", default: "0" },
    writers: { type: "string", default: "2" },
    "writer-concurrency": { type: "string" },
    "writer-env": { type: "string", multiple: true, default: [] },
    "assert-rate": { type: "string" },
    report: { type: "string" },
    keep: { type: "boolean", default: false },
    "timeout-s": { type: "string", default: "600" },
  },
});
const EVENTS = Number(args.events);
const ASSETS = Number(args.assets);
const PRODUCERS = Number(args.producers);
const BATCH = Number(args["batch-size"]);
const IN_FLIGHT = Number(args["in-flight"]);
const RATE = Number(args.rate);
const WRITERS = Number(args.writers);
const run = `${Date.now().toString(36)}`;
const SOURCE = `load-${run}`;
const GROUP = `load-writer-${run}`;

const log = (...a: unknown[]) => console.log(`[load ${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Writers: the real service, in a consumer group of their own.

const writerEnv: Record<string, string> = {
  ...(process.env as Record<string, string>),
  WRITER_GROUP_ID: GROUP,
  WRITER_FROM_BEGINNING: "false",
  KAFKAJS_NO_PARTITIONER_WARNING: "1",
};
if (args["writer-concurrency"]) writerEnv.WRITER_CONCURRENCY = args["writer-concurrency"];
for (const kv of args["writer-env"] ?? []) {
  const i = kv.indexOf("=");
  writerEnv[kv.slice(0, i)] = kv.slice(i + 1);
}
const writers: ChildProcess[] = [];
for (let w = 0; w < WRITERS; w++) {
  // Node with the tsx loader directly (not npx), so SIGTERM reaches the writer itself.
  const child = spawn(process.execPath, ["--import", "tsx", "services/telemetry-writer/src/main.ts"], {
    env: writerEnv,
    stdio: ["ignore", "ignore", "inherit"],
  });
  writers.push(child);
}
const stopWriters = () => writers.forEach((w) => w.kill("SIGTERM"));
process.once("exit", stopWriters);

const pool = createPool(undefined, 4);
const kafka = createKafka(`load-${run}`);
const admin = kafka.admin();
await admin.connect();

async function groupLag(): Promise<number> {
  const [end, committed] = await Promise.all([
    admin.fetchTopicOffsets(Topics.TelemetryRaw),
    admin.fetchOffsets({ groupId: GROUP, topics: [Topics.TelemetryRaw] }),
  ]);
  const done = new Map(committed[0]?.partitions.map((p) => [p.partition, Number(p.offset)]) ?? []);
  return end.reduce((sum, p) => sum + Math.max(0, Number(p.high) - Math.max(0, done.get(p.partition) ?? 0)), 0);
}

const count = async () =>
  Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM telemetry WHERE source = $1", [SOURCE])).rows[0]!.n);

// ---------------------------------------------------------------------------
// Fleet: ASSETS assets spread over Europe, each fix 1 ms or more after its last.

const schemaId = await registerTelemetrySchema(schemaRegistryFromEnv());
const encode = telemetryEncoder("protobuf", schemaId);
const lastTs = new Float64Array(ASSETS);
const home = Array.from({ length: ASSETS }, (_, i) => ({ lat: 40 + ((i * 7919) % 2000) / 100, lon: -5 + ((i * 104729) % 3000) / 100 }));
let seq = 0;

function nextEvent(now: number): TelemetryEvent {
  const a = seq % ASSETS;
  const ts = Math.max(now, lastTs[a]! + 1);
  lastTs[a] = ts;
  seq += 1;
  const h = home[a]!;
  const drift = (seq / ASSETS) * 0.0005;
  return {
    schema_version: 1,
    event_id: `${SOURCE}:${a}:${ts}`,
    source: SOURCE,
    external_id: `a${a}`,
    asset_type: "vehicle",
    ts: new Date(ts).toISOString(),
    lat: h.lat + drift,
    lon: h.lon + drift,
    speed_mps: 12.5,
    heading_deg: 45,
    battery_pct: 80,
  };
}

// Warm-up: wait until every writer has joined the group (they start at the newest
// offset), then send one fix per asset so assets exist before timing.
log(`starting ${WRITERS} writer(s) in group ${GROUP}; ${cpus().length} CPUs`);
const warmDeadline = Date.now() + 120_000;
for (;;) {
  const g = (await admin.describeGroups([GROUP])).groups[0];
  if (g?.state === "Stable" && g.members.length === WRITERS) break;
  if (Date.now() > warmDeadline) throw new Error(`writers did not join group ${GROUP}: ${g?.state}`);
  await sleep(500);
}
await sleep(1000);
const warm = kafka.producer({ allowAutoTopicCreation: false });
await warm.connect();
for (let i = 0; i < ASSETS; i += BATCH) {
  const msgs = [];
  for (let k = i; k < Math.min(ASSETS, i + BATCH); k++) {
    const e = nextEvent(Date.now());
    msgs.push({ key: assetKey(e), value: encode(e) });
  }
  await warm.send({ topic: Topics.TelemetryRaw, messages: msgs });
}
while ((await count()) < ASSETS && Date.now() < warmDeadline) await sleep(500);
while ((await groupLag()) > 0 && Date.now() < warmDeadline) await sleep(500);
await warm.disconnect();
const base = await count();
log(`warm: ${base} rows for ${ASSETS} assets, lag 0`);

// ---------------------------------------------------------------------------
// Load

const producers: Producer[] = [];
for (let p = 0; p < PRODUCERS; p++) {
  const pr = kafka.producer({ allowAutoTopicCreation: false });
  await pr.connect();
  producers.push(pr);
}
const startSeq = seq;
const produceStart = Date.now();
let produced = 0;
let peakLag = 0;
const lagTimer = setInterval(() => {
  groupLag()
    .then((l) => (peakLag = Math.max(peakLag, l)))
    .catch(() => undefined);
}, 1000);

async function producerLoop(pr: Producer): Promise<void> {
  const inflight = new Set<Promise<unknown>>();
  while (seq - startSeq < EVENTS) {
    if (RATE > 0) {
      const due = produceStart + ((seq - startSeq) / RATE) * 1000;
      if (due > Date.now()) await sleep(due - Date.now());
    }
    const n = Math.min(BATCH, EVENTS - (seq - startSeq));
    const now = Date.now();
    const msgs = new Array(n);
    for (let k = 0; k < n; k++) {
      const e = nextEvent(now);
      msgs[k] = { key: assetKey(e), value: encode(e) };
    }
    const p = pr.send({ topic: Topics.TelemetryRaw, acks: -1, messages: msgs }).then(() => (produced += n));
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
    if (inflight.size >= IN_FLIGHT) await Promise.race(inflight);
  }
  await Promise.all(inflight);
}
await Promise.all(producers.map(producerLoop));
const produceEnd = Date.now();
const produceRate = produced / ((produceEnd - produceStart) / 1000);
log(`produced ${produced} in ${((produceEnd - produceStart) / 1000).toFixed(1)} s: ${Math.round(produceRate)} events/s`);
await Promise.all(producers.map((p) => p.disconnect()));

const deadline = Date.now() + Number(args["timeout-s"]) * 1000;
let lag = await groupLag();
while (lag > 0 && Date.now() < deadline) {
  await sleep(500);
  lag = await groupLag();
}
clearInterval(lagTimer);
const stored = (await count()) - base;

const stats = (
  await pool.query<{
    first: Date;
    last: Date;
    p50: number;
    p95: number;
    p99: number;
  }>(
    `SELECT min(received_at) AS first, max(received_at) AS last,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY lat_ms) AS p50,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY lat_ms) AS p95,
            percentile_cont(0.99) WITHIN GROUP (ORDER BY lat_ms) AS p99
     FROM (SELECT received_at, extract(epoch FROM received_at - ts) * 1000 AS lat_ms
           FROM telemetry WHERE source = $1 AND ts >= $2) t`,
    [SOURCE, new Date(produceStart)],
  )
).rows[0]!;
const storeSeconds = (stats.last.getTime() - stats.first.getTime()) / 1000;
const storeRate = stored / Math.max(storeSeconds, 0.001);
const e2eRate = stored / ((stats.last.getTime() - produceStart) / 1000);

const lines = [
  `### Ingest load test (${new Date().toISOString().slice(0, 16)}Z)`,
  "",
  `${EVENTS.toLocaleString("en-US")} v2 Protobuf events for ${ASSETS.toLocaleString("en-US")} assets, ${PRODUCERS} producers, ${WRITERS} writer process(es), ${cpus().length} CPUs.`,
  "",
  "| Measure | Result |",
  "|---|---|",
  `| Produced to Kafka | ${Math.round(produceRate).toLocaleString("en-US")} events/s |`,
  `| Stored in TimescaleDB | ${Math.round(storeRate).toLocaleString("en-US")} events/s (${stored.toLocaleString("en-US")} rows in ${storeSeconds.toFixed(1)} s) |`,
  `| End to end (first produce to last insert) | ${Math.round(e2eRate).toLocaleString("en-US")} events/s |`,
  `| Peak consumer lag | ${peakLag.toLocaleString("en-US")} events |`,
  `| Produce to insert latency | p50 ${Math.round(stats.p50)} ms, p95 ${Math.round(stats.p95)} ms, p99 ${Math.round(stats.p99)} ms |`,
  "",
];
const report = lines.join("\n");
console.log(report);
if (args.report) writeFileSync(args.report, report);

if (!args.keep) {
  await pool.query("DELETE FROM telemetry WHERE source = $1", [SOURCE]);
  await pool.query("DELETE FROM assets WHERE source = $1", [SOURCE]);
}
stopWriters();
await admin.disconnect();
await pool.end();

let failed = false;
if (stored !== EVENTS) {
  console.error(`expected ${EVENTS} rows, found ${stored}${lag > 0 ? ` (lag ${lag} at timeout)` : ""}`);
  failed = true;
}
if (args["assert-rate"] && storeRate < Number(args["assert-rate"])) {
  console.error(`store rate ${Math.round(storeRate)} events/s is below ${args["assert-rate"]}`);
  failed = true;
}
process.exit(failed ? 1 : 0);
