import { pino } from "pino";
import { createIdempotentProducer, createKafka, telemetryEncoderFromEnv } from "@majid/kafka";
import { MqttBridge } from "./bridge.ts";
import { loadConfig } from "./config.ts";
import { connectBridge } from "./connect.ts";

const log = pino({ name: "mqtt-bridge" });
const config = loadConfig();
const { encoding, schemaId, encode } = await telemetryEncoderFromEnv();

const producer = createIdempotentProducer(createKafka("mqtt-bridge"));
await producer.connect();

const bridge = new MqttBridge({ producer, encode, source: config.source, maxBatch: config.maxBatch, flushMs: config.flushMs, log });
const client = await connectBridge(bridge, { url: config.mqttUrl, clientId: config.clientId, shareGroup: config.shareGroup });
client.on("reconnect", () => log.warn({}, "reconnecting to the MQTT broker"));
client.on("error", (err) => log.error({ err: String(err) }, "mqtt error"));
log.info({ ...config, encoding, schemaId }, "bridging fleet/+/telemetry to telemetry.raw");

const timer = setInterval(() => log.info(bridge.stats, "progress"), 15_000);

async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  clearInterval(timer);
  await bridge.stop();
  await client.endAsync().catch(() => undefined);
  await producer.disconnect().catch(() => undefined);
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
