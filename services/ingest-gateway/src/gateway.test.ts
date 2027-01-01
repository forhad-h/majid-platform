import { describe, expect, it, vi } from "vitest";
import { decodeTelemetryMessage } from "@majid/contracts";
import { buildGateway, buildHealthServer } from "./app.ts";
import { MemoryIdempotencyStore } from "./idempotency.ts";
import { MemoryRateLimiter } from "./rate-limit.ts";
import type { Device } from "@majid/devices";
import { generateSigningKeyPair, importSigningKey, signPositionEvent } from "bayt-al-hikma/signing";
import type { TelemetryEvent } from "@majid/contracts";

const fix = {
  source: "fleet-http",
  external_id: "truck-42",
  asset_type: "vehicle",
  ts: "2026-12-18T16:00:00Z",
  lat: 23.81,
  lon: 90.41,
  speed_mps: 12.5,
};

function setup(send = vi.fn(async () => [])) {
  const store = new MemoryIdempotencyStore(60_000);
  const app = buildGateway({ producer: { send }, idempotency: store, maxBatch: 3 });
  return { app, send, store };
}

const sentMessages = (send: ReturnType<typeof vi.fn>, call = 0) =>
  (send.mock.calls[call] as unknown as [{ messages: { key: string; value: Buffer }[] }])[0].messages;

describe("POST /v1/telemetry", () => {
  it("accepts one event, fills in version and id, and keys it by asset", async () => {
    const { app, send } = setup();
    const res = await app.inject({ method: "POST", url: "/v1/telemetry", payload: fix });
    expect(res.statusCode).toBe(202);
    expect(res.json().accepted).toBe(1);
    const [m] = sentMessages(send);
    expect(m!.key).toBe("fleet-http:truck-42");
    const decoded = decodeTelemetryMessage(m!.value);
    expect(decoded.ok && decoded.event.schema_version).toBe(1);
  });

  it("accepts a batch up to the limit and rejects a larger one", async () => {
    const { app } = setup();
    const ok = await app.inject({ method: "POST", url: "/v1/telemetry", payload: { events: [fix, fix, fix] } });
    expect(ok.statusCode).toBe(202);
    const tooMany = await app.inject({ method: "POST", url: "/v1/telemetry", payload: { events: [fix, fix, fix, fix] } });
    expect(tooMany.statusCode).toBe(400);
  });

  it("rejects invalid telemetry without producing", async () => {
    const { app, send } = setup();
    const res = await app.inject({ method: "POST", url: "/v1/telemetry", payload: { ...fix, lat: 200 } });
    expect(res.statusCode).toBe(400);
    expect(res.json().detail).toContain("lat");
    expect(send).not.toHaveBeenCalled();
  });

  it("answers a retried request from the idempotency store without producing again", async () => {
    const { app, send } = setup();
    const req = { method: "POST" as const, url: "/v1/telemetry", payload: fix, headers: { "idempotency-key": "dev-1-0001" } };
    const first = await app.inject(req);
    const second = await app.inject(req);
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);
    expect(second.headers["idempotent-replayed"]).toBe("true");
    expect(second.json()).toEqual(first.json());
    expect(first.json().event_ids).toEqual(["dev-1-0001#0"]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("produces once when two identical requests race", async () => {
    let release!: () => void;
    const send = vi.fn(() => new Promise<never[]>((r) => (release = () => r([]))));
    const { app } = setup(send);
    const req = { method: "POST" as const, url: "/v1/telemetry", payload: fix, headers: { "idempotency-key": "race" } };
    const a = app.inject(req);
    const b = app.inject(req);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    release();
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.statusCode, rb.statusCode]).toEqual([202, 202]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("refuses a reused key with a different body", async () => {
    const { app } = setup();
    const headers = { "idempotency-key": "k1" };
    await app.inject({ method: "POST", url: "/v1/telemetry", payload: fix, headers });
    const res = await app.inject({ method: "POST", url: "/v1/telemetry", payload: { ...fix, lat: 1 }, headers });
    expect(res.statusCode).toBe(422);
  });

  it("returns 503 when Kafka fails and lets the retry through", async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error("broker down")).mockResolvedValue([]);
    const { app } = setup(send);
    const req = { method: "POST" as const, url: "/v1/telemetry", payload: fix, headers: { "idempotency-key": "k2" } };
    expect((await app.inject(req)).statusCode).toBe(503);
    await new Promise((r) => setImmediate(r));
    const retry = await app.inject(req);
    expect(retry.statusCode).toBe(202);
    expect(retry.headers["idempotent-replayed"]).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("validates the key format", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/v1/telemetry",
      payload: fix,
      headers: { "idempotency-key": "has space" },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("health", () => {
  it("reports readiness from the producer", async () => {
    let ready = false;
    const app = buildGateway({ producer: { send: vi.fn() }, idempotency: new MemoryIdempotencyStore(1), isReady: () => ready });
    expect((await app.inject({ url: "/healthz" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/readyz" })).statusCode).toBe(503);
    ready = true;
    expect((await app.inject({ url: "/readyz" })).statusCode).toBe(200);
  });

  it("refuses telemetry at once while not ready and names its region", async () => {
    let ready = false;
    const send = vi.fn(async () => []);
    const app = buildGateway({ producer: { send }, idempotency: new MemoryIdempotencyStore(1000), isReady: () => ready, region: "eu-1" });
    const post = (key: string) =>
      app.inject({ method: "POST", url: "/v1/telemetry", payload: fix, headers: { "idempotency-key": key } });
    const refused = await post("k-1");
    expect(refused.statusCode).toBe(503);
    expect(send).not.toHaveBeenCalled();
    expect((await app.inject({ url: "/readyz" })).json()).toEqual({ status: "kafka unavailable", region: "eu-1" });
    ready = true;
    const ok = await post("k-2");
    expect(ok.statusCode).toBe(202);
    expect(ok.json()).toMatchObject({ accepted: 1, region: "eu-1" });
  });

  it("serves the same readiness on the plain health port, and nothing else there", async () => {
    let ready = false;
    const health = buildHealthServer({ isReady: () => ready, region: "eu-1" });
    expect((await health.inject({ url: "/readyz" })).json()).toEqual({ status: "kafka unavailable", region: "eu-1" });
    expect((await health.inject({ url: "/readyz" })).statusCode).toBe(503);
    ready = true;
    expect((await health.inject({ url: "/readyz" })).statusCode).toBe(200);
    expect((await health.inject({ url: "/healthz" })).statusCode).toBe(200);
    expect((await health.inject({ method: "POST", url: "/v1/telemetry", payload: fix })).statusCode).toBe(404);
  });
});

describe("MemoryIdempotencyStore", () => {
  it("claims a key once, replays it when done, and expires it after the TTL", async () => {
    let now = 0;
    const s = new MemoryIdempotencyStore(1000, 2, () => now, 100);
    expect(await s.claim("a", "h")).toEqual({ state: "claimed" });
    expect(await s.claim("a", "h")).toEqual({ state: "pending", hash: "h" });
    await s.complete("a", "h", { status: 202, body: { ok: 1 } });
    expect(await s.claim("a", "x")).toEqual({ state: "done", hash: "h", response: { status: 202, body: { ok: 1 } } });
    now = 999;
    expect(await s.get("a")).toBeDefined();
    now = 1000;
    expect(await s.get("a")).toBeUndefined();
  });

  it("lets a stale claim be taken over and stays bounded", async () => {
    let now = 0;
    const s = new MemoryIdempotencyStore(1000, 2, () => now, 100);
    await s.claim("b", "h");
    now = 100;
    expect(await s.claim("b", "h")).toEqual({ state: "claimed" });
    await s.claim("c", "h");
    await s.claim("d", "h");
    expect(s.size).toBe(2);
    expect(await s.get("b")).toBeUndefined();
  });
});

describe("two replicas sharing one store", () => {
  it("answers a retry on the other replica with the first answer", async () => {
    const send = vi.fn(async () => []);
    const shared = new MemoryIdempotencyStore(60_000);
    const a = buildGateway({ producer: { send }, idempotency: shared });
    const b = buildGateway({ producer: { send }, idempotency: shared });
    const req = { method: "POST" as const, url: "/v1/telemetry", payload: fix, headers: { "idempotency-key": "x-replica" } };
    const first = await a.inject(req);
    const retry = await b.inject(req);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(retry.json()).toEqual(first.json());
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("devices (mTLS)", () => {
  const van: Device = { device_id: "van-0001", source: "fleet-http", external_id: "van-0001", asset_type: "vehicle", status: "active", cert_fingerprint: null, rate_limit_rps: 2 };
  const registry = (devices: Device[]) => ({ get: vi.fn(async (id: string) => devices.find((d) => d.device_id === id) ?? null) });
  const withPeer = (cn: string | null, fingerprint = "AA:BB") => () => (cn ? { cn, fingerprint } : null);
  const body = { ts: "2026-12-23T10:00:00Z", lat: 47.37, lon: 8.54 };

  it("reports a device's fixes under its registered identity", async () => {
    const send = vi.fn(async () => []);
    const app = buildGateway({ producer: { send }, idempotency: new MemoryIdempotencyStore(1000), devices: registry([van]), peer: withPeer("van-0001") });
    const r = await app.inject({ method: "POST", url: "/v1/telemetry", payload: body });
    expect(r.statusCode).toBe(202);
    const decoded = decodeTelemetryMessage(sentMessages(send)[0]!.value);
    expect(decoded.ok && [decoded.event.source, decoded.event.external_id, decoded.event.asset_type]).toEqual(["fleet-http", "van-0001", "vehicle"]);
  });

  it.each([
    ["no certificate", null, [van], 401],
    ["an unregistered device", "van-9999", [van], 403],
    ["a revoked device", "van-0001", [{ ...van, status: "revoked" as const }], 403],
    ["a certificate other than the pinned one", "van-0001", [{ ...van, cert_fingerprint: "CC:DD" }], 403],
  ])("refuses %s", async (_n, cn, devices, status) => {
    const send = vi.fn(async () => []);
    const app = buildGateway({ producer: { send }, idempotency: new MemoryIdempotencyStore(1000), devices: registry(devices), peer: withPeer(cn) });
    expect((await app.inject({ method: "POST", url: "/v1/telemetry", payload: body })).statusCode).toBe(status);
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a fix for another asset", async () => {
    const app = buildGateway({ producer: { send: vi.fn() }, idempotency: new MemoryIdempotencyStore(1000), devices: registry([van]), peer: withPeer("van-0001") });
    const r = await app.inject({ method: "POST", url: "/v1/telemetry", payload: { ...body, external_id: "van-0002" } });
    expect(r.statusCode).toBe(403);
    expect(r.json().detail).toContain("only report for itself");
  });

  it("keeps idempotency keys per device", async () => {
    const send = vi.fn(async () => []);
    const other = { ...van, device_id: "van-0002", external_id: "van-0002" };
    let cn = "van-0001";
    const app = buildGateway({ producer: { send }, idempotency: new MemoryIdempotencyStore(1000), devices: registry([van, other]), peer: () => ({ cn, fingerprint: "AA" }) });
    const req = { method: "POST" as const, url: "/v1/telemetry", payload: body, headers: { "idempotency-key": "same" } };
    await app.inject(req);
    cn = "van-0002";
    const r = await app.inject(req);
    expect(r.headers["idempotent-replayed"]).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("limits each device's requests per second", async () => {
    const app = buildGateway({
      producer: { send: vi.fn(async () => []) },
      idempotency: new MemoryIdempotencyStore(1000),
      devices: registry([van]),
      peer: withPeer("van-0001"),
      rateLimiter: new MemoryRateLimiter(() => 5_000),
    });
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await app.inject({ method: "POST", url: "/v1/telemetry", payload: body })).statusCode);
    expect(statuses).toEqual([202, 202, 429]);
  });
});

describe("idempotency key length", () => {
  it("keeps generated event ids within the contract limit", async () => {
    const { app, send } = setup();
    const key = "k".repeat(128);
    const res = await app.inject({ method: "POST", url: "/v1/telemetry", payload: { events: [fix, fix, fix] }, headers: { "idempotency-key": key } });
    expect(res.statusCode).toBe(202);
    for (const m of sentMessages(send)) expect(decodeTelemetryMessage(m.value).ok).toBe(true);
    const tooLong = await app.inject({ method: "POST", url: "/v1/telemetry", payload: fix, headers: { "idempotency-key": "k".repeat(129) } });
    expect(tooLong.statusCode).toBe(400);
  });
});

describe("signed devices", () => {
  it("accepts fixes signed by the device's key and refuses the rest", async () => {
    const pair = await generateSigningKeyPair();
    const other = await generateSigningKeyPair();
    const device: Device = { device_id: "edge-1", source: "edge", external_id: "edge-1", asset_type: "vehicle", status: "active", cert_fingerprint: null, rate_limit_rps: null, public_key: pair.publicKey };
    const send = vi.fn(async () => []);
    const app = buildGateway({ producer: { send }, idempotency: new MemoryIdempotencyStore(1000), devices: { get: async () => device }, peer: () => ({ cn: "edge-1", fingerprint: "AA" }) });
    const fixOf = (i: number): TelemetryEvent => ({ schema_version: 1, event_id: `edge-1:${i}`, source: "edge", external_id: "edge-1", asset_type: "vehicle", ts: new Date(Date.UTC(2026, 11, 23, 10, 0, i)).toISOString(), lat: 47 + i / 1000, lon: 8 });
    const key = await importSigningKey(pair.privateKey);
    const good = await Promise.all([0, 1, 2].map(async (i) => signPositionEvent(fixOf(i), key)));

    const ok = await app.inject({ method: "POST", url: "/v1/telemetry", payload: { events: good } });
    expect(ok.statusCode).toBe(202);
    const sent = decodeTelemetryMessage(sentMessages(send)[2]!.value);
    expect(sent.ok && sent.event.signature).toBe(good[2]!.signature);

    const wrongKey = await signPositionEvent(fixOf(3), await importSigningKey(other.privateKey));
    const tampered = { ...good[1]!, lat: 1 };
    const unsigned = fixOf(4);
    const bad = await app.inject({ method: "POST", url: "/v1/telemetry", payload: { events: [good[0], wrongKey, tampered, unsigned] } });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().detail).toBe("events.1.signature, events.2.signature, events.3.signature: does not verify with the device's key");
    expect(send).toHaveBeenCalledTimes(1);
  });
});
