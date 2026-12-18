import { describe, expect, it, vi } from "vitest";
import { decodeTelemetryMessage } from "@majid/contracts";
import { buildGateway } from "./app.ts";
import { MemoryIdempotencyStore } from "./idempotency.ts";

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
});

describe("MemoryIdempotencyStore", () => {
  it("expires entries after the TTL and stays bounded", () => {
    let now = 0;
    const s = new MemoryIdempotencyStore(1000, 2, () => now);
    const done = Promise.resolve({ status: 202, body: {} });
    s.remember("a", "h", done);
    now = 999;
    expect(s.lookup("a")).toBeDefined();
    now = 1000;
    expect(s.lookup("a")).toBeUndefined();
    s.remember("b", "h", done);
    s.remember("c", "h", done);
    s.remember("d", "h", done);
    expect(s.size).toBe(2);
    expect(s.lookup("b")).toBeUndefined();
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
