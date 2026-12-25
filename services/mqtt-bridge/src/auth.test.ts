import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Device, DeviceRegistry } from "@majid/devices";
import { MqttAuth, parseServiceUsers, startAuthServer } from "./auth.ts";

const device = (id: string, status: Device["status"] = "active"): Device => ({
  device_id: id,
  source: "fleet-mqtt",
  external_id: id,
  asset_type: "vehicle",
  status,
  cert_fingerprint: null,
  rate_limit_rps: null,
});

const registry: DeviceRegistry = {
  get: async (id) => ({ "van-1": device("van-1"), "van-2": device("van-2", "revoked") })[id] ?? null,
};
const users = parseServiceUsers("bridge:s3cret:superuser, sim:pw:publisher");

describe("parseServiceUsers", () => {
  it("reads name:password:role entries", () => {
    expect(users).toEqual([
      { username: "bridge", password: "s3cret", role: "superuser" },
      { username: "sim", password: "pw", role: "publisher" },
    ]);
  });
  it("refuses a bad entry", () => {
    expect(() => parseServiceUsers("bridge:pw:admin")).toThrow();
    expect(() => parseServiceUsers("bridge")).toThrow();
  });
});

describe("MqttAuth", () => {
  const auth = new MqttAuth(registry, users);

  it("lets an active device in by its certificate, and no one else", async () => {
    expect(await auth.authenticate({ username: "van-1", cn: "van-1" })).toEqual({ result: "allow", is_superuser: false });
    expect((await auth.authenticate({ username: "van-2", cn: "van-2" })).result).toBe("deny"); // revoked
    expect((await auth.authenticate({ username: "van-9", cn: "van-9" })).result).toBe("deny"); // unknown
    expect((await auth.authenticate({ username: "van-3", cn: "van-1" })).result).toBe("deny"); // name mismatch
  });

  it("lets services in by password only", async () => {
    expect(await auth.authenticate({ username: "bridge", password: "s3cret" })).toEqual({ result: "allow", is_superuser: true });
    expect(await auth.authenticate({ username: "sim", password: "pw" })).toEqual({ result: "allow", is_superuser: false });
    expect((await auth.authenticate({ username: "bridge", password: "wrong" })).result).toBe("deny");
    expect((await auth.authenticate({ username: "van-1" })).result).toBe("deny"); // a device name without a certificate
    expect((await auth.authenticate({})).result).toBe("deny"); // anonymous
  });

  it("lets a device publish only to its own telemetry topic", async () => {
    expect(await auth.authorize({ username: "van-1", topic: "fleet/van-1/telemetry", action: "publish" })).toBe("allow");
    expect(await auth.authorize({ username: "van-1", topic: "fleet/van-3/telemetry", action: "publish" })).toBe("deny");
    expect(await auth.authorize({ username: "van-1", topic: "fleet/+/telemetry", action: "subscribe" })).toBe("deny");
    expect(await auth.authorize({ username: "van-1", topic: "other/topic", action: "publish" })).toBe("deny");
    expect(await auth.authorize({ username: "van-2", topic: "fleet/van-2/telemetry", action: "publish" })).toBe("deny");
  });

  it("lets the publisher service publish fleet telemetry and the superuser do anything", async () => {
    expect(await auth.authorize({ username: "sim", topic: "fleet/van-7/telemetry", action: "publish" })).toBe("allow");
    expect(await auth.authorize({ username: "sim", topic: "$share/g/fleet/+/telemetry", action: "subscribe" })).toBe("deny");
    expect(await auth.authorize({ username: "bridge", topic: "$share/g/fleet/+/telemetry", action: "subscribe" })).toBe("allow");
  });
});

describe("startAuthServer", () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = await startAuthServer(new MqttAuth(registry, users), 0, "127.0.0.1");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  const post = (path: string, body: string) =>
    fetch(base + path, { method: "POST", body, headers: { "content-type": "application/json" } }).then((r) => r.json() as Promise<{ result: string; is_superuser?: boolean }>);

  it("answers EMQX's sign-in and topic calls", async () => {
    expect(await post("/mqtt/authn", JSON.stringify({ username: "van-1", cn: "van-1", password: "", clientid: "c" }))).toEqual({
      result: "allow",
      is_superuser: false,
    });
    expect(await post("/mqtt/authz", JSON.stringify({ username: "van-1", topic: "fleet/van-3/telemetry", action: "publish" }))).toEqual({
      result: "deny",
    });
  });

  it("denies a broken request", async () => {
    expect((await post("/mqtt/authn", "{not json")).result).toBe("deny");
    expect((await post("/mqtt/authz", "[]")).result).toBe("deny");
  });
});
