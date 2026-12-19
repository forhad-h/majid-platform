/**
 * Live push end to end on the dev stack (`make up`): a fix produced to
 * telemetry.raw goes through the position-cache consumer into Redis, out on the
 * update channel, through the WebSocket gateway to two connected clients.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { encodeTelemetryMessage, Topics, type TelemetryEvent } from "@majid/contracts";
import { createIdempotentProducer, createKafka, ensureTopics, type Consumer, type Producer } from "@majid/kafka";
import { createRedis, PositionCache, type PositionFix } from "@majid/positions";
import type { Redis } from "ioredis";
import { buildLiveGateway } from "../../services/live-gateway/src/app.ts";
import { connectHub, LiveHub } from "../../services/live-gateway/src/hub.ts";
import type { ServerMessage } from "../../services/live-gateway/src/protocol.ts";
import { PositionCacheUpdater } from "../../services/position-cache/src/updater.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const SRC = `itl-${run}`;
const PREFIX = `itl-${run}:`;

let producer: Producer;
let redis: Redis;
let subscriber: Redis;
let cache: PositionCache;
let updater: PositionCacheUpdater;
let gateway: Awaited<ReturnType<typeof buildLiveGateway>>;
let url: string;

const event = (id: string, lon: number, lat: number, ts = new Date().toISOString()): TelemetryEvent => ({
  schema_version: 1,
  event_id: `${SRC}:${id}:${ts}`,
  source: SRC,
  external_id: id,
  asset_type: "vehicle",
  callsign: id.toUpperCase(),
  ts,
  lat,
  lon,
  speed_mps: 12,
  heading_deg: 45,
});

async function produce(...events: TelemetryEvent[]) {
  await producer.send({
    topic: Topics.TelemetryRaw,
    messages: events.map((e) => ({ key: `${e.source}:${e.external_id}`, value: encodeTelemetryMessage(e) })),
  });
}

/** A WebSocket client that records frames. */
async function client(bbox: number[] | null) {
  const frames: ServerMessage[] = [];
  const ws = new WebSocket(url);
  ws.onmessage = (e) => frames.push(JSON.parse(String(e.data)) as ServerMessage);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("websocket failed"));
  });
  ws.send(JSON.stringify({ type: "subscribe", id: 1, bbox, sources: [SRC] }));
  const waitFor = async (pred: (m: ServerMessage) => boolean, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const m = frames.find(pred);
      if (m) return m;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`no matching frame; got ${frames.map((f) => f.type).join(",")}`);
  };
  await waitFor((m) => m.type === "snapshot");
  return { ws, frames, waitFor };
}

const hasAsset = (key: string, lat?: number) => (m: ServerMessage) =>
  m.type === "delta" && m.assets.some((a: PositionFix) => a.asset_key === key && (lat === undefined || a.lat === lat));

beforeAll(async () => {
  const kafka = createKafka(`itl-${run}`);
  await ensureTopics(kafka);
  producer = createIdempotentProducer(kafka);
  await producer.connect();

  redis = createRedis();
  subscriber = createRedis(undefined, { maxRetriesPerRequest: null });
  cache = new PositionCache(redis, PREFIX);
  const hub = new LiveHub();
  await connectHub(hub, subscriber, cache.keys.channel);
  gateway = await buildLiveGateway({ hub, search: (q) => cache.search(q), ping: () => cache.ping(), flushMs: 100 });
  await gateway.listen({ host: "127.0.0.1", port: 0 });
  url = `ws://127.0.0.1:${(gateway.server.address() as AddressInfo).port}/v1/live`;

  updater = new PositionCacheUpdater({ kafka, cache, groupId: `itl-cache-${run}`, h3Resolution: 8, fromBeginning: false });
  const joined = new Promise<void>((resolve) => {
    const c: Consumer = updater.consumer;
    c.on(c.events.GROUP_JOIN, () => resolve());
  });
  await updater.start();
  await joined;
});

afterAll(async () => {
  await updater?.stop();
  await gateway?.close();
  await producer?.disconnect();
  if (redis) {
    await redis.del(cache.keys.geo, cache.keys.ts, cache.keys.last);
    redis.disconnect();
  }
  subscriber?.disconnect();
});

describe("live push", () => {
  it("delivers a new fix to two clients within a second", async () => {
    const a = await client([5.9, 45.8, 10.5, 47.8]);
    const b = await client([5.9, 45.8, 10.5, 47.8]);
    const t0 = Date.now();
    await produce(event("van-1", 8.5, 47.3));
    await Promise.all([a.waitFor(hasAsset(`${SRC}:van-1`)), b.waitFor(hasAsset(`${SRC}:van-1`))]);
    const ms = Date.now() - t0;
    console.log(`fix to both clients in ${ms} ms`);
    expect(ms).toBeLessThan(1000);
    a.ws.close();
    b.ws.close();
  });

  it("sends a client only its box, a snapshot on subscribe, and a leave when an asset exits", async () => {
    await produce(event("van-2", 8.0, 46.5));
    await expect.poll(async () => (await cache.search({ bbox: null, maxAgeSeconds: 60, sources: [SRC], limit: 10 })).length).toBeGreaterThanOrEqual(2);

    const swiss = await client([5.9, 45.8, 10.5, 47.8]);
    const snap = swiss.frames.find((m) => m.type === "snapshot")!;
    expect(snap.type === "snapshot" && snap.assets.map((x) => x.external_id).sort()).toEqual(["van-1", "van-2"]);
    const dhaka = await client([90, 23, 91, 24]);

    await produce(event("van-2", 8.1, 46.6), event("truck-bd", 90.4, 23.8));
    await swiss.waitFor(hasAsset(`${SRC}:van-2`, 46.6));
    await dhaka.waitFor(hasAsset(`${SRC}:truck-bd`));
    expect(swiss.frames.some(hasAsset(`${SRC}:truck-bd`))).toBe(false);
    expect(dhaka.frames.some(hasAsset(`${SRC}:van-2`))).toBe(false);

    // van-2 drives out of the Swiss box.
    await produce(event("van-2", 12, 46.6));
    await swiss.waitFor((m) => m.type === "delta" && m.left.includes(`${SRC}:van-2`));
    swiss.ws.close();
    dhaka.ws.close();
  });

  it("ignores an out-of-order fix", async () => {
    const c = await client(null);
    const staleBefore = updater.stats.stale;
    await produce(event("van-1", 1, 1, new Date(Date.now() - 600_000).toISOString()));
    await expect.poll(() => updater.stats.stale, { timeout: 10_000 }).toBeGreaterThan(staleBefore);
    await produce(event("van-1", 8.6, 47.31));
    await c.waitFor(hasAsset(`${SRC}:van-1`, 47.31));
    expect(c.frames.some(hasAsset(`${SRC}:van-1`, 1))).toBe(false);
    c.ws.close();
  });
});
