/**
 * Plan 10 against the dev stack (Postgres for the device registry, Redis shared by
 * two gateway replicas): a client without a certificate from the device CA is
 * refused at the handshake, an unregistered or revoked device is refused by the
 * gateway, a retry sent to the other replica gets the first answer, and each
 * device's requests per second are limited across both replicas, and a new
 * gateway certificate in the files serves the next connection without a restart.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import type { TLSSocket } from "node:tls";
import { request } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { createPool, migrate, type Pool } from "@majid/db";
import { createRedis } from "@majid/positions";
import { buildGateway } from "../../services/ingest-gateway/src/app.ts";
import { PgDeviceRegistry } from "@majid/devices";
import { RedisIdempotencyStore } from "../../services/ingest-gateway/src/idempotency.ts";
import { RedisRateLimiter } from "../../services/ingest-gateway/src/rate-limit.ts";
import { keepServerTlsCurrent, readTlsMaterial, type SecureContextHolder } from "bayt-al-hikma/tls-reload";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const DEVICE = `it-van-${run}`;
const LIMITED = `it-busy-${run}`;
const STRANGER = `it-stranger-${run}`;
const pki = mkdtempSync(join(tmpdir(), "majid-pki-"));
const rogue = mkdtempSync(join(tmpdir(), "majid-rogue-"));
const script = join(process.cwd(), "scripts/dev-pki.sh");

let pool: Pool;
let registry: PgDeviceRegistry;
const redis = createRedis();
const send = vi.fn(async () => []);
const replicas: FastifyInstance[] = [];
const ports: number[] = [];

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
  /** The gateway certificate the connection got. */
  fingerprint: string;
}

function post(port: number, device: string | null, dir = pki, headers: Record<string, string> = {}, payload: object = { ts: new Date().toISOString(), lat: 47.37, lon: 8.54 }): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "localhost",
        port,
        path: "/v1/telemetry",
        method: "POST",
        // A new connection each time (the default agent keeps connections open).
        agent: false,
        ca: readFileSync(join(pki, "device-ca.crt")),
        ...(device ? { cert: readFileSync(join(dir, "devices", `${device}.crt`)), key: readFileSync(join(dir, "devices", `${device}.key`)) } : {}),
        headers: { "content-type": "application/json", ...headers },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        const fingerprint = (res.socket as TLSSocket).getPeerCertificate().fingerprint256;
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text ? JSON.parse(text) : {}, fingerprint }));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(payload));
  });
}

beforeAll(async () => {
  execFileSync("bash", [script, "init", pki]);
  for (const d of [DEVICE, LIMITED, STRANGER]) execFileSync("bash", [script, "device", d, pki]);
  execFileSync("bash", [script, "init", rogue]);
  execFileSync("bash", [script, "device", DEVICE, rogue]);

  pool = createPool();
  await migrate(pool);
  registry = new PgDeviceRegistry(pool, 0); // no cache, so a revoke shows at once
  await registry.upsert({ device_id: DEVICE, source: "fleet-http", external_id: DEVICE, asset_type: "vehicle", cert_fingerprint: null, rate_limit_rps: null });
  await registry.upsert({ device_id: LIMITED, source: "fleet-http", external_id: LIMITED, asset_type: "vehicle", cert_fingerprint: null, rate_limit_rps: 3 });

  const https = {
    https: {
      key: readFileSync(join(pki, "gateway.key")),
      cert: readFileSync(join(pki, "gateway.crt")),
      ca: readFileSync(join(pki, "device-ca.crt")),
      requestCert: true,
      rejectUnauthorized: true,
    },
  };
  for (let i = 0; i < 2; i++) {
    const app = buildGateway({
      producer: { send },
      idempotency: new RedisIdempotencyStore(redis, 60_000, `it-idem-${run}:`),
      rateLimiter: new RedisRateLimiter(redis, `it-rl-${run}:`),
      devices: registry,
      https,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    replicas.push(app);
    ports.push((app.server.address() as AddressInfo).port);
  }
});

afterAll(async () => {
  for (const app of replicas) await app.close();
  await pool.query("DELETE FROM devices WHERE device_id = ANY($1)", [[DEVICE, LIMITED]]);
  await pool.end();
  redis.disconnect();
  rmSync(pki, { recursive: true, force: true });
  rmSync(rogue, { recursive: true, force: true });
});

describe("gateway with mTLS and shared state", () => {
  it("refuses a client without a certificate at the handshake", async () => {
    await expect(post(ports[0]!, null)).rejects.toThrow();
  });

  it("refuses a certificate from another CA at the handshake", async () => {
    await expect(post(ports[0]!, DEVICE, rogue)).rejects.toThrow();
  });

  it("refuses a valid certificate for a device that isn't registered", async () => {
    const r = await post(ports[0]!, STRANGER);
    expect(r.status).toBe(403);
    expect(String(r.body.detail)).toContain("not registered");
  });

  it("accepts a registered device and answers its retry on the other replica", async () => {
    send.mockClear();
    const headers = { "idempotency-key": `retry-${run}` };
    const payload = { ts: "2026-12-23T10:00:00Z", lat: 47.37, lon: 8.54 };
    const first = await post(ports[0]!, DEVICE, pki, headers, payload);
    expect(first.status).toBe(202);
    const retry = await post(ports[1]!, DEVICE, pki, headers, payload);
    expect(retry.status).toBe(202);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(retry.body).toEqual(first.body);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("limits a device's requests per second across both replicas", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) statuses.push((await post(ports[i % 2]!, LIMITED)).status);
    expect(statuses).toContain(429);
    expect(statuses.filter((s) => s === 202).length).toBeLessThanOrEqual(6); // 3 a second, over at most two seconds
  });

  it("serves a new gateway certificate from the files without a restart", async () => {
    // The files the gateway reads, as a Secret volume mounts them.
    const live = mkdtempSync(join(tmpdir(), "majid-gateway-tls-"));
    for (const [from, to] of [["gateway.key", "tls.key"], ["gateway.crt", "tls.crt"], ["device-ca.crt", "ca.crt"]])
      copyFileSync(join(pki, from!), join(live, to!));
    const files = { key: join(live, "tls.key"), cert: join(live, "tls.crt"), ca: join(live, "ca.crt") };
    const reloaded: string[] = [];
    const watcher = keepServerTlsCurrent(replicas[0]!.server as unknown as SecureContextHolder, {
      files,
      initial: await readTlsMaterial(files),
      intervalMs: 60_000,
      contextOptions: { minVersion: "TLSv1.2" },
      onReload: (info) => reloaded.push(info.fingerprint256),
    });
    try {
      const before = await post(ports[0]!, DEVICE);
      expect(before.status).toBe(202);
      expect(before.fingerprint).toBe(new X509Certificate(readFileSync(join(pki, "gateway.crt"))).fingerprint256);

      execFileSync("bash", [script, "server", "gateway-next", pki]);
      const next = new X509Certificate(readFileSync(join(pki, "gateway-next.crt"))).fingerprint256;
      copyFileSync(join(pki, "gateway-next.key"), files.key);
      copyFileSync(join(pki, "gateway-next.crt"), files.cert);
      expect(await watcher.check()).toBe(true);
      expect(reloaded).toEqual([next]);

      const after = await post(ports[0]!, DEVICE);
      expect(after.status).toBe(202);
      expect(after.fingerprint).toBe(next);
      // Device certificates are still checked against the CA after the swap.
      await expect(post(ports[0]!, DEVICE, rogue)).rejects.toThrow();
    } finally {
      watcher.stop();
      rmSync(live, { recursive: true, force: true });
    }
  });

  it("refuses a revoked device", async () => {
    await registry.setStatus(DEVICE, "revoked");
    expect((await post(ports[1]!, DEVICE)).status).toBe(403);
  });
});
