import { flushLogs, serviceLogger } from "@majid/telemetry";
import { createRedis, PositionCache } from "@majid/positions";
import { buildLiveGateway } from "./app.ts";
import { liveAuthFromEnv } from "./auth.ts";
import { connectHub, LiveHub } from "./hub.ts";

const port = Number(process.env.LIVE_GATEWAY_PORT ?? 8091);
const allowedOrigins = (process.env.LIVE_GATEWAY_ORIGINS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const redis = createRedis();
// Pub/sub needs a connection of its own.
const subscriber = createRedis(undefined, { maxRetriesPerRequest: null });
const cache = new PositionCache(redis);
const hub = new LiveHub();
await connectHub(hub, subscriber, cache.keys.channel);

const app = await buildLiveGateway({
  hub,
  search: (q) => cache.search(q),
  ping: () => cache.ping(),
  allowedOrigins,
  auth: liveAuthFromEnv(),
  logger: serviceLogger("live-gateway"),
});
await app.listen({ host: "0.0.0.0", port });

const statsTimer = setInterval(() => app.log.info({ clients: hub.sessions.size, ...hub.stats }, "progress"), 30_000);

async function shutdown() {
  clearInterval(statsTimer);
  await app.close();
  subscriber.disconnect();
  redis.disconnect();
  await flushLogs();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
