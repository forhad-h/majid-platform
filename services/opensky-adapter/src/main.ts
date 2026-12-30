import { serviceLogger } from "@majid/telemetry";
import { createIdempotentProducer, createKafka, telemetryEncoderFromEnv } from "@majid/kafka";
import { readFile } from "node:fs/promises";
import {
  creditsPerRequest,
  effectivePollIntervalMs,
  OpenSkyClient,
  parseStatesResponse,
  ReplaySource,
} from "bayt-al-hikma/opensky";
import { loadConfig } from "./config.ts";
import { OpenSkyPoller, type StatesSource } from "./poller.ts";

const log = serviceLogger("opensky-adapter");
const config = loadConfig();

let source: StatesSource;
let intervalMs: number;
if (config.fixturePath) {
  // Replays the saved response as live: aircraft move along their track, stamped now.
  source = new ReplaySource(parseStatesResponse(JSON.parse(await readFile(config.fixturePath, "utf8"))));
  // A fixture costs nothing, so honour any interval (default 10 s).
  intervalMs = config.requestedIntervalMs ?? 10_000;
  log.info({ fixture: config.fixturePath, intervalMs, assetSource: config.assetSource }, "replaying fixture");
} else {
  const client = new OpenSkyClient({ credentials: config.credentials, userAgent: "majid-platform/0.1 (opensky-adapter)" });
  const box = config.bbox;
  source = { fetchStates: () => client.fetchStatesOrThrow(box) };
  intervalMs = effectivePollIntervalMs(config.requestedIntervalMs, box, config.dailyCredits);
  log.info(
    { bbox: box, auth: client.auth, creditsPerRequest: creditsPerRequest(box), dailyCredits: config.dailyCredits, intervalMs },
    "polling OpenSky within the daily credit budget",
  );
}

const { encoding, schemaId, encode } = await telemetryEncoderFromEnv();
log.info({ encoding, schemaId }, "telemetry encoding");

const producer = createIdempotentProducer(createKafka("opensky-adapter"));
await producer.connect();

const controller = new AbortController();
const stop = (signal: string) => {
  log.info({ signal }, "shutting down");
  controller.abort();
};
process.once("SIGINT", () => stop("SIGINT"));
process.once("SIGTERM", () => stop("SIGTERM"));

await new OpenSkyPoller({ source, producer, encode, intervalMs, assetSource: config.assetSource, log }).run(controller.signal);
await producer.disconnect();
