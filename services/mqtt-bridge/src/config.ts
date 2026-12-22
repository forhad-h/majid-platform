import { hostname } from "node:os";

export interface BridgeConfig {
  mqttUrl: string;
  /** Shared subscription group, so several bridges split the fleet between them. */
  shareGroup: string;
  clientId: string;
  source: string;
  maxBatch: number;
  flushMs: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const int = (name: string, fallback: number, min: number) => {
    const v = Number(env[name] ?? fallback);
    if (!Number.isInteger(v) || v < min) throw new Error(`${name} must be an integer of at least ${min}, got ${env[name]}`);
    return v;
  };
  return {
    mqttUrl: env.MQTT_URL ?? "mqtt://localhost:1883",
    shareGroup: env.MQTT_BRIDGE_GROUP ?? "majid-bridge",
    clientId: env.MQTT_BRIDGE_CLIENT_ID ?? `majid-bridge-${hostname()}`,
    source: env.MQTT_BRIDGE_SOURCE ?? "fleet-mqtt",
    maxBatch: int("MQTT_BRIDGE_MAX_BATCH", 500, 1),
    flushMs: int("MQTT_BRIDGE_FLUSH_MS", 25, 1),
  };
}
