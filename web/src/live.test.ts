import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssetPosition, LatestResponse } from "./api.ts";
import { LiveFeed, resolveLiveUrl, type LiveFeedOptions } from "./live.ts";
import { viewBoxContains } from "./viewport.ts";

const T0 = Date.parse("2026-12-18T16:00:00Z");
const ts = (s: number) => new Date(T0 + s * 1000).toISOString();
const asset = (key: string, lon = 8, lat = 47, at = 0): AssetPosition => ({
  asset_key: key,
  asset_id: null,
  source: "opensky",
  external_id: key,
  asset_type: "aircraft",
  callsign: null,
  ts: ts(at),
  lat,
  lon,
  speed_mps: 200,
  heading_deg: 90,
  altitude_m: 9000,
  h3_cell: null,
});
const SWISS = { minLon: 5.75, minLat: 45.5, maxLon: 10.75, maxLat: 48 };

/** A stand-in for the browser's WebSocket that the test drives by hand. */
class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e?: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code = 1000) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code });
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(m: object) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
  lastSubscribe() {
    return this.sent.filter((m) => m.type === "subscribe").at(-1) as { id: number; bbox: number[] | null; max_age: number };
  }
}
const latestSocket = () => FakeSocket.all.at(-1)!;

function feed(overrides: Partial<LiveFeedOptions> = {}, pollAssets: AssetPosition[] = [asset("poll:1")]) {
  const fetchImpl = vi.fn(async () =>
    new Response(JSON.stringify({ server_time: ts(1), count: pollAssets.length, truncated: false, assets: pollAssets } satisfies LatestResponse)),
  );
  const f = new LiveFeed({
    liveUrl: "ws://map/live",
    apiBase: "/api",
    pollMs: 5000,
    maxAgeSeconds: 900,
    WebSocketImpl: FakeSocket as unknown as LiveFeedOptions["WebSocketImpl"],
    fetchImpl: fetchImpl as unknown as typeof fetch,
    now: () => Date.now(),
    reconnectMs: [1000, 8000],
    ...overrides,
  });
  return { f, fetchImpl };
}
const keys = (f: LiveFeed) => f.getState().assets.map((a) => a.asset_key).sort();

beforeEach(() => {
  FakeSocket.all = [];
  vi.useFakeTimers({ now: T0 });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("LiveFeed over WebSocket", () => {
  it("subscribes for the view once open, then goes live on the snapshot", () => {
    const { f, fetchImpl } = feed();
    f.start();
    expect(f.getState().mode).toBe("connecting");
    f.setView(SWISS);
    const ws = latestSocket();
    ws.open();
    expect(ws.lastSubscribe()).toEqual({ type: "subscribe", id: 1, bbox: [5.75, 45.5, 10.75, 48], max_age: 900 });
    ws.receive({ type: "snapshot", id: 1, server_time: ts(2), truncated: false, assets: [asset("a"), asset("b")] });
    expect(f.getState()).toMatchObject({ mode: "live", error: null, updatedAt: T0, skewMs: 2000 });
    expect(keys(f)).toEqual(["a", "b"]);
    expect(fetchImpl).not.toHaveBeenCalled();
    f.stop();
  });

  it("applies deltas: newer fixes win, departures are removed", () => {
    const { f } = feed();
    f.start();
    f.setView(SWISS);
    const ws = latestSocket();
    ws.open();
    ws.receive({ type: "snapshot", id: 1, server_time: ts(0), truncated: false, assets: [asset("a", 8, 47, 5), asset("b")] });
    ws.receive({ type: "delta", server_time: ts(1), assets: [asset("a", 1, 1, 1), asset("c", 9, 46, 6)], left: ["b"] });
    expect(keys(f)).toEqual(["a", "c"]);
    expect(f.getState().assets.find((a) => a.asset_key === "a")).toMatchObject({ lon: 8 });
    f.stop();
  });

  it("re-subscribes when the view changes and ignores the old view's snapshot", () => {
    const { f } = feed();
    f.start();
    f.setView(SWISS);
    const ws = latestSocket();
    ws.open();
    f.setView(SWISS); // same box: no new subscribe
    expect(ws.sent).toHaveLength(1);
    f.setView({ minLon: 90, minLat: 23, maxLon: 91, maxLat: 24 });
    expect(ws.lastSubscribe().id).toBe(2);
    ws.receive({ type: "snapshot", id: 1, server_time: ts(0), truncated: false, assets: [asset("swiss")] });
    expect(keys(f)).toEqual([]);
    ws.receive({ type: "snapshot", id: 2, server_time: ts(0), truncated: true, assets: [asset("dhaka", 90.4, 23.8)] });
    expect(keys(f)).toEqual(["dhaka"]);
    expect(f.getState().truncated).toBe(true);
    f.stop();
  });

  it("drops assets that leave the view or go stale", () => {
    const { f } = feed({ maxAgeSeconds: 60 });
    f.start();
    f.setView(null);
    const ws = latestSocket();
    ws.open();
    ws.receive({ type: "snapshot", id: 1, server_time: ts(0), truncated: false, assets: [asset("old", 8, 47, -59), asset("far", 90, 23)] });
    f.setView(SWISS);
    expect(keys(f)).toEqual(["old"]);
    vi.advanceTimersByTime(2000);
    expect(keys(f)).toEqual([]);
    f.stop();
  });
});

describe("LiveFeed fallback", () => {
  it("polls the query API while the socket is down and stops once live again", async () => {
    const { f, fetchImpl } = feed();
    f.start();
    f.setView(SWISS);
    latestSocket().close(); // the gateway refused
    expect(f.getState().mode).toBe("polling");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]![0 as never])).toContain("/api/v1/assets/latest?bbox=5.75%2C45.5%2C10.75%2C48");
    expect(keys(f)).toEqual(["poll:1"]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    // Reconnect after the backoff (1 s, then 2 s): the first retry fails too.
    expect(FakeSocket.all).toHaveLength(2);
    latestSocket().close();
    await vi.advanceTimersByTimeAsync(2000);
    expect(FakeSocket.all).toHaveLength(3);
    const ws = latestSocket();
    ws.open();
    ws.receive({ type: "snapshot", id: ws.lastSubscribe().id, server_time: ts(0), truncated: false, assets: [asset("live:1")] });
    expect(f.getState().mode).toBe("live");
    expect(keys(f)).toEqual(["live:1"]);
    const polls = fetchImpl.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchImpl).toHaveBeenCalledTimes(polls);
    f.stop();
  });

  it("gives up on a socket that never opens", async () => {
    const { f } = feed({ connectTimeoutMs: 3000 });
    f.start();
    f.setView(SWISS);
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.getState().mode).toBe("polling");
    f.stop();
  });

  it("closes a socket that has gone silent for three heartbeats", async () => {
    const { f } = feed();
    f.start();
    f.setView(SWISS);
    const ws = latestSocket();
    ws.open();
    ws.receive({ type: "hello", server_time: ts(0), flush_ms: 200, heartbeat_ms: 1000 });
    ws.receive({ type: "snapshot", id: 1, server_time: ts(0), truncated: false, assets: [] });
    await vi.advanceTimersByTimeAsync(2500);
    expect(ws.readyState).toBe(1);
    await vi.advanceTimersByTimeAsync(1500);
    expect(ws.readyState).toBe(3);
    expect(f.getState().mode).toBe("polling");
    f.stop();
  });

  it("reports a failed poll", async () => {
    const { f } = feed({ liveUrl: null, fetchImpl: (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch });
    f.start();
    f.setView(SWISS);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.getState()).toMatchObject({ mode: "polling", pushEnabled: false, error: "HTTP 503" });
    f.stop();
  });
});

describe("helpers", () => {
  it("resolves the live URL against the page", () => {
    expect(resolveLiveUrl("/live", "http://localhost:5173/")).toBe("ws://localhost:5173/live");
    expect(resolveLiveUrl("/live", "https://map.example/ops")).toBe("wss://map.example/live");
    expect(resolveLiveUrl("wss://gw.example/v1/live", "https://map.example/")).toBe("wss://gw.example/v1/live");
  });

  it("checks a point against a view box across the antimeridian", () => {
    expect(viewBoxContains({ minLon: 170, minLat: -30, maxLon: -170, maxLat: 0 }, -179, -10)).toBe(true);
    expect(viewBoxContains({ minLon: 170, minLat: -30, maxLon: -170, maxLat: 0 }, 0, -10)).toBe(false);
  });
});

describe("LiveFeed sign-in", () => {
  it("sends the token before subscribing, renews it before expiry, and sends it with polls", async () => {
    let token = "t1";
    const { f, fetchImpl } = feed({ token: async () => token });
    f.start();
    f.setView(SWISS);
    const ws = latestSocket();
    ws.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.sent.map((m) => m.type)).toEqual(["auth", "subscribe"]);
    expect(ws.sent[0]).toEqual({ type: "auth", token: "t1" });
    ws.receive({ type: "hello", server_time: ts(0), heartbeat_ms: 10_000, auth: "required" });
    ws.receive({ type: "signed_in", username: "dana", expires_at: ts(300) });
    ws.receive({ type: "snapshot", id: 1, server_time: ts(0), truncated: false, assets: [asset("a")] });
    token = "t2";
    const beat = async (ms: number) => {
      for (let t = 0; t < ms; t += 10_000) {
        await vi.advanceTimersByTimeAsync(Math.min(10_000, ms - t));
        ws.receive({ type: "heartbeat", server_time: new Date(Date.now()).toISOString() });
      }
    };
    await beat(239_000);
    expect(ws.sent.filter((m) => m.type === "auth")).toHaveLength(1);
    await beat(2_000);
    expect(ws.sent.filter((m) => m.type === "auth").at(-1)).toEqual({ type: "auth", token: "t2" });
    ws.close(4401);
    expect(f.getState().error).toBe("Sign in to see live positions");
    await vi.advanceTimersByTimeAsync(0);
    expect((fetchImpl.mock.calls.at(-1) as unknown as [string, RequestInit])[1].headers).toMatchObject({ authorization: "Bearer t2" });
    f.stop();
  });

  it("reconnects at once when the user signs in after the feed turned them away", async () => {
    let token: string | null = null;
    const { f } = feed({ token: async () => token });
    f.start();
    f.setView(SWISS);
    latestSocket().open();
    await vi.advanceTimersByTimeAsync(0);
    expect(latestSocket().sent.map((m) => m.type)).toEqual(["subscribe"]);
    latestSocket().close(4401);
    const before = FakeSocket.all.length;
    token = "t1";
    f.renewSignIn();
    expect(FakeSocket.all.length).toBe(before + 1);
    latestSocket().open();
    await vi.advanceTimersByTimeAsync(0);
    expect(latestSocket().sent.map((m) => m.type)).toEqual(["auth", "subscribe"]);
    f.stop();
  });
});
