/**
 * Plan 08 demo: dashboard queries over 30 days answer from ClickHouse in under a
 * second. Seeds `--rows` synthetic fixes for `--assets` assets spread over the last
 * 30 days under the source `bench-analytics` (generated inside ClickHouse, so it
 * takes seconds), then times two dashboard queries several times each:
 *
 *   - daily summary for every source (daily rollup)
 *   - hourly fixes, distinct assets and speed for one source (hourly rollup)
 *
 * and, for comparison and not asserted, the hourly view computed from the raw fixes.
 *
 *   make up && npm run bench:analytics -- --rows 50000000 --assert-ms 1000
 *
 * Re-runs reuse the seeded rows; `--clean` removes them.
 */
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { clickHouseFromEnv, dailySummary, hourlyActivity, hourlyActivityRaw, migrateClickHouse } from "@majid/analytics";

const { values: args } = parseArgs({
  options: {
    rows: { type: "string", default: "50000000" },
    assets: { type: "string", default: "10000" },
    runs: { type: "string", default: "5" },
    "assert-ms": { type: "string" },
    report: { type: "string" },
    clean: { type: "boolean", default: false },
  },
});
const ROWS = Number(args.rows);
const ASSETS = Number(args.assets);
const RUNS = Number(args.runs);
const SOURCE = "bench-analytics";
const ch = clickHouseFromEnv();
await migrateClickHouse(ch);

const countRows = async () =>
  Number((await ch.query<{ n: number }>("SELECT count() AS n FROM telemetry WHERE source = {s:String}", { s: SOURCE })).rows[0]!.n);

if (args.clean) {
  await ch.command("ALTER TABLE telemetry DELETE WHERE source = {s:String} SETTINGS mutations_sync = 1", { s: SOURCE });
  await ch.command("ALTER TABLE telemetry_daily DELETE WHERE source = {s:String} SETTINGS mutations_sync = 1", { s: SOURCE });
  await ch.command("ALTER TABLE telemetry_hourly DELETE WHERE source = {s:String} SETTINGS mutations_sync = 1", { s: SOURCE });
  console.log("removed the seeded rows");
  process.exit(0);
}

let seeded = await countRows();
if (seeded < ROWS) {
  const t0 = performance.now();
  // Row i: asset i % ASSETS, times spread evenly over the last 30 days, positions
  // around Europe, speeds 0 to 30 m/s. One INSERT per million rows keeps memory low.
  const step = 30 * 86_400_000 / ROWS;
  for (let from = seeded; from < ROWS; from += 1_000_000) {
    const n = Math.min(1_000_000, ROWS - from);
    await ch.command(
      `INSERT INTO telemetry (ts, source, external_id, asset_type, callsign, lat, lon, speed_mps, heading_deg, altitude_m, h3_cell, event_id)
       SELECT
         fromUnixTimestamp64Milli(toInt64(toUnixTimestamp64Milli(now64(3)) - 30 * 86400000 + (number + {from:UInt64}) * {step:Float64})) AS ts,
         {s:String}, concat('a', toString((number + {from:UInt64}) % {assets:UInt32})),
         if((number + {from:UInt64}) % 10 = 0, 'aircraft', 'vehicle'), NULL,
         40 + ((number + {from:UInt64}) % {assets:UInt32}) * 0.002, -5 + ((number + {from:UInt64}) % 997) * 0.03,
         toFloat32(((number + {from:UInt64}) * 7919) % 300 / 10), toFloat32((number * 13) % 360), NULL,
         toUInt64(613196571542274047), toString(number + {from:UInt64})
       FROM numbers({n:UInt64})`,
      { s: SOURCE, from, n, step, assets: ASSETS },
    );
  }
  seeded = await countRows();
  console.log(`seeded ${seeded.toLocaleString("en-US")} rows in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
} else {
  console.log(`reusing ${seeded.toLocaleString("en-US")} seeded rows`);
}

async function time(name: string, run: () => Promise<{ rows: unknown[]; elapsedMs: number; rowsRead: number }>) {
  const wall: number[] = [];
  let server = 0;
  let rowsRead = 0;
  let resultRows = 0;
  await run(); // warm
  for (let i = 0; i < RUNS; i++) {
    const t = performance.now();
    const r = await run();
    wall.push(performance.now() - t);
    server = Math.max(server, r.elapsedMs);
    rowsRead = r.rowsRead;
    resultRows = r.rows.length;
  }
  wall.sort((a, b) => a - b);
  return { name, median: wall[Math.floor(wall.length / 2)]!, max: wall[wall.length - 1]!, server, rowsRead, resultRows };
}

const results = [
  await time("Daily summary, all sources, 30 days (daily rollup)", () => dailySummary(ch, 30)),
  await time(`Hourly activity for ${SOURCE}, 30 days (hourly rollup)`, () => hourlyActivity(ch, 30, SOURCE)),
];
const raw = await time(`Hourly activity for ${SOURCE}, 30 days (raw fixes, not asserted)`, () => hourlyActivityRaw(ch, 30, SOURCE));

const report = [
  `### Analytics queries over 30 days (ClickHouse, ${seeded.toLocaleString("en-US")} fixes for ${ASSETS.toLocaleString("en-US")} assets)`,
  "",
  "| Query | Median | Slowest | Rows read | Result rows |",
  "|---|---|---|---|---|",
  ...[...results, raw].map(
    (r) => `| ${r.name} | ${r.median.toFixed(0)} ms | ${r.max.toFixed(0)} ms | ${r.rowsRead.toLocaleString("en-US")} | ${r.resultRows} |`,
  ),
  "",
].join("\n");
console.log(report);
if (args.report) writeFileSync(args.report, report);

const limit = args["assert-ms"] ? Number(args["assert-ms"]) : null;
const slow = limit === null ? [] : results.filter((r) => r.max > limit);
if (slow.length > 0) {
  console.error(`slower than ${limit} ms: ${slow.map((r) => r.name).join(", ")}`);
  process.exit(1);
}
