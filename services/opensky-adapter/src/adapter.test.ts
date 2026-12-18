import { describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { decodeTelemetryMessage, parseTelemetryEvent, Topics } from "@majid/contracts";
import { advance, FixtureSource, OpenSkyClient, RateLimitedError } from "./client.ts";
import { loadConfig } from "./config.ts";
import {
  creditCost,
  effectivePollIntervalMs,
  mapStates,
  mapStateVector,
  minPollIntervalMs,
  type StateVector,
} from "./opensky.ts";
import { OpenSkyPoller } from "./poller.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/states-sample.json", import.meta.url));

const sv: StateVector = [
  "4b1815", "SWR8KA  ", "Switzerland", 1766073600, 1766073601, 8.5618, 47.4502, 3200, false, 150.2, 271.5, -5,
  null, 3260, "1000", false, 0,
];

describe("mapStateVector", () => {
  it("maps an OpenSky state vector to a valid telemetry event", () => {
    const e = mapStateVector(sv)!;
    expect(e).toMatchObject({
      event_id: "opensky:4b1815:1766073600",
      source: "opensky",
      external_id: "4b1815",
      asset_type: "aircraft",
      callsign: "SWR8KA",
      ts: "2025-12-18T16:00:00.000Z",
      lat: 47.4502,
      lon: 8.5618,
      speed_mps: 150.2,
      heading_deg: 271.5,
      altitude_m: 3260,
      asset_metadata: { origin_country: "Switzerland" },
    });
    expect(parseTelemetryEvent(e).ok).toBe(true);
  });

  it("falls back to barometric altitude and blanks empty callsigns", () => {
    const e = mapStateVector(["abc", "        ", "X", 1, 1, 0, 0, 900, false, null, null, null, null, null, null, false, 0])!;
    expect(e.altitude_m).toBe(900);
    expect(e.callsign).toBeNull();
    expect(e.speed_mps).toBeNull();
  });

  it("skips aircraft with no position fix", () => {
    expect(mapStateVector(["abc", null, "X", null, 1, null, null, null, false, null, null, null, null, null, null, false, 0])).toBeNull();
    expect(mapStates({ time: 1, states: null })).toEqual([]);
  });
});

describe("rate-limit budget", () => {
  it("prices requests by bounding-box area", () => {
    expect(creditCost({ lamin: 45.8, lomin: 5.9, lamax: 47.8, lomax: 10.5 })).toBe(1);
    expect(creditCost({ lamin: 40, lomin: 0, lamax: 50, lomax: 10 })).toBe(2);
    expect(creditCost({ lamin: 30, lomin: 0, lamax: 50, lomax: 20 })).toBe(3);
    expect(creditCost({ lamin: 0, lomin: 0, lamax: 30, lomax: 30 })).toBe(4);
    expect(creditCost(null)).toBe(4);
  });

  it("never spends more than the daily credits", () => {
    expect(minPollIntervalMs(1, 400)).toBe(216_000);
    expect(minPollIntervalMs(4, 400)).toBe(864_000);
    expect(minPollIntervalMs(1, 100_000)).toBe(10_000); // floor: 10 s data resolution
    expect(() => minPollIntervalMs(4, 3)).toThrow(RangeError);
    const box = { lamin: 45.8, lomin: 5.9, lamax: 47.8, lomax: 10.5 };
    expect(effectivePollIntervalMs(60_000, box, 400)).toBe(216_000);
    expect(effectivePollIntervalMs(600_000, box, 400)).toBe(600_000);
    expect(effectivePollIntervalMs(null, box, 400)).toBe(216_000);
  });
});

describe("OpenSkyClient", () => {
  const box = { lamin: 45.8, lomin: 5.9, lamax: 47.8, lomax: 10.5 };

  it("requests the bounding box and records remaining credits", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ time: 1, states: [] }), { headers: { "x-rate-limit-remaining": "397" } }),
    );
    const c = new OpenSkyClient({ bbox: box, fetchImpl: fetchImpl as unknown as typeof fetch });
    await c.fetchStates();
    expect(String(fetchImpl.mock.calls[0]![0 as never])).toBe(
      "https://opensky-network.org/api/states/all?lamin=45.8&lomin=5.9&lamax=47.8&lomax=10.5",
    );
    expect(c.remainingCredits).toBe(397);
  });

  it("turns HTTP 429 into a wait of the advertised length", async () => {
    const fetchImpl = async () =>
      new Response("", { status: 429, headers: { "x-rate-limit-retry-after-seconds": "1234" } });
    const c = new OpenSkyClient({ bbox: box, fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(c.fetchStates()).rejects.toMatchObject({ retryAfterSeconds: 1234 });
  });

  it("fails on other HTTP errors", async () => {
    const c = new OpenSkyClient({ bbox: null, fetchImpl: (async () => new Response("", { status: 503 })) as never });
    await expect(c.fetchStates()).rejects.toThrow("HTTP 503");
  });
});

describe("FixtureSource", () => {
  it("replays the fixture as live data, moving aircraft along their track", async () => {
    let now = 1_800_000_000_000;
    const src = new FixtureSource(FIXTURE, () => now);
    const first = mapStates(await src.fetchStates());
    now += 60_000;
    const second = mapStates(await src.fetchStates());
    expect(first).toHaveLength(13); // 14 rows, one without a position
    expect(second[0]!.ts).toBe(new Date(now).toISOString());
    expect(second[0]!.lat).not.toBe(first[0]!.lat);
    // the aircraft on the ground stays put
    const gndBefore = first.find((e) => e.callsign === "SIMGND")!;
    const gndAfter = second.find((e) => e.callsign === "SIMGND")!;
    expect([gndAfter.lat, gndAfter.lon]).toEqual([gndBefore.lat, gndBefore.lon]);
  });

  it("moves about the right distance", () => {
    // 100 m/s due north for 1000 s is 100 km, about 0.898 degrees of latitude
    const out = advance(["x", null, "X", 0, 0, 8, 47, 1000, false, 100, 0, 0, null, 1000, null, false, 0], 1000, 5);
    expect(out[6]).toBeCloseTo(47.898, 2);
    expect(out[5]).toBeCloseTo(8, 6);
    expect(out[3]).toBe(5);
  });
});

describe("OpenSkyPoller", () => {
  it("produces one keyed message per positioned aircraft", async () => {
    const send = vi.fn(async () => []);
    const poller = new OpenSkyPoller({
      source: new FixtureSource(FIXTURE),
      producer: { send },
      intervalMs: 10_000,
      assetSource: "opensky-sim",
    });
    const r = await poller.tick();
    expect(r).toEqual({ fetched: 14, produced: 13 });
    const call = (send.mock.calls[0] as unknown as [{ topic: string; messages: { key: string; value: Buffer }[] }])[0];
    expect(call.topic).toBe(Topics.TelemetryRaw);
    expect(call.messages[0]!.key).toBe("opensky-sim:5ab001");
    expect(decodeTelemetryMessage(call.messages[0]!.value).ok).toBe(true);
  });

  it("waits as long as OpenSky says after a 429, and backs off on other errors", () => {
    const poller = new OpenSkyPoller({ source: { fetchStates: vi.fn() }, producer: { send: vi.fn() }, intervalMs: 1000 });
    expect(poller.delayAfterError(new RateLimitedError(90))).toBe(90_000);
    expect(poller.delayAfterError(new Error("x"))).toBe(1000);
    expect(poller.delayAfterError(new Error("x"))).toBe(2000);
    expect(poller.delayAfterError(new Error("x"))).toBe(4000);
  });

  it("stops when aborted", async () => {
    const controller = new AbortController();
    const sleep = vi.fn(async () => controller.abort());
    const poller = new OpenSkyPoller({
      source: { fetchStates: async () => ({ time: 1, states: [] }) },
      producer: { send: vi.fn() },
      intervalMs: 5,
      sleep,
    });
    await poller.run(controller.signal);
    expect(sleep).toHaveBeenCalledTimes(1);
  });
});

describe("loadConfig", () => {
  it("defaults to the Swiss box and the anonymous budget", () => {
    const c = loadConfig({});
    expect(c.bbox).toEqual({ lamin: 45.8, lomin: 5.9, lamax: 47.8, lomax: 10.5 });
    expect(c.dailyCredits).toBe(400);
    expect(c.assetSource).toBe("opensky");
  });

  it("keeps fixture data under its own source and rejects partial boxes", () => {
    expect(loadConfig({ OPENSKY_FIXTURE: "x.json" }).assetSource).toBe("opensky-sim");
    expect(() => loadConfig({ OPENSKY_LAMIN: "1" })).toThrow("all four");
  });
});
