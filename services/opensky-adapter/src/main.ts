import { pino } from "pino";
import { createIdempotentProducer, createKafka } from "@majid/kafka";
import { FixtureSource, OpenSkyClient, type StatesSource } from "./client.ts";
import { loadConfig } from "./config.ts";
import { creditCost, effectivePollIntervalMs } from "./opensky.ts";
import { OpenSkyPoller } from "./poller.ts";

const log = pino({ name: "opensky-adapter" });
const config = loadConfig();

let source: StatesSource;
let intervalMs: number;
if (config.fixturePath) {
  source = new FixtureSource(config.fixturePath);
  // A fixture costs nothing, so honour any interval (default 10 s).
  intervalMs = config.requestedIntervalMs ?? 10_000;
  log.info({ fixture: config.fixturePath, intervalMs, assetSource: config.assetSource }, "replaying fixture");
} else {
  source = new OpenSkyClient({ bbox: config.bbox });
  intervalMs = effectivePollIntervalMs(config.requestedIntervalMs, config.bbox, config.dailyCredits);
  log.info(
    { bbox: config.bbox, creditsPerRequest: creditCost(config.bbox), dailyCredits: config.dailyCredits, intervalMs },
    "polling OpenSky within the daily credit budget",
  );
}

const producer = createIdempotentProducer(createKafka("opensky-adapter"));
await producer.connect();

const controller = new AbortController();
const stop = (signal: string) => {
  log.info({ signal }, "shutting down");
  controller.abort();
};
process.once("SIGINT", () => stop("SIGINT"));
process.once("SIGTERM", () => stop("SIGTERM"));

await new OpenSkyPoller({ source, producer, intervalMs, assetSource: config.assetSource, log }).run(controller.signal);
await producer.disconnect();
