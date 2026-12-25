import { hostname } from "node:os";

export interface BridgeConfig {
  mqttUrl: string;
  /** Shared subscription group, so several bridges split the fleet between them. */
  shareGroup: string;
  clientId: string;
  source: string;
  maxBatch: number;
  flushMs: number;
  /** The bridge's own login on the broker's internal listener. */
  username: string;
  password: string;
  /** Port for the broker's sign-in calls (0: don't serve them). */
  authPort: number;
  /** `name:password:role,...`: the services that may log in with a password. */
  serviceUsers: string;
}

/** Development logins; set MQTT_SERVICE_USERS, MQTT_USERNAME and MQTT_PASSWORD elsewhere. */
export const DEV_SERVICE_USERS = "majid-bridge:majid-bridge-dev:superuser,majid-fleet-sim:majid-sim-dev:publisher";

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  // The development logins are public (they are in this repository), so a
  // production image refuses to start on them.
  if (env.NODE_ENV === "production") {
    for (const name of ["MQTT_SERVICE_USERS", "MQTT_PASSWORD"]) {
      if (!env[name]) throw new Error(`${name} must be set in production (the development logins are public)`);
    }
  }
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
    username: env.MQTT_USERNAME ?? "majid-bridge",
    password: env.MQTT_PASSWORD ?? "majid-bridge-dev",
    authPort: int("MQTT_AUTH_PORT", 8096, 0),
    serviceUsers: env.MQTT_SERVICE_USERS ?? DEV_SERVICE_USERS,
  };
}
