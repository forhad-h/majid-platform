/**
 * Plan 06 against the dev stack: simulated vans publish over MQTT (EMQX), the
 * bridge moves them to telemetry.raw, and bad messages land in the DLQ. Needs
 * MQTT_URL and KAFKA_BROKERS (defaults match the compose file).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mqtt, { type MqttClient } from "mqtt";
import { decodeTelemetryMessage, telemetryEncoder, Topics, type TelemetryEvent } from "@majid/contracts";
import { createIdempotentProducer, createKafka, ensureTopics, registerTelemetrySchema, schemaRegistryFromEnv, type Consumer, type Producer } from "@majid/kafka";
import { PgDeviceRegistry } from "@majid/devices";
import { generateSigningKeyPair, importSigningKey, signPositionEvent } from "bayt-al-hikma/signing";
import { MqttBridge } from "../../services/mqtt-bridge/src/bridge.ts";
import { fleetMessageToEvent } from "../../services/mqtt-bridge/src/payload.ts";
import { FixVerifier } from "../../services/mqtt-bridge/src/verify.ts";
import { connectBridge } from "../../services/mqtt-bridge/src/connect.ts";
import { Fleet, fixMessage } from "../../services/fleet-sim/src/fleet.ts";
import { BRIDGE_LOGIN, MQTT_URL, SIM_LOGIN, connectRetrying, startTestAuth, type TestAuth } from "./mqtt-auth-helper.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const SOURCE = `fleet-it-${run}`;

let producer: Producer;
let consumer: Consumer;
let bridge: MqttBridge;
let bridgeClient: MqttClient;
let publisher: MqttClient;
let signIn: TestAuth;
const events: TelemetryEvent[] = [];
const dlq: { key: string | null; error: string | undefined }[] = [];

async function until(ok: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ok() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
}

beforeAll(async () => {
  signIn = await startTestAuth();
  const kafka = createKafka(`it-fleet-${run}`);
  await ensureTopics(kafka);
  producer = createIdempotentProducer(kafka);
  await producer.connect();

  consumer = kafka.consumer({ groupId: `it-fleet-${run}` });
  await consumer.connect();
  await consumer.subscribe({ topics: [Topics.TelemetryRaw, Topics.TelemetryDlq], fromBeginning: false });
  const joined = new Promise<void>((resolve) => consumer.on(consumer.events.GROUP_JOIN, () => resolve()));
  await consumer.run({
    eachMessage: async ({ topic, message }) => {
      if (topic === Topics.TelemetryDlq) {
        if (message.key?.toString().includes(`it-${run}`)) dlq.push({ key: message.key.toString(), error: message.headers?.["x-error"]?.toString() });
        return;
      }
      const r = decodeTelemetryMessage(message.value);
      if (r.ok && r.event.source === SOURCE) events.push(r.event);
    },
  });
  await joined;

  const schemaId = await registerTelemetrySchema(schemaRegistryFromEnv());
  const verifier = new FixVerifier(new PgDeviceRegistry(signIn.pool, 0));
  bridge = new MqttBridge({ producer, encode: telemetryEncoder("protobuf", schemaId), source: SOURCE, flushMs: 20, verify: (e) => verifier.check(e) });
  bridgeClient = await connectBridge(bridge, { url: MQTT_URL, clientId: `it-bridge-${run}`, shareGroup: `it-${run}`, ...BRIDGE_LOGIN });
  publisher = await connectRetrying(MQTT_URL, { clientId: `it-pub-${run}`, ...SIM_LOGIN });
});

afterAll(async () => {
  await publisher?.endAsync();
  await bridge?.stop();
  // Drop the test's persistent session so the broker doesn't keep it.
  await bridgeClient?.endAsync();
  await mqtt
    .connectAsync(MQTT_URL, { clientId: `it-bridge-${run}`, clean: true, protocolVersion: 5, properties: { sessionExpiryInterval: 0 }, ...BRIDGE_LOGIN })
    .then((c) => c.endAsync())
    .catch(() => undefined);
  await consumer?.disconnect();
  await producer?.disconnect();
  await signIn?.close();
});

describe("fleet over MQTT", () => {
  it("simulated vans reach telemetry.raw as v2 vehicle events, one per fix", async () => {
    const fleet = new Fleet({ size: 25, center: { lat: 47.3769, lon: 8.5417 }, prefix: `it-${run}`, seed: 5 });
    const t0 = Date.now();
    for (let tick = 0; tick < 2; tick++) {
      if (tick > 0) fleet.step(1);
      await Promise.all(
        fleet.fixes(new Date(t0 + tick * 1000)).map((f) => {
          const m = fixMessage(f);
          return publisher.publishAsync(m.topic, m.payload, { qos: 1 });
        }),
      );
    }
    await until(() => events.length >= 50);
    expect(events).toHaveLength(50);
    expect(new Set(events.map((e) => e.external_id)).size).toBe(25);
    expect(events.every((e) => e.asset_type === "vehicle" && e.speed_mps !== undefined)).toBe(true);
    expect(bridge.stats.produced).toBeGreaterThanOrEqual(50);
  });

  it("sends a bad fix to the DLQ with the reason", async () => {
    await publisher.publishAsync(`fleet/it-${run}-bad/telemetry`, '{"lat": 123, "lon": 0}', { qos: 1 });
    await until(() => dlq.length >= 1);
    expect(dlq[0]!.key).toBe(`fleet/it-${run}-bad/telemetry`);
    expect(dlq[0]!.error).toContain("lat");
  });

  it("takes only verified fixes from a device that signs, and none from a revoked one", async () => {
    const id = `it-${run}-signed`;
    const keys = await generateSigningKeyPair();
    const registry = new PgDeviceRegistry(signIn.pool, 0);
    await registry.upsert({ device_id: id, source: SOURCE, external_id: id, asset_type: "vehicle", cert_fingerprint: null, rate_limit_rps: null, public_key: keys.publicKey });
    const topic = `fleet/${id}/telemetry`;
    const body = (ts: string) => ({ lat: 47.38, lon: 8.53, ts });
    // The device signs the event as the bridge forms it from the topic and the payload.
    const signed = async (ts: string) => {
      const r = fleetMessageToEvent(topic, Buffer.from(JSON.stringify(body(ts))), { source: SOURCE, receivedAt: new Date() });
      if (!r.ok) throw new Error(r.error);
      return (await signPositionEvent(r.event, await importSigningKey(keys.privateKey))).signature;
    };
    const t1 = new Date(Date.now() - 3000).toISOString();
    const t2 = new Date(Date.now() - 2000).toISOString();
    const t3 = new Date(Date.now() - 1000).toISOString();
    await publisher.publishAsync(topic, JSON.stringify({ ...body(t1), signature: await signed(t1) }), { qos: 1 });
    await publisher.publishAsync(topic, JSON.stringify(body(t2)), { qos: 1 });
    await publisher.publishAsync(topic, JSON.stringify({ ...body(t3), lat: 47.39, signature: await signed(t3) }), { qos: 1 });
    await until(() => dlq.filter((d) => d.key === topic).length >= 2 && events.some((e) => e.external_id === id));
    expect(events.filter((e) => e.external_id === id).map((e) => e.ts)).toEqual([t1]);
    expect(dlq.filter((d) => d.key === topic).map((d) => d.error)).toEqual([
      `signature: device ${id} signs its fixes, and this one has no signature`,
      `signature: does not verify with device ${id}'s key`,
    ]);
    await registry.setStatus(id, "revoked");
    const t4 = new Date().toISOString();
    await publisher.publishAsync(topic, JSON.stringify({ ...body(t4), signature: await signed(t4) }), { qos: 1 });
    await until(() => dlq.filter((d) => d.key === topic).length >= 3);
    expect(dlq.filter((d) => d.key === topic).at(-1)!.error).toBe(`device ${id} is revoked`);
  });
});

