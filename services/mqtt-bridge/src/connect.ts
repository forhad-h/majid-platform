import mqtt, { type MqttClient } from "mqtt";
import { FLEET_TOPIC_FILTER } from "./payload.ts";
import type { MqttBridge } from "./bridge.ts";

export interface ConnectOptions {
  url: string;
  clientId: string;
  shareGroup: string;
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
    clean: false,
    protocolVersion: 5,
    properties: { sessionExpiryInterval: 3600 },
    reconnectPeriod: 1000,
  });
  client.on("message", (topic, message) => bridge.handle(topic, message, () => undefined));
  await new Promise<void>((resolve, reject) => {
    client.once("connect", () => resolve());
    client.once("error", reject);
  });
  await client.subscribeAsync(`$share/${opts.shareGroup}/${FLEET_TOPIC_FILTER}`, { qos: 1 });
  return client;
}
