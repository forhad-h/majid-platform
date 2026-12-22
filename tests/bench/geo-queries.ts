/**
 * Benchmark for plan 04: seeds a fleet (100K assets by default) into the Redis
 * position cache and into TimescaleDB, starts the query API as its own process, and
 * measures each geospatial query over HTTP with a few concurrent clients.
 *
 *   make up && make bench-geo
 *   npm run bench:geo -- --assets 100000 --history-fixes 12 --requests 2000 --assert-p99 100
 *
 * The Redis data lives under its own key prefix (bench:) and the database rows under
 * the source `bench`, so a running dev stack is left alone. `--clean` removes them.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { cpus } from "node:os";
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { latLngToCell } from "bayt-al-hikma/h3";
import { createPool, migrate, type Pool } from "@majid/db";
import { latLngToCellBigInt } from "bayt-al-hikma/h3";
import { createRedis, PositionCache, type PositionFix } from "@majid/positions";

const { values: args } = parseArgs({
  options: {
    assets: { type: "string", default: "100000" },
    "history-fixes": { type: "string", default: "12" },
    requests: { type: "string", default: "2000" },
    concurrency: { type: "string", default: "8" },
    port: { type: "string", default: "8095" },
    "assert-p99": { type: "string" },
    report: { type: "string" },
    reseed: { type: "boolean", default: false },
    clean: { type: "boolean", default: false },
  },
});
const N = Number(args.assets);
const HISTORY_FIXES = Number(args["history-fixes"]);
const REQUESTS = Number(args.requests);
const CONCURRENCY = Number(args.concurrency);
const PORT = Number(args.port);
const PREFIX = "bench:";
const SOURCE = "bench";
const STEP_S = 300; // history fixes 5 minutes apart
const HEADLINE = "near 5 km (dense)";

// ---------------------------------------------------------------------------
// Deterministic fleet

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(42);
const gauss = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
const KM_PER_DEG = 111.195;
const clampLat = (y: number) => Math.max(-84, Math.min(84, y));
const wrap = (x: number) => (x > 180 ? x - 360 : x < -180 ? x + 360 : x);
const offset = (lon: number, lat: number, eastKm: number, northKm: number): [number, number] => [
  wrap(lon + eastKm / (KM_PER_DEG * Math.cos((lat * Math.PI) / 180))),
  clampLat(lat + northKm / KM_PER_DEG),
];

/**
 * 60 metro areas; 80% of assets cluster around them, the rest anywhere. Half the
 * areas are tight city centres (σ 6 km, about 1,300 assets within 10 km), half are
 * spread-out regions (σ 30 km).
 */
const CENTRES = Array.from({ length: 60 }, () => [rand() * 360 - 180, rand() * 100 - 40] as [number, number]);
interface Asset {
  id: string;
  lon: number;
  lat: number;
  clustered: boolean;
  heading: number;
  speed: number;
}
const fleet: Asset[] = Array.from({ length: N }, (_, i) => {
  const clustered = rand() < 0.8;
  let lon: number, lat: number;
  if (clustered) {
    const [cx, cy] = CENTRES[i % CENTRES.length]!;
    const sigma = i % 2 === 0 ? 6 : 30;
    [lon, lat] = offset(cx, cy, gauss() * sigma, gauss() * sigma);
  } else {
    [lon, lat] = [rand() * 360 - 180, rand() * 130 - 60];
  }
  return { id: `a${String(i).padStart(6, "0")}`, lon, lat, clustered, heading: rand() * 360, speed: 2 + rand() * 18 };
});
const dense = fleet.filter((a) => a.clustered);

// ---------------------------------------------------------------------------
// Seeding

const now = Date.now();

async function seedRedis(cache: PositionCache) {
  const t0 = performance.now();
  await cache.prune(0, now + 86_400_000); // clears the bench keys
  const fixes: PositionFix[] = fleet.map((a) => ({
    asset_key: `${SOURCE}:${a.id}`,
    asset_id: null,
    source: SOURCE,
    external_id: a.id,
    asset_type: "vehicle",
    callsign: null,
    ts: new Date(now - Math.floor(rand() * 120_000)).toISOString(),
    lat: a.lat,
    lon: a.lon,
    speed_mps: a.speed,
    heading_deg: a.heading,
    altitude_m: null,
    h3_cell: latLngToCellBigInt(a.lat, a.lon, 8).toString(),
  }));
  for (let i = 0; i < fixes.length; i += 5000) await cache.apply(fixes.slice(i, i + 5000));
  return performance.now() - t0;
}

async function historyPresent(pool: Pool): Promise<boolean> {
  const r = await pool.query<{ assets: number; fresh: number }>(
    `SELECT (SELECT count(*)::int FROM assets WHERE source = $1) AS assets,
            (SELECT count(*)::int FROM telemetry WHERE source = $1 AND ts > now() - interval '15 minutes') AS fresh`,
    [SOURCE],
  );
  return r.rows[0]!.assets === N && r.rows[0]!.fresh > 0;
}

/** Each asset drives a straight line for HISTORY_FIXES fixes, ending where the cache has it. */
async function seedHistory(pool: Pool) {
  const t0 = performance.now();
  await pool.query("DELETE FROM assets WHERE source = $1", [SOURCE]);
  const ids = new Map<string, string>();
  for (let i = 0; i < fleet.length; i += 10_000) {
    const part = fleet.slice(i, i + 10_000);
    const r = await pool.query<{ id: string; external_id: string }>(
      `INSERT INTO assets (source, external_id, asset_type)
       SELECT $1, x, 'vehicle' FROM unnest($2::text[]) AS x
       RETURNING id, external_id`,
      [SOURCE, part.map((a) => a.id)],
    );
    for (const row of r.rows) ids.set(row.external_id, row.id);
  }
  let rows = 0;
  const batch = { id: [] as string[], ts: [] as string[], lat: [] as number[], lon: [] as number[], h3: [] as string[] };
  const flush = async () => {
    if (batch.id.length === 0) return;
    await pool.query(
      `INSERT INTO telemetry (asset_id, ts, geom, speed_mps, source, h3_cell)
       SELECT u.id, u.ts, ST_SetSRID(ST_MakePoint(u.lon, u.lat), 4326), 10, $6, u.h3
       FROM unnest($1::uuid[], $2::timestamptz[], $3::float8[], $4::float8[], $5::int8[]) AS u(id, ts, lat, lon, h3)`,
      [batch.id, batch.ts, batch.lat, batch.lon, batch.h3, SOURCE],
    );
    rows += batch.id.length;
    for (const k of Object.keys(batch) as (keyof typeof batch)[]) batch[k].length = 0;
  };
  for (const a of fleet) {
    const rad = (a.heading * Math.PI) / 180;
    for (let k = 0; k < HISTORY_FIXES; k++) {
      const back = (HISTORY_FIXES - 1 - k) * STEP_S; // seconds before the last fix
      const km = (a.speed * back) / 1000;
      const [lon, lat] = offset(a.lon, a.lat, -Math.sin(rad) * km, -Math.cos(rad) * km);
      batch.id.push(ids.get(a.id)!);
      batch.ts.push(new Date(now - 60_000 - back * 1000).toISOString());
      batch.lat.push(lat);
      batch.lon.push(lon);
      batch.h3.push(latLngToCellBigInt(lat, lon, 8).toString());
    }
    if (batch.id.length >= 20_000) await flush();
  }
  await flush();
  await pool.query("ANALYZE telemetry");
  return { ms: performance.now() - t0, rows };
}

// ---------------------------------------------------------------------------
// Scenarios

interface Req {
  path: string;
  body?: object;
}
const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!;
const iso = (ms: number) => encodeURIComponent(new Date(ms).toISOString());
const hour = `from=${iso(now - 3_600_000)}&to=${iso(now + 60_000)}`;
const hexagon = (lon: number, lat: number, km: number) => {
  const ring = Array.from({ length: 6 }, (_, i) => offset(lon, lat, km * Math.cos((i * Math.PI) / 3), km * Math.sin((i * Math.PI) / 3)));
  return { type: "Polygon", coordinates: [[...ring, ring[0]!]] };
};

const scenarios: [string, () => Req][] = [
  [HEADLINE, () => { const a = pick(dense); return { path: `/v1/assets/near?lon=${a.lon}&lat=${a.lat}&radius_m=5000&limit=1000` }; }],
  ["near 5 km (anywhere)", () => ({ path: `/v1/assets/near?lon=${rand() * 360 - 180}&lat=${rand() * 130 - 60}&radius_m=5000&limit=1000` })],
  ["near 50 km (dense)", () => { const a = pick(dense); return { path: `/v1/assets/near?lon=${a.lon}&lat=${a.lat}&radius_m=50000&limit=5000` }; }],
  ["map box 3°×2° (dense)", () => {
    const a = pick(dense);
    return { path: `/v1/assets/latest?bbox=${wrap(a.lon - 1.5)},${a.lat - 1},${wrap(a.lon + 1.5)},${a.lat + 1}&limit=5000` };
  }],
  ["polygon 10 km hexagon (dense)", () => { const a = pick(dense); return { path: "/v1/assets/within", body: { polygon: hexagon(a.lon, a.lat, 10), limit: 5000 } }; }],
  ["H3 res 7, k=2 (dense)", () => { const a = pick(dense); return { path: `/v1/assets/h3?cell=${latLngToCell(a.lat, a.lon, 7)}&k=2&limit=5000` }; }],
  ["history: one asset, 1 h", () => ({ path: `/v1/assets/${SOURCE}:${pick(fleet).id}/history?${hour}` })],
  ["history: near 5 km, 1 h (dense)", () => { const a = pick(dense); return { path: `/v1/assets/near?lon=${a.lon}&lat=${a.lat}&radius_m=5000&${hour}&limit=1000` }; }],
  ["history: polygon 10 km, 1 h (dense)", () => {
    const a = pick(dense);
    return { path: "/v1/assets/within", body: { polygon: hexagon(a.lon, a.lat, 10), from: new Date(now - 3_600_000).toISOString(), limit: 5000 } };
  }],
  ["history: H3 res 7, k=1, 1 h (dense)", () => { const a = pick(dense); return { path: `/v1/assets/h3?cell=${latLngToCell(a.lat, a.lon, 7)}&k=1&${hour}&limit=5000` }; }],
];

interface Result {
  name: string;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  serverP99: number;
  meanCount: number;
  rps: number;
}

const quantile = (xs: number[], q: number) => xs[Math.min(xs.length - 1, Math.floor(q * xs.length))]!;

async function measure(name: string, make: () => Req, base: string): Promise<Result> {
  const fire = async (r: Req) => {
    const t0 = performance.now();
    const res = await fetch(base + r.path, r.body
      ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(r.body) }
      : undefined);
    const body = (await res.json()) as { count?: number };
    const ms = performance.now() - t0;
    if (res.status !== 200) throw new Error(`${name}: ${res.status} ${JSON.stringify(body)}`);
    const server = Number(/dur=([\d.]+)/.exec(res.headers.get("server-timing") ?? "")?.[1] ?? NaN);
    return { ms, server, count: body.count ?? 0 };
  };
  for (let i = 0; i < Math.min(100, REQUESTS); i++) await fire(make()); // warm-up
  const reqs = Array.from({ length: REQUESTS }, make);
  const out: { ms: number; server: number; count: number }[] = [];
  let next = 0;
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < reqs.length) out.push(await fire(reqs[next++]!));
    }),
  );
  const wall = performance.now() - t0;
  const ms = out.map((o) => o.ms).sort((a, b) => a - b);
  const server = out.map((o) => o.server).sort((a, b) => a - b);
  return {
    name,
    p50: quantile(ms, 0.5),
    p95: quantile(ms, 0.95),
    p99: quantile(ms, 0.99),
    max: ms.at(-1)!,
    serverP99: quantile(server, 0.99),
    meanCount: out.reduce((s, o) => s + o.count, 0) / out.length,
    rps: (out.length / wall) * 1000,
  };
}

function startApi(): ChildProcess {
  return spawn(process.execPath, ["--import", "tsx", "services/query-api/src/main.ts"], {
    env: { ...process.env, QUERY_API_PORT: String(PORT), POSITION_KEY_PREFIX: PREFIX, LOG_LEVEL: "warn", POSITION_STORE: "redis" },
    stdio: ["ignore", "inherit", "inherit"],
  });
}

async function waitReady(base: string) {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${base}/readyz`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("query API did not start");
}

// ---------------------------------------------------------------------------

const redis = createRedis();
const cache = new PositionCache(redis, PREFIX);
const pool = createPool();
let api: ChildProcess | undefined;
try {
  await migrate(pool);
  if (args.clean) {
    await cache.prune(0, now + 86_400_000);
    await pool.query("DELETE FROM assets WHERE source = $1", [SOURCE]);
    console.log("removed the benchmark data");
    process.exit(0);
  }
  console.log(`fleet: ${N} assets (${dense.length} in 60 metro areas), ${HISTORY_FIXES} history fixes each`);
  const redisMs = await seedRedis(cache);
  console.log(`redis: ${await cache.size()} assets seeded in ${(redisMs / 1000).toFixed(1)} s`);
  let historyNote = "reused";
  if (HISTORY_FIXES > 0 && (args.reseed || !(await historyPresent(pool)))) {
    const h = await seedHistory(pool);
    historyNote = `${h.rows} rows in ${(h.ms / 1000).toFixed(1)} s`;
  }
  console.log(`timescaledb: ${historyNote}`);

  api = startApi();
  const base = `http://127.0.0.1:${PORT}`;
  await waitReady(base);
  const results: Result[] = [];
  for (const [name, make] of scenarios) {
    if (name.startsWith("history") && HISTORY_FIXES === 0) continue;
    const r = await measure(name, make, base);
    results.push(r);
    console.log(
      `${name.padEnd(38)} p50 ${r.p50.toFixed(1).padStart(6)}  p95 ${r.p95.toFixed(1).padStart(6)}  p99 ${r.p99.toFixed(1).padStart(6)} ms  ` +
        `(server p99 ${r.serverP99.toFixed(1)} ms, ${r.meanCount.toFixed(0)} results, ${r.rps.toFixed(0)} req/s)`,
    );
  }

  const table = [
    "| Query | p50 ms | p95 ms | p99 ms | max ms | server p99 ms | mean results | req/s |",
    "|---|---:|---:|---:|---:|---:|---:|---:|",
    ...results.map(
      (r) => `| ${r.name} | ${r.p50.toFixed(1)} | ${r.p95.toFixed(1)} | ${r.p99.toFixed(1)} | ${r.max.toFixed(1)} | ${r.serverP99.toFixed(1)} | ${r.meanCount.toFixed(0)} | ${r.rps.toFixed(0)} |`,
    ),
  ].join("\n");
  if (args.report) {
    const env = `${cpus().length} × ${cpus()[0]?.model.trim() ?? "unknown CPU"}, Node ${process.versions.node}`;
    writeFileSync(
      args.report,
      `Run ${new Date(now).toISOString()} on ${env}.\n` +
        `${N} assets in Redis, ${HISTORY_FIXES * N} history rows; ${REQUESTS} requests per query from ${CONCURRENCY} concurrent clients over HTTP (keep-alive).\n\n${table}\n`,
    );
    console.log(`report written to ${args.report}`);
  }
  const limit = args["assert-p99"] ? Number(args["assert-p99"]) : null;
  const headline = results.find((r) => r.name === HEADLINE)!;
  if (limit !== null && headline.p99 > limit) {
    console.error(`FAIL: ${HEADLINE} p99 ${headline.p99.toFixed(1)} ms is over ${limit} ms`);
    process.exitCode = 1;
  } else if (limit !== null) {
    console.log(`OK: ${HEADLINE} p99 ${headline.p99.toFixed(1)} ms is under ${limit} ms`);
  }
} finally {
  api?.kill("SIGTERM");
  redis.disconnect();
  await pool.end();
}
