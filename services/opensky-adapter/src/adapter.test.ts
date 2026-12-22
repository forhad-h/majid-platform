import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decodeTelemetryMessage, telemetryEncoder, Topics } from "@majid/contracts";
import { OpenSkyRateLimitedError, parseStatesResponse, ReplaySource } from "bayt-al-hikma/opensky";
import { loadConfig } from "./config.ts";
import { OpenSkyPoller } from "./poller.ts";

// The OpenSky client, state-vector mapping, credit budget and replay are tested in
// the shared package (bayt-al-hikma); these tests cover how the adapter uses them.
const FIXTURE = fileURLToPath(new URL("../fixtures/states-sample.json", import.meta.url));
const fixture = () => new ReplaySource(parseStatesResponse(JSON.parse(readFileSync(FIXTURE, "utf8"))));

describe("OpenSkyPoller", () => {
  it("produces one keyed message per positioned aircraft", async () => {
    const send = vi.fn(async () => []);
    const poller = new OpenSkyPoller({
      source: fixture(),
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

  it("produces with the encoder it is given (v2 Protobuf from main)", async () => {
    const send = vi.fn(async () => []);
    const poller = new OpenSkyPoller({ source: fixture(), producer: { send }, encode: telemetryEncoder("protobuf", 42), intervalMs: 10_000 });
    await poller.tick();
    const call = (send.mock.calls[0] as unknown as [{ messages: { value: Buffer }[] }])[0];
    const value = call.messages[0]!.value;
    expect(value[0]).toBe(0);
    expect(value.readUInt32BE(1)).toBe(42);
    expect(decodeTelemetryMessage(value).ok).toBe(true);
  });

  it("waits as long as OpenSky says after a 429, and backs off on other errors", () => {
    const poller = new OpenSkyPoller({ source: { fetchStates: vi.fn() }, producer: { send: vi.fn() }, intervalMs: 1000 });
    expect(poller.delayAfterError(new OpenSkyRateLimitedError(90))).toBe(90_000);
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
    expect(c.credentials).toBeNull();
    expect(loadConfig({ OPENSKY_CLIENT_ID: "id", OPENSKY_CLIENT_SECRET: "s" }).credentials).toEqual({ clientId: "id", clientSecret: "s" });
  });

  it("keeps fixture data under its own source and rejects partial boxes", () => {
    expect(loadConfig({ OPENSKY_FIXTURE: "x.json" }).assetSource).toBe("opensky-sim");
    expect(() => loadConfig({ OPENSKY_LAMIN: "1" })).toThrow("all four");
  });
});
