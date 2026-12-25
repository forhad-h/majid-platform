/**
 * For integration tests that use the dev broker: EMQX asks the bridge's sign-in
 * server (MQTT_AUTH_PORT, 8096) who may connect, so a test serves it itself, and
 * connects with retries, because EMQX reconnects to a new sign-in server on its
 * own schedule (up to about 15 s).
 */
import type { Server } from "node:http";
import mqtt, { type IClientOptions, type MqttClient } from "mqtt";
import { createPool, type Pool } from "@majid/db";
import { PgDeviceRegistry } from "@majid/devices";
import { MqttAuth, parseServiceUsers, startAuthServer } from "../../services/mqtt-bridge/src/auth.ts";
import { DEV_SERVICE_USERS } from "../../services/mqtt-bridge/src/config.ts";
import { untilConnected } from "../../services/mqtt-bridge/src/connect.ts";

export const MQTT_URL = process.env.MQTT_URL ?? "mqtt://localhost:1883";
export const MQTTS_URL = process.env.MQTTS_URL ?? "mqtts://localhost:8883";
export const BRIDGE_LOGIN = { username: "majid-bridge", password: "majid-bridge-dev" };
export const SIM_LOGIN = { username: "majid-fleet-sim", password: "majid-sim-dev" };

export interface TestAuth {
  auth: MqttAuth;
  pool: Pool;
  close(): Promise<void>;
}

export async function startTestAuth(): Promise<TestAuth> {
  const pool = createPool(undefined, 2);
  const auth = new MqttAuth(new PgDeviceRegistry(pool, 0), parseServiceUsers(DEV_SERVICE_USERS));
  const server: Server = await startAuthServer(auth, Number(process.env.MQTT_AUTH_PORT ?? 8096));
  return {
    auth,
    pool,
    close: async () => {
      await new Promise((r) => server.close(r));
      await pool.end();
    },
  };
}

/** Connects, retrying refusals until `timeoutMs`; rejects with the last error. */
export async function connectRetrying(url: string, opts: IClientOptions, timeoutMs = 45_000): Promise<MqttClient> {
  const client = mqtt.connect(url, { reconnectPeriod: 500, reconnectOnConnackError: true, ...opts });
  await untilConnected(client, timeoutMs);
  return client;
}

/** Tries once: resolves with the refusal's reason code, or null if it connected (and disconnects). */
export function connectOnce(url: string, opts: IClientOptions): Promise<number | null> {
  return new Promise((resolve) => {
    const client = mqtt.connect(url, { reconnectPeriod: 0, connectTimeout: 10_000, ...opts });
    client.once("connect", () => {
      client.end(true);
      resolve(null);
    });
    client.once("error", (e: unknown) => {
      client.end(true);
      resolve((e as { code?: number }).code ?? -1);
    });
  });
}
