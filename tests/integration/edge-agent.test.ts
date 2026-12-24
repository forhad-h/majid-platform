/**
 * Plan 11's demo against the dev stack: an edge agent records 10 minutes of signed
 * fixes with the network cut, then reconnects; the backlog goes through the mTLS
 * gateway into Kafka and TimescaleDB in order, and every fix verifies with the
 * device's registered public key. Time is compressed: the 600 fixes are a second
 * apart but recorded in a moment.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { decodeTelemetryMessage, telemetryEncoder, Topics, type TelemetryEvent } from "@majid/contracts";
import { createPool, migrate, type Pool } from "@majid/db";
import { createIdempotentProducer, createKafka, ensureTopics, registerTelemetrySchema, schemaRegistryFromEnv, type Consumer, type Producer } from "@majid/kafka";
import { importSigningKey, importVerifyKey, verifyPositionEvent } from "bayt-al-hikma/signing";
import { buildGateway } from "../../services/ingest-gateway/src/app.ts";
import { PgDeviceRegistry } from "../../services/ingest-gateway/src/devices.ts";
import { MemoryIdempotencyStore } from "../../services/ingest-gateway/src/idempotency.ts";
import { TelemetryWriter } from "../../services/telemetry-writer/src/consumer.ts";
import { TelemetryRepository } from "../../services/telemetry-writer/src/repository.ts";
import { EdgeAgent } from "../../services/edge-agent/src/agent.ts";
import { FixBuffer } from "../../services/edge-agent/src/buffer.ts";
import { failoverSender, gatewayPool, httpsSender } from "../../services/edge-agent/src/transport.ts";
import { Uploader, type SendBatch } from "../../services/edge-agent/src/uploader.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const DEVICE = `it-edge-${run}`;
const SOURCE = `edge-it-${run}`;
const pki = mkdtempSync(join(tmpdir(), "majid-edge-pki-"));
const work = mkdtempSync(join(tmpdir(), "majid-edge-"));

let pool: Pool;
let producer: Producer;
let writer: TelemetryWriter;
let consumer: Consumer;
let gateway: FastifyInstance;
let port = 0;
const onKafka: TelemetryEvent[] = [];

beforeAll(async () => {
  execFileSync("bash", ["scripts/dev-pki.sh", "init", pki]);
  execFileSync("bash", ["scripts/dev-pki.sh", "device", DEVICE, pki]);
  pool = createPool();
  await migrate(pool);
  const registry = new PgDeviceRegistry(pool, 0);
  await registry.upsert({
    device_id: DEVICE,
    source: SOURCE,
    external_id: DEVICE,
    asset_type: "vehicle",
    cert_fingerprint: null,
    rate_limit_rps: null,
    public_key: readFileSync(join(pki, "devices", `${DEVICE}.ed25519.pub`), "utf8"),
  });

  const kafka = createKafka(`it-edge-${run}`);
  await ensureTopics(kafka);
  producer = createIdempotentProducer(kafka);
  await producer.connect();
  consumer = kafka.consumer({ groupId: `it-edge-watch-${run}` });
  await consumer.connect();
  await consumer.subscribe({ topic: Topics.TelemetryRaw, fromBeginning: false });
  const watching = new Promise<void>((r) => consumer.on(consumer.events.GROUP_JOIN, () => r()));
  await consumer.run({
    eachMessage: async ({ message }) => {
      const d = decodeTelemetryMessage(message.value);
      if (d.ok && d.event.source === SOURCE) onKafka.push(d.event);
    },
  });
  writer = new TelemetryWriter({ kafka, repository: new TelemetryRepository(pool, 8), groupId: `it-edge-writer-${run}`, fromBeginning: false });
  const writing = new Promise<void>((r) => {
    const c = (writer as unknown as { consumer: Consumer }).consumer;
    c.on(c.events.GROUP_JOIN, () => r());
  });
  await writer.start();
  await Promise.all([watching, writing]);

  gateway = buildGateway({
    producer,
    encode: telemetryEncoder("protobuf", await registerTelemetrySchema(schemaRegistryFromEnv())),
    idempotency: new MemoryIdempotencyStore(60_000),
    devices: registry,
    https: {
      https: {
        key: readFileSync(join(pki, "gateway.key")),
        cert: readFileSync(join(pki, "gateway.crt")),
        ca: readFileSync(join(pki, "device-ca.crt")),
        requestCert: true,
        rejectUnauthorized: true,
      },
    },
  });
  await gateway.listen({ host: "127.0.0.1", port: 0 });
  port = (gateway.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await gateway?.close();
  await consumer?.disconnect();
  await writer?.stop();
  await producer?.disconnect();
  await pool.query("DELETE FROM telemetry WHERE source = $1", [SOURCE]);
  await pool.query("DELETE FROM assets WHERE source = $1", [SOURCE]);
  await pool.query("DELETE FROM devices WHERE device_id = $1", [DEVICE]);
  await pool.end();
  rmSync(pki, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

describe("edge agent through a 10-minute outage", () => {
  it("lands the whole backlog in order, every fix signed and verified", async () => {
    const buffer = new FixBuffer(join(work, "buffer.sqlite"));
    const agent = new EdgeAgent(
      { deviceId: DEVICE, source: SOURCE, externalId: DEVICE, assetType: "vehicle" },
      await importSigningKey(readFileSync(join(pki, "devices", `${DEVICE}.ed25519`), "utf8")),
      buffer,
    );
    const https = httpsSender({
      url: `https://localhost:${port}/v1/telemetry`,
      ca: readFileSync(join(pki, "device-ca.crt")),
      cert: readFileSync(join(pki, "devices", `${DEVICE}.crt`)),
      key: readFileSync(join(pki, "devices", `${DEVICE}.key`)),
    });
    let online = false;
    const send: SendBatch = (events, key) => (online ? https(events, key) : Promise.reject(new Error("network down")));
    const uploader = new Uploader(buffer, send, DEVICE, 250);

    // 10 minutes offline at one fix a second, trying to upload every 10 seconds.
    const start = Date.now() - 11 * 60_000;
    for (let s = 0; s < 600; s++) {
      await agent.record(start + s * 1000);
      if (s % 10 === 9) expect(await uploader.flush()).toBe(false);
    }
    expect(buffer.pending()).toBe(600);

    online = true;
    expect(await uploader.flush()).toBe(true);
    expect(uploader.stats).toMatchObject({ sent: 600, rejected: 0, batches: 3 });
    expect(buffer.pending()).toBe(0);

    const deadline = Date.now() + 30_000;
    const stored = async () => Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM telemetry WHERE source = $1", [SOURCE])).rows[0]!.n);
    while ((onKafka.length < 600 || (await stored()) < 600) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));

    // In order on Kafka, and every fix verifies after travelling as v2 Protobuf.
    expect(onKafka.map((e) => e.event_id)).toEqual(Array.from({ length: 600 }, (_, i) => `${DEVICE}:${i + 1}`));
    const key = await importVerifyKey(readFileSync(join(pki, "devices", `${DEVICE}.ed25519.pub`), "utf8"));
    const verified = await Promise.all(onKafka.map((e) => verifyPositionEvent(e, key)));
    expect(verified.every(Boolean)).toBe(true);

    // Stored once each, signatures kept, a second apart.
    const rows = await pool.query<{ ts: Date; signature: string | null }>("SELECT ts, signature FROM telemetry WHERE source = $1 ORDER BY ts", [SOURCE]);
    expect(rows.rows).toHaveLength(600);
    expect(rows.rows.every((r) => r.signature?.startsWith("ed25519:"))).toBe(true);
    expect(rows.rows[599]!.ts.getTime() - rows.rows[0]!.ts.getTime()).toBe(599_000);
    buffer.close();
  });
});

describe("edge agent with regional gateways (plan 16)", () => {
  it("fails over when a region refuses connections or answers 503, and says where each batch landed", async () => {
    const tlsServer = {
      https: {
        key: readFileSync(join(pki, "gateway.key")),
        cert: readFileSync(join(pki, "gateway.crt")),
        ca: readFileSync(join(pki, "device-ca.crt")),
        requestCert: true,
        rejectUnauthorized: true,
      },
    };
    const registry = new PgDeviceRegistry(pool, 0);
    let bReady = true;
    const regional = (region: string, isReady: () => boolean) =>
      buildGateway({ producer, idempotency: new MemoryIdempotencyStore(60_000), devices: registry, https: tlsServer, region, isReady });
    const a = regional("a", () => true);
    const b = regional("b", () => bReady);
    const c = regional("c", () => true);
    for (const g of [a, b, c]) await g.listen({ host: "127.0.0.1", port: 0 });
    const url = (g: FastifyInstance) => `https://localhost:${(g.server.address() as AddressInfo).port}/v1/telemetry`;
    const tls = {
      ca: readFileSync(join(pki, "device-ca.crt")),
      cert: readFileSync(join(pki, "devices", `${DEVICE}.crt`)),
      key: readFileSync(join(pki, "devices", `${DEVICE}.key`)),
    };
    const regions = gatewayPool({ urls: `a=${url(a)},b=${url(b)},c=${url(c)}`, tls, intervalMs: 60_000 });
    const send = failoverSender(regions, tls);
    const agent = new EdgeAgent(
      { deviceId: DEVICE, source: SOURCE, externalId: DEVICE, assetType: "vehicle" },
      await importSigningKey(readFileSync(join(pki, "devices", `${DEVICE}.ed25519`), "utf8")),
      new FixBuffer(join(work, "regions.sqlite")),
    );
    const fix = async (s: number) => [await agent.record(Date.now() - 60_000 + s * 1000)];
    try {
      await regions.checkAll();
      expect(await send(await fix(1), "r-1")).toMatchObject({ status: 202, region: "a", body: { region: "a" } });

      // Region a goes away: the next batch lands in b with no wait for a health check.
      await a.close();
      expect(await send(await fix(2), "r-2")).toMatchObject({ status: 202, region: "b" });
      expect(regions.current().name).toBe("b");

      // Region b loses its Kafka (readyz and publishes answer 503): c takes over.
      bReady = false;
      expect(await send(await fix(3), "r-3")).toMatchObject({ status: 202, region: "c" });
      expect(regions.switches.map((e) => `${e.from?.name}->${e.to.name} ${e.reason}`)).toEqual(["a->b failover", "b->c failover"]);
      // Health checks agree: a and b are down.
      await regions.checkAll();
      expect(regions.status().map((r) => [r.name, r.healthy])).toEqual([
        ["a", false],
        ["b", false],
        ["c", true],
      ]);
    } finally {
      regions.stop();
      await b.close();
      await c.close();
    }
  });
});
