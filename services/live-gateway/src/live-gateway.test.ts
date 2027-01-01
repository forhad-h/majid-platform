import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestIssuer } from "bayt-al-hikma/auth/testing";
import type { PositionFix, SearchQuery } from "@majid/positions";
import { buildLiveGateway } from "./app.ts";
import { LiveHub } from "./hub.ts";
import type { ServerMessage } from "./protocol.ts";
import { LiveSession } from "./session.ts";
import { liveAuthFromEnv } from "./auth.ts";

const fix = (key: string, lon: number, lat: number, ts = "2026-12-18T16:00:00.000Z", source = "opensky"): PositionFix => ({
  asset_key: key,
  asset_id: null,
  source,
  external_id: key.split(":")[1] ?? key,
  asset_type: "aircraft",
  callsign: null,
  ts,
  lat,
  lon,
  speed_mps: 200,
  heading_deg: 90,
  altitude_m: 9000,
  h3_cell: null,
});

const NOW = new Date("2026-12-18T16:00:01Z");
const SWISS = [5.9, 45.8, 10.5, 47.8];

function session(rows: PositionFix[] = [], opts: { buffered?: number; search?: (q: SearchQuery) => Promise<PositionFix[]> } = {}) {
  const sent: ServerMessage[] = [];
  const close = vi.fn();
  const search = vi.fn(opts.search ?? (async (q: SearchQuery) => rows.slice(0, q.limit)));
  const s = new LiveSession({
    send: (m) => sent.push(m),
    bufferedAmount: () => opts.buffered ?? 0,
    search,
    close,
    now: () => NOW,
    maxLimit: 3,
  });
  const last = () => sent[sent.length - 1]!;
  return { s, sent, search, close, last };
}

const subscribe = (bbox: number[] | null, extra: object = {}) => JSON.stringify({ type: "subscribe", id: 1, bbox, ...extra });

describe("LiveSession", () => {
  it("answers a subscribe with a snapshot from the cache", async () => {
    const { s, last, search } = session([fix("o:a", 8, 47)]);
    await s.onMessage(subscribe(SWISS, { max_age: 120, sources: ["opensky"] }));
    expect(search).toHaveBeenCalledWith({
      bbox: { minLon: 5.9, minLat: 45.8, maxLon: 10.5, maxLat: 47.8 },
      maxAgeSeconds: 120,
      sources: ["opensky"],
      limit: 4,
    });
    expect(last()).toEqual({ type: "snapshot", id: 1, server_time: NOW.toISOString(), truncated: false, assets: [fix("o:a", 8, 47)] });
  });

  it("marks a snapshot cut at the limit as truncated", async () => {
    const { s, last } = session([1, 2, 3, 4, 5].map((i) => fix(`o:${i}`, 8, 47)));
    await s.onMessage(subscribe(null));
    expect(last()).toMatchObject({ type: "snapshot", truncated: true });
    expect((last() as { assets: unknown[] }).assets).toHaveLength(3);
  });

  it("sends changes inside the box as one coalesced delta", async () => {
    const { s, sent, last } = session();
    await s.onMessage(subscribe(SWISS));
    s.onUpdate([fix("o:a", 8, 47), fix("o:far", 90, 23)]);
    s.onUpdate([fix("o:a", 8.1, 47, "2026-12-18T16:00:05.000Z")]);
    s.flush();
    expect(last()).toEqual({
      type: "delta",
      server_time: NOW.toISOString(),
      assets: [fix("o:a", 8.1, 47, "2026-12-18T16:00:05.000Z")],
      left: [],
    });
    const n = sent.length;
    s.flush();
    expect(sent).toHaveLength(n); // nothing pending, nothing sent
  });

  it("tells the client when an asset it holds leaves the box", async () => {
    const { s, last } = session([fix("o:a", 8, 47)]);
    await s.onMessage(subscribe(SWISS));
    s.onUpdate([fix("o:a", 11, 47), fix("o:b", 12, 47)]);
    s.flush();
    expect(last()).toMatchObject({ type: "delta", assets: [], left: ["o:a"] });
  });

  it("filters by source and wraps across the antimeridian", async () => {
    const { s, last } = session();
    await s.onMessage(subscribe([170, -30, -170, 0], { sources: ["sim"] }));
    s.onUpdate([fix("sim:e", 179.5, -17, undefined, "sim"), fix("sim:w", -179.5, -14, undefined, "sim"), fix("o:x", 179, -10)]);
    s.flush();
    expect((last() as { assets: PositionFix[] }).assets.map((a) => a.asset_key)).toEqual(["sim:e", "sim:w"]);
  });

  it("keeps to the limit for new assets in deltas", async () => {
    const { s, last } = session([1, 2, 3].map((i) => fix(`o:${i}`, 8, 47)));
    await s.onMessage(subscribe(null));
    s.onUpdate([fix("o:new", 8, 47), fix("o:1", 8.2, 47)]);
    s.flush();
    expect((last() as { assets: PositionFix[] }).assets.map((a) => a.asset_key)).toEqual(["o:1"]);
  });

  it("holds changes while the socket is backed up, then sends the newest", async () => {
    let buffered = 5_000_000;
    const sent: ServerMessage[] = [];
    const s = new LiveSession({ send: (m) => sent.push(m), bufferedAmount: () => buffered, search: async () => [], close: () => {}, now: () => NOW });
    await s.onMessage(subscribe(null));
    s.onUpdate([fix("o:a", 8, 47)]);
    s.flush();
    expect(sent.map((m) => m.type)).toEqual(["snapshot"]);
    expect(s.stats.skippedFlushes).toBe(1);
    buffered = 0;
    s.onUpdate([fix("o:a", 9, 47, "2026-12-18T16:00:09.000Z")]);
    s.flush();
    expect(sent[1]).toMatchObject({ type: "delta", assets: [{ lon: 9 }] });
  });

  it("sends nothing before the first subscribe or while a snapshot is loading", async () => {
    let release!: (v: PositionFix[]) => void;
    const { s, sent } = session([], { search: () => new Promise((r) => (release = r)) });
    s.onUpdate([fix("o:a", 8, 47)]);
    s.flush();
    expect(sent).toEqual([]);
    const done = s.onMessage(subscribe(SWISS));
    s.onUpdate([fix("o:b", 8, 47)]);
    s.flush();
    expect(sent).toEqual([]);
    release([]);
    await done;
    s.flush();
    expect(sent.map((m) => m.type)).toEqual(["snapshot", "delta"]);
  });

  it("drops a snapshot that a newer subscribe overtook", async () => {
    const releases: ((v: PositionFix[]) => void)[] = [];
    const { s, sent } = session([], { search: () => new Promise((r) => releases.push(r)) });
    const first = s.onMessage(JSON.stringify({ type: "subscribe", id: 1, bbox: SWISS }));
    const second = s.onMessage(JSON.stringify({ type: "subscribe", id: 2, bbox: null }));
    releases[1]!([]);
    releases[0]!([fix("o:a", 8, 47)]);
    await Promise.all([first, second]);
    expect(sent).toEqual([{ type: "snapshot", id: 2, server_time: NOW.toISOString(), truncated: false, assets: [] }]);
  });

  it.each([
    "not json",
    JSON.stringify({ type: "hello" }),
    JSON.stringify({ type: "subscribe", bbox: [0, 10, 1, 5] }),
    JSON.stringify({ type: "subscribe", bbox: [0, 0, 200, 1] }),
    JSON.stringify({ type: "subscribe", bbox: null, max_age: 0 }),
    JSON.stringify({ type: "subscribe", bbox: null, sources: ["bad name"] }),
    JSON.stringify({ type: "subscribe", bbox: null, extra: 1 }),
  ])("answers %s with an error and keeps going", async (raw) => {
    const { s, last, search } = session();
    await s.onMessage(raw);
    expect(last()).toMatchObject({ type: "error", error: "invalid_message" });
    expect(search).not.toHaveBeenCalled();
  });

  it("closes the connection when the cache can't be read", async () => {
    const { s, close } = session([], { search: async () => Promise.reject(new Error("down")) });
    await s.onMessage(subscribe(null));
    expect(close).toHaveBeenCalledWith(1011, "position cache unavailable");
  });
});

describe("LiveHub", () => {
  it("decodes channel messages and counts bad ones", () => {
    const hub = new LiveHub();
    const onUpdate = vi.fn();
    hub.add({ onUpdate } as unknown as LiveSession);
    hub.dispatchRaw(JSON.stringify({ v: 1, at: NOW.toISOString(), fixes: [fix("o:a", 8, 47)] }));
    hub.dispatchRaw("garbage");
    expect(onUpdate).toHaveBeenCalledWith([fix("o:a", 8, 47)]);
    expect(hub.stats).toEqual({ messages: 1, fixes: 1, dropped: 1 });
  });
});

describe("live gateway over WebSocket", () => {
  let app: Awaited<ReturnType<typeof buildLiveGateway>> | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("says hello, answers a subscribe and pushes a delta", async () => {
    const hub = new LiveHub();
    app = await buildLiveGateway({ hub, search: async () => [fix("o:a", 8, 47)], ping: async () => {}, flushMs: 20, now: () => NOW });
    await app.ready();
    const frames: ServerMessage[] = [];
    const ws = await app.injectWS("/v1/live", {}, { onInit: (w) => w.on("message", (d) => frames.push(JSON.parse(d.toString()) as ServerMessage)) });
    const next = (type: ServerMessage["type"]) =>
      new Promise<ServerMessage>((resolve) => {
        const check = () => {
          const m = frames.find((f) => f.type === type);
          if (m) resolve(m);
          else setTimeout(check, 5);
        };
        check();
      });
    ws.send(subscribe(SWISS));
    expect(await next("snapshot")).toMatchObject({ assets: [{ asset_key: "o:a" }] });
    hub.dispatch([fix("o:b", 9, 46)]);
    expect(await next("delta")).toMatchObject({ assets: [{ asset_key: "o:b" }], left: [] });
    expect(frames[0]).toMatchObject({ type: "hello", flush_ms: 20 });
    ws.terminate();
  });

  it("refuses origins outside the allow list and reports readiness", async () => {
    const hub = new LiveHub();
    const ping = vi.fn(async () => {});
    app = await buildLiveGateway({ hub, search: async () => [], ping, allowedOrigins: ["http://localhost:5173"] });
    await app.ready();
    await expect(app.injectWS("/v1/live", { headers: { origin: "https://evil.example" } })).rejects.toThrow();
    const ok = await app.injectWS("/v1/live", { headers: { origin: "http://localhost:5173" } });
    ok.terminate();
    expect((await app.inject({ url: "/readyz" })).statusCode).toBe(200);
    ping.mockRejectedValueOnce(new Error("down"));
    expect((await app.inject({ url: "/readyz" })).statusCode).toBe(503);
  });

  describe("sign-in on the feed", async () => {
    const issuer = await createTestIssuer("http://oidc.test/realms/majid", "majid-api");
    const open = async (mode: "optional" | "required", roles?: string[]) => {
      const hub = new LiveHub();
      app = await buildLiveGateway({
        hub,
        search: async () => [fix("o:a", 8, 47)],
        ping: async () => {},
        flushMs: 20,
        now: () => NOW,
        auth: { mode, verifier: issuer.verifier("majid-api"), signInWithinMs: 1000, ...(roles ? { roles } : {}) },
      });
      await app.ready();
      const frames: ServerMessage[] = [];
      let closed: { code: number; reason: string } | null = null;
      const ws = await app.injectWS("/v1/live", {}, {
        onInit: (w) => {
          w.on("message", (d) => frames.push(JSON.parse(d.toString()) as ServerMessage));
          w.on("close", (code, reason) => (closed = { code, reason: reason.toString() }));
        },
      });
      const next = (pred: (m: ServerMessage) => boolean, ms = 2000) =>
        new Promise<ServerMessage>((resolve, reject) => {
          const until = Date.now() + ms;
          const check = () => {
            const m = frames.find(pred);
            if (m) resolve(m);
            else if (Date.now() > until) reject(new Error(`no frame; got ${JSON.stringify(frames)}`));
            else setTimeout(check, 5);
          };
          check();
        });
      const waitClosed = async (ms = 2000) => {
        const until = Date.now() + ms;
        while (!closed && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
        return closed as { code: number; reason: string } | null;
      };
      return { ws, frames, next, waitClosed };
    };

    it("asks for sign-in, refuses a subscribe before it, and serves a signed-in watcher", async () => {
      const { ws, next } = await open("required");
      expect(await next((m) => m.type === "hello")).toMatchObject({ auth: "required" });
      ws.send(subscribe(SWISS));
      expect(await next((m) => m.type === "error")).toMatchObject({ error: "unauthorized" });
      // The subscribe right behind the token waits for its check.
      ws.send(JSON.stringify({ type: "auth", token: await issuer.token({ username: "vera", roles: ["viewer"] }) }));
      ws.send(subscribe(SWISS));
      expect(await next((m) => m.type === "signed_in")).toMatchObject({ username: "vera" });
      expect(await next((m) => m.type === "snapshot")).toMatchObject({ assets: [{ asset_key: "o:a" }] });
      ws.terminate();
    });

    it("closes a connection that doesn't sign in in time, or whose token expires", async () => {
      const a = await open("required");
      expect(await a.waitClosed()).toEqual({ code: 4401, reason: "sign in within 1 s" });
      await app!.close();
      const b = await open("required");
      // Token expiry is in whole seconds, so a 1 s token issued late in a second
      // can be expired by the time a slow runner checks it: 2 s leaves room.
      b.ws.send(JSON.stringify({ type: "auth", token: await issuer.token({ ttlSec: 2 }) }));
      await b.next((m) => m.type === "signed_in");
      expect(await b.waitClosed(4000)).toEqual({ code: 4401, reason: "token expired" });
    });

    it("refuses bad tokens and missing roles; optional lets anonymous watchers in", async () => {
      const r = await open("required", ["dispatcher"]);
      r.ws.send(JSON.stringify({ type: "auth", token: "nope" }));
      expect(await r.next((m) => m.type === "error")).toMatchObject({ error: "unauthorized" });
      r.ws.send(JSON.stringify({ type: "auth", token: await issuer.token({ roles: ["viewer"] }) }));
      expect(await r.waitClosed()).toEqual({ code: 4403, reason: "needs one of the roles dispatcher" });
      await app!.close();
      const o = await open("optional");
      expect(await o.next((m) => m.type === "hello")).toMatchObject({ auth: "optional" });
      o.ws.send(subscribe(SWISS));
      expect(await o.next((m) => m.type === "snapshot")).toMatchObject({ assets: [{ asset_key: "o:a" }] });
      o.ws.terminate();
    });
  });
});

describe("liveAuthFromEnv", () => {
  it("is off without an issuer, optional with one, and checks its settings", () => {
    expect(liveAuthFromEnv({}).mode).toBe("off");
    const a = liveAuthFromEnv({ OIDC_ISSUER: "http://kc/realms/majid/", LIVE_GATEWAY_ROLES: "viewer, dispatcher" });
    expect(a.mode).toBe("optional");
    expect(a.roles).toEqual(["viewer", "dispatcher"]);
    expect(liveAuthFromEnv({ OIDC_ISSUER: "http://kc/realms/majid", LIVE_GATEWAY_AUTH: "required" }).mode).toBe("required");
    expect(() => liveAuthFromEnv({ LIVE_GATEWAY_AUTH: "required" })).toThrow(/OIDC_ISSUER/);
    expect(() => liveAuthFromEnv({ LIVE_GATEWAY_AUTH: "maybe" })).toThrow(/LIVE_GATEWAY_AUTH/);
  });
});
