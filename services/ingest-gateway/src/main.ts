import { readFileSync } from "node:fs";
import { flushLogs, serviceLogger, startServiceTelemetry } from "@majid/telemetry";
import { Topics } from "@majid/contracts";
import { PgEdgeSync } from "@majid/edge-sync";
import { createPool } from "@majid/db";
import { createIdempotentProducer, createKafka, regionFromEnv, telemetryEncoderFromEnv, type ProducerBatch } from "@majid/kafka";
import { createRedis } from "@majid/positions";
import { buildGateway, buildHealthServer } from "./app.ts";
import { loadConfig } from "./config.ts";
import { PgDeviceRegistry } from "@majid/devices";
import { MemoryIdempotencyStore, RedisIdempotencyStore, type IdempotencyStore } from "./idempotency.ts";
import { RedisRateLimiter } from "./rate-limit.ts";
import { CoalescingSender } from "bayt-al-hikma/produce";
import { keepServerTlsCurrent, type SecureContextHolder } from "bayt-al-hikma/tls-reload";

// First: spans and metrics (OTLP to the Collector when OTEL_EXPORTER_OTLP_ENDPOINT is set).
const regionSettings = regionFromEnv();
const multiRegion = regionSettings && regionSettings.regions.length > 1 ? regionSettings.region : undefined;
const telemetry = startServiceTelemetry("majid-ingest-gateway");

const config = loadConfig();
const { encode } = await telemetryEncoderFromEnv();
const producer = createIdempotentProducer(createKafka("ingest-gateway"));
let connected = false;
producer.on(producer.events.CONNECT, () => (connected = true));
producer.on(producer.events.DISCONNECT, () => (connected = false));
await producer.connect();

// The producer stays "connected" while its brokers are gone, so a probe asks a
// broker for the telemetry topic every GATEWAY_PROBE_MS. Without an answer the
// gateway reads as not ready and refuses publishes at once (plan 16): devices
// then fail over to another region instead of waiting out producer retries.
const probe = createKafka("ingest-gateway-probe", { retry: { retries: 0 }, connectionTimeout: 1000, requestTimeout: 1500 }).admin();
let brokerAnswered = false;
let probing = false;
const probeBroker = async () => {
  if (probing) return;
  probing = true;
  try {
    await Promise.race([
      probe.connect().then(() => probe.fetchTopicMetadata({ topics: [Topics.TelemetryRaw] })),
      new Promise((_, reject) => setTimeout(() => reject(new Error("probe timed out")), 2000)),
    ]);
    brokerAnswered = true;
  } catch {
    brokerAnswered = false;
  } finally {
    probing = false;
  }
};
await probeBroker();
setInterval(() => void probeBroker(), Number(process.env.GATEWAY_PROBE_MS ?? 2000)).unref();

// Redis (default) lets any replica answer a retry and holds rate limits per device
// across replicas; memory is for a single gateway without Redis.
const redis = config.idempotency === "redis" || config.rateLimitRps > 0 ? createRedis() : null;
const idempotency: IdempotencyStore =
  config.idempotency === "redis" && redis
    ? new RedisIdempotencyStore(redis, config.idempotencyTtlSeconds * 1000)
    : new MemoryIdempotencyStore(config.idempotencyTtlSeconds * 1000);
// The database holds the device registry (mTLS) and edge asset state (EDGE_SYNC, on by default).
const edgeSyncOn = process.env.EDGE_SYNC !== "off";
const pool = config.tls || edgeSyncOn ? createPool(undefined, 4) : null;

// The idempotent producer sends one request at a time: requests that arrive while
// one is in flight go together in the next (group commit), so one slow
// acknowledgement delays two sends' worth of requests, not every request queued.
// (The gateway's messages are kafkajs messages: Buffer values, string keys.)
// The mTLS files as they are at start; read again while running (below).
const TLS_MIN_VERSION = "TLSv1.2";
const tlsAtStart = config.tls
  ? { key: readFileSync(config.tls.keyFile), cert: readFileSync(config.tls.certFile), ca: readFileSync(config.tls.caFile) }
  : null;
const sender = new CoalescingSender({ sendBatch: (batch) => producer.sendBatch(batch as ProducerBatch) });
const app = buildGateway({
  producer: sender,
  encode,
  idempotency,
  isReady: () => connected && brokerAnswered,
  region: regionFromEnv()?.region,
  logger: serviceLogger("ingest-gateway"),
  rateLimiter: redis && config.rateLimitRps > 0 ? new RedisRateLimiter(redis) : undefined,
  rateLimitRps: config.rateLimitRps,
  edgeSync: pool && edgeSyncOn ? new PgEdgeSync(pool, { region: multiRegion }) : undefined,
  // mTLS: only clients with a certificate from the device CA get past the handshake,
  // and only registered, active devices get past the gateway.
  ...(config.tls && pool
    ? {
        devices: new PgDeviceRegistry(pool),
        https: {
          https: {
            ...tlsAtStart!,
            requestCert: true,
            rejectUnauthorized: true,
            minVersion: TLS_MIN_VERSION,
          },
        },
      }
    : {}),
});
await app.listen({ host: "0.0.0.0", port: config.port });
// Certificate rotation without a restart: a new gateway certificate, key or device
// CA in the files (a Kubernetes Secret updated in place) serves the next
// connections; open ones keep theirs. A set that isn't usable yet (a certificate
// beside the old key) is logged and skipped until it is.
const tlsWatcher =
  config.tls && tlsAtStart
    ? keepServerTlsCurrent(app.server as unknown as SecureContextHolder, {
        files: { key: config.tls.keyFile, cert: config.tls.certFile, ca: config.tls.caFile },
        initial: tlsAtStart,
        intervalMs: config.tls.reloadSeconds * 1000,
        contextOptions: { minVersion: TLS_MIN_VERSION },
        onReload: (info) =>
          app.log.info(
            { subject: info.subject, fingerprint256: info.fingerprint256, validTo: info.validTo, caCertificates: info.caCount },
            "gateway certificates reloaded",
          ),
        onError: (err) => app.log.warn({ err: err.message }, "gateway certificate files not usable yet, keeping the current ones"),
      })
    : undefined;
// Plain HTTP health checks beside the mTLS listener (Route 53 can't present a device certificate).
const health = config.healthPort ? buildHealthServer({ isReady: () => connected && brokerAnswered, region: regionFromEnv()?.region }) : undefined;
if (health && config.healthPort) await health.listen({ host: "0.0.0.0", port: config.healthPort });
app.log.info({ tls: config.tls ? "mtls" : "off", idempotency: config.idempotency, rateLimitRps: config.rateLimitRps }, "gateway up");

async function shutdown() {
  tlsWatcher?.stop();
  await health?.close();
  await app.close();
  await producer.disconnect();
  redis?.disconnect();
  await pool?.end();
  await telemetry.shutdown().catch(() => {});
  await flushLogs();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
