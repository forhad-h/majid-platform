import { flushLogs, serviceLogger } from "@majid/telemetry";
import mqtt from "mqtt";
import { loadConfig } from "./config.ts";
import { Fleet, fixMessage } from "./fleet.ts";

const log = serviceLogger("fleet-sim");
const config = loadConfig();
const fleet = new Fleet({ ...config });

const client = mqtt.connect(config.mqttUrl, {
  clientId: `fleet-sim-${process.pid}`,
  clean: true,
  username: config.username,
  password: config.password,
  // The broker may refuse logins until it reaches the bridge's sign-in server.
  reconnectOnConnackError: true,
});
client.on("error", (err) => log.warn({ err: err.message }, "mqtt"));
await new Promise((resolve) => client.once("connect", resolve));
log.info({ ...config, password: undefined }, "driving the simulated fleet over MQTT");

let last = Date.now();
let published = 0;
const started = last;
let stopping = false;

async function tick() {
  const now = Date.now();
  fleet.step((now - last) / 1000);
  last = now;
  // Every vehicle reports once per interval; MQTT.js pipelines the publishes.
  await Promise.all(
    fleet.fixes(new Date(now)).map((fix) => {
      const { topic, payload } = fixMessage(fix);
      return client.publishAsync(topic, payload, { qos: config.qos });
    }),
  );
  published += fleet.vehicles.length;
}

const timer = setInterval(() => log.info({ published, vehicles: fleet.vehicles.length }, "progress"), 15_000);

async function stop(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info({ signal, published }, "stopping");
  clearInterval(timer);
  await client.endAsync().catch(() => undefined);
  await flushLogs();
  process.exit(0);
}
process.once("SIGINT", () => void stop("SIGINT"));
process.once("SIGTERM", () => void stop("SIGTERM"));

while (!stopping) {
  const began = Date.now();
  try {
    await tick();
  } catch (err) {
    log.warn({ err: String(err) }, "publish failed");
  }
  if (config.durationS > 0 && Date.now() - started >= config.durationS * 1000) await stop("duration");
  await new Promise((r) => setTimeout(r, Math.max(0, config.intervalMs - (Date.now() - began))));
}
