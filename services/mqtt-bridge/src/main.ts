import { flushLogs, serviceLogger } from "@majid/telemetry";
import { createPool } from "@majid/db";
import { PgDeviceRegistry } from "@majid/devices";
import { createIdempotentProducer, createKafka, telemetryEncoderFromEnv } from "@majid/kafka";
import { MqttAuth, parseServiceUsers, startAuthServer } from "./auth.ts";
import { MqttBridge } from "./bridge.ts";
import { loadConfig } from "./config.ts";
import { connectBridge } from "./connect.ts";
import { EmqxAdmin, RevocationWatch } from "./revocation.ts";

const log = serviceLogger("mqtt-bridge");
const config = loadConfig();
const { encoding, schemaId, encode } = await telemetryEncoderFromEnv();

// The broker asks this process who may connect and publish (EMQX HTTP auth), so
// serve that before connecting: the bridge's own login goes through it too.
const pool = config.authPort > 0 ? createPool(undefined, 4) : null;
const registry = pool ? new PgDeviceRegistry(pool, 5_000) : null;
const auth = registry ? new MqttAuth(registry, parseServiceUsers(config.serviceUsers), log) : null;
const authServer = auth ? await startAuthServer(auth, config.authPort) : null;
if (authServer) log.info({ port: config.authPort }, "serving broker sign-in (devices from the registry)");

// A device revoked while connected is disconnected within MQTT_REVOKE_CHECK_MS.
const revocations =
  pool && registry && config.adminUrl
    ? new RevocationWatch({
        devices: registry,
        broker: new EmqxAdmin(config.adminUrl, config.adminKey, config.adminSecret),
        pool,
        everyMs: config.revokeCheckMs,
        log,
      })
    : null;
revocations?.start();

const producer = createIdempotentProducer(createKafka("mqtt-bridge"));
await producer.connect();

const bridge = new MqttBridge({ producer, encode, source: config.source, maxBatch: config.maxBatch, flushMs: config.flushMs, log });
const client = await connectBridge(bridge, {
  url: config.mqttUrl,
  clientId: config.clientId,
  shareGroup: config.shareGroup,
  username: config.username,
  password: config.password,
});
client.on("reconnect", () => log.warn({}, "reconnecting to the MQTT broker"));
client.on("error", (err) => log.error({ err: String(err) }, "mqtt error"));
log.info({ ...config, password: undefined, serviceUsers: undefined, adminSecret: undefined, encoding, schemaId }, "bridging fleet/+/telemetry to telemetry.raw");

const timer = setInterval(() => log.info({ ...bridge.stats, auth: auth?.stats, revocations: revocations?.stats }, "progress"), 15_000);

async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  clearInterval(timer);
  await revocations?.stop();
  await bridge.stop();
  await client.endAsync().catch(() => undefined);
  await producer.disconnect().catch(() => undefined);
  authServer?.close();
  await pool?.end().catch(() => undefined);
  await flushLogs();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
