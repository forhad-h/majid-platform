/**
 * Device sign-in over MQTT: EMQX's mTLS listener takes only registered, active
 * devices, each on its own telemetry topic; no anonymous clients anywhere.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MqttClient } from "mqtt";
import { PgDeviceRegistry } from "@majid/devices";
import { MQTTS_URL, MQTT_URL, connectOnce, connectRetrying, startTestAuth, type TestAuth } from "./mqtt-auth-helper.ts";

const run = Date.now().toString(36);
const pki = ".tmp/pki";
const ok = `it-mq-${run}-ok`;
const revoked = `it-mq-${run}-rev`;
const stranger = `it-mq-${run}-unknown`;

const reasonOf = (ack: unknown) => (ack as { reasonCode?: number } | undefined)?.reasonCode ?? 0;

const tls = (id: string) => ({
  ca: readFileSync(`${pki}/device-ca.crt`),
  cert: readFileSync(`${pki}/devices/${id}.crt`),
  key: readFileSync(`${pki}/devices/${id}.key`),
  rejectUnauthorized: true,
  protocolVersion: 5 as const,
  clientId: `${id}-c`,
});

let signIn: TestAuth;
let device: MqttClient;

beforeAll(async () => {
  for (const id of [ok, revoked, stranger]) execFileSync("scripts/dev-pki.sh", ["device", id]);
  signIn = await startTestAuth();
  const registry = new PgDeviceRegistry(signIn.pool, 0);
  for (const id of [ok, revoked]) {
    await registry.upsert({ device_id: id, source: "fleet-mqtt", external_id: id, asset_type: "vehicle", cert_fingerprint: null, rate_limit_rps: null });
  }
  await registry.setStatus(revoked, "revoked");
  // Waits out EMQX reconnecting to this test's sign-in server.
  device = await connectRetrying(MQTTS_URL, tls(ok));
}, 90_000);

afterAll(async () => {
  await device?.endAsync();
  await signIn?.close();
});

describe("MQTT device sign-in", () => {
  it("lets a registered device publish to its own topic", async () => {
    const ack = await device.publishAsync(`fleet/${ok}/telemetry`, "{}", { qos: 1 });
    expect(reasonOf(ack)).toBe(0);
  });

  it("refuses its fixes on another vehicle's topic", async () => {
    const res = await device.publishAsync(`fleet/${ok}-other/telemetry`, "{}", { qos: 1 }).then(
      reasonOf,
      (e: { code?: number }) => e.code ?? -1,
    );
    expect(res).toBe(135); // Not authorized
  });

  it("refuses a revoked device, an unregistered one, and a client with no certificate", async () => {
    expect(await connectOnce(MQTTS_URL, tls(revoked))).toBe(135);
    expect(await connectOnce(MQTTS_URL, tls(stranger))).toBe(135);
    const { cert: _c, key: _k, ...noCert } = tls(ok);
    expect(await connectOnce(MQTTS_URL, noCert)).not.toBeNull();
  });

  it("refuses anonymous clients and wrong passwords on the internal listener", async () => {
    expect(await connectOnce(MQTT_URL, { clientId: `anon-${run}`, protocolVersion: 5 })).toBe(135);
    expect(await connectOnce(MQTT_URL, { clientId: `bad-${run}`, protocolVersion: 5, username: "majid-bridge", password: "nope" })).toBe(135);
    // A device's name is no login without its certificate.
    expect(await connectOnce(MQTT_URL, { clientId: `name-${run}`, protocolVersion: 5, username: ok })).toBe(135);
  });

  it("counts what it decided", () => {
    expect(signIn.auth.stats.allowed).toBeGreaterThan(0);
    expect(signIn.auth.stats.denied).toBeGreaterThanOrEqual(5);
    expect(signIn.auth.stats.refusedTopics).toBeGreaterThanOrEqual(1);
  });
});
