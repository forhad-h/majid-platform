import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";

describe("gateway config", () => {
  it("serves plain HTTP with Redis idempotency and no limits by default", () => {
    expect(loadConfig({})).toMatchObject({ port: 8080, healthPort: null, idempotency: "redis", rateLimitRps: 0, tls: null });
  });

  it("turns on mTLS with per-device limits and the dev PKI paths", () => {
    expect(loadConfig({ GATEWAY_TLS: "mtls" })).toMatchObject({
      rateLimitRps: 50,
      tls: { certFile: ".tmp/pki/gateway.crt", keyFile: ".tmp/pki/gateway.key", caFile: ".tmp/pki/device-ca.crt" },
    });
  });

  it("serves health checks on a port of their own when asked", () => {
    expect(loadConfig({ GATEWAY_HEALTH_PORT: "8081" }).healthPort).toBe(8081);
  });

  it("rejects unknown settings", () => {
    expect(() => loadConfig({ GATEWAY_TLS: "tls" })).toThrow();
    expect(() => loadConfig({ GATEWAY_IDEMPOTENCY: "disk" })).toThrow();
    expect(() => loadConfig({ GATEWAY_RATE_LIMIT_RPS: "-1" })).toThrow();
    expect(() => loadConfig({ GATEWAY_HEALTH_PORT: "8080" })).toThrow(/other than GATEWAY_PORT/);
    expect(() => loadConfig({ GATEWAY_HEALTH_PORT: "http" })).toThrow();
  });
});
