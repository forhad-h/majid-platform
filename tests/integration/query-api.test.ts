/**
 * The query API against the dev stack's TimescaleDB (`make up`). Writes fixes with
 * the telemetry writer's repository, then reads them back through the HTTP API.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TelemetryEvent } from "@majid/contracts";
import { createPool, migrate, type Pool } from "@majid/db";
import { buildQueryApi } from "../../services/query-api/src/app.ts";
import { PgLatestPositionStore } from "../../services/query-api/src/store.ts";
import { TelemetryRepository } from "../../services/telemetry-writer/src/repository.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const SRC = `itq-${run}`;
const OTHER = `itq-${run}-other`;

let pool: Pool;
let api: ReturnType<typeof buildQueryApi>;

const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
const fix = (external_id: string, lat: number, lon: number, secondsAgo: number, source = SRC): TelemetryEvent => ({
  schema_version: 1,
  event_id: `${source}:${external_id}:${secondsAgo}`,
  source,
  external_id,
  asset_type: "aircraft",
  callsign: external_id.toUpperCase(),
  ts: ago(secondsAgo),
  lat,
  lon,
  speed_mps: 200,
  heading_deg: 45,
  altitude_m: 10_000,
});

async function latest(query: string) {
  const res = await api.inject({ url: `/v1/assets/latest?${query}` });
  expect(res.statusCode).toBe(200);
  return res.json() as { count: number; truncated: boolean; assets: { external_id: string; lat: number; lon: number; ts: string }[] };
}
const ids = (b: { assets: { external_id: string }[] }) => b.assets.map((a) => a.external_id).sort();

beforeAll(async () => {
  pool = createPool();
  await migrate(pool);
  await new TelemetryRepository(pool, 8).write([
    fix("zurich", 47.45, 8.56, 60), // older fix of the same asset
    fix("zurich", 47.46, 8.57, 5),
    fix("geneva", 46.24, 6.11, 10),
    fix("dhaka", 23.84, 90.4, 10),
    fix("fiji-east", -17.0, 179.5, 10),
    fix("samoa-west", -14.0, -179.5, 10),
    fix("stale", 47.0, 8.0, 1800),
    fix("bern", 46.95, 7.44, 10, OTHER),
  ]);
  api = buildQueryApi({ store: new PgLatestPositionStore(pool) });
});

afterAll(async () => {
  if (pool) {
    await pool.query("DELETE FROM assets WHERE source LIKE $1", [`${SRC}%`]);
    await pool.end();
  }
});

describe("query API on TimescaleDB", () => {
  it("returns each asset's latest fix inside the box", async () => {
    const body = await latest(`bbox=5.9,45.8,10.5,47.8&source=${SRC}`);
    expect(ids(body)).toEqual(["geneva", "zurich"]);
    const zurich = body.assets.find((a) => a.external_id === "zurich")!;
    expect(zurich).toMatchObject({ lat: 47.46, lon: 8.57 });
  });

  it("reads a box across the antimeridian as one box", async () => {
    expect(ids(await latest(`bbox=170,-30,-170,0&source=${SRC}`))).toEqual(["fiji-east", "samoa-west"]);
  });

  it("leaves out fixes older than max_age", async () => {
    expect(ids(await latest(`bbox=7.9,46.9,8.1,47.1&source=${SRC}`))).toEqual([]);
    expect(ids(await latest(`bbox=7.9,46.9,8.1,47.1&source=${SRC}&max_age=3600`))).toEqual(["stale"]);
  });

  it("filters by source and returns the newest first up to the limit", async () => {
    expect(ids(await latest(`source=${OTHER}`))).toEqual(["bern"]);
    const all = await latest(`source=${SRC},${OTHER}`);
    expect(all.count).toBe(6);
    const two = await latest(`source=${SRC}&limit=2`);
    expect(two.truncated).toBe(true);
    expect(ids(two)).toEqual(["zurich", expect.any(String)].sort());
    expect(Date.parse(two.assets[0]!.ts)).toBeGreaterThanOrEqual(Date.parse(two.assets[1]!.ts));
  });

  it("reports ready when the database answers", async () => {
    expect((await api.inject({ url: "/readyz" })).statusCode).toBe(200);
  });
});
