import { createIdempotentProducer, createKafka, telemetryEncoderFromEnv } from "@majid/kafka";
import { buildGateway } from "./app.ts";
import { MemoryIdempotencyStore } from "./idempotency.ts";

const port = Number(process.env.GATEWAY_PORT ?? 8080);
const ttlSeconds = Number(process.env.GATEWAY_IDEMPOTENCY_TTL_SECONDS ?? 86_400);

const { encode } = await telemetryEncoderFromEnv();
const producer = createIdempotentProducer(createKafka("ingest-gateway"));
let connected = false;
producer.on(producer.events.CONNECT, () => (connected = true));
producer.on(producer.events.DISCONNECT, () => (connected = false));
await producer.connect();

const app = buildGateway({
  producer,
  encode,
  idempotency: new MemoryIdempotencyStore(ttlSeconds * 1000),
  isReady: () => connected,
  logger: { level: process.env.LOG_LEVEL ?? "info" },
});
await app.listen({ host: "0.0.0.0", port });

async function shutdown() {
  await app.close();
  await producer.disconnect();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
