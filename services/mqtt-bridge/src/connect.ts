import mqtt, { type MqttClient } from "mqtt";
import { FLEET_TOPIC_FILTER } from "./payload.ts";
import type { MqttBridge } from "./bridge.ts";

export interface ConnectOptions {
  url: string;
  clientId: string;
  shareGroup: string;
  /** The bridge's service login (the broker refuses anonymous clients). */
  username?: string;
  password?: string;
  /** How long to keep retrying the first connection (default 60 s). */
  connectTimeoutMs?: number;
}

/**
 * Connects the bridge to the broker. The subscription is shared
 * (`$share/<group>/fleet/+/telemetry`), so more bridges means more throughput, and
 * the session persists, so messages published while the bridge restarts wait in
 * the broker.
 *
 * MQTT.js acknowledges each QoS 1 message when it is received. Holding the
 * acknowledgement until Kafka has the message (customHandleAcks) would be safer,
 * but MQTT.js handles incoming packets one at a time, so the bridge could then
 * never batch: measured at under 50 messages a second. So a fix is at risk only
 * while it waits in the bridge's batch (at most MQTT_BRIDGE_FLUSH_MS) if the
 * process crashes; a clean stop flushes first.
 */
export async function connectBridge(bridge: MqttBridge, opts: ConnectOptions): Promise<MqttClient> {
  const client = mqtt.connect(opts.url, {
    clientId: opts.clientId,
    username: opts.username,
    password: opts.password,
    clean: false,
    protocolVersion: 5,
    properties: { sessionExpiryInterval: 3600 },
    reconnectPeriod: 1000,
    // A refused login is retried too (the broker may not reach our sign-in yet).
    reconnectOnConnackError: true,
  });
  client.on("message", (topic, message) => bridge.handle(topic, message, () => undefined));
  await untilConnected(client, opts.connectTimeoutMs ?? 60_000);
  await client.subscribeAsync(`$share/${opts.shareGroup}/${FLEET_TOPIC_FILTER}`, { qos: 1 });
  return client;
}

/**
 * Waits for a client's first connection while MQTT.js retries refusals: the
 * broker may refuse logins for a while at start, until its HTTP sign-in backend
 * reaches the bridge (it reconnects on its own schedule, up to about 15 s).
 * Rejects with the last error after `timeoutMs` and ends the client.
 */
export function untilConnected(client: MqttClient, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let last: unknown;
    const onError = (err: unknown) => (last = err);
    const timer = setTimeout(() => {
      client.off("error", onError);
      client.end(true);
      reject(last instanceof Error ? last : new Error("could not connect to the MQTT broker"));
    }, timeoutMs);
    client.on("error", onError);
    client.once("connect", () => {
      clearTimeout(timer);
      client.off("error", onError);
      resolve();
    });
  });
}
