import { createHash, randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from "fastify";
import {
  assetKey,
  encodeTelemetryMessage,
  parseTelemetryEvent,
  TELEMETRY_SCHEMA_VERSION,
  Topics,
  type TelemetryEncoder,
  type TelemetryEvent,
} from "@majid/contracts";
import type { Producer } from "@majid/kafka";
import type { TLSSocket } from "node:tls";
import type { Device, DeviceRegistry } from "./devices.ts";
import type { IdempotencyStore, StoredResponse } from "./idempotency.ts";
import type { RateLimiter } from "./rate-limit.ts";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Validates what devices send: the event envelope, where the gateway fills in the
 * version and, when missing, the id. Returns the events or a description of every
 * problem, prefixed with the event's index in a batch.
 */
export function parseInput(
  body: unknown,
  maxBatch: number,
  eventId: (i: number) => string,
  /** With a device certificate: who every fix is from. A fix naming anyone else is refused. */
  device?: Pick<Device, "source" | "external_id" | "asset_type">,
): { ok: true; events: TelemetryEvent[] } | { ok: false; error: string; status?: number } {
  let inputs: unknown[];
  let batch = false;
  if (isObject(body) && "events" in body) {
    const extra = Object.keys(body).filter((k) => k !== "events");
    if (extra.length > 0) return { ok: false, error: `${extra[0]}: unknown field` };
    if (!Array.isArray(body.events) || body.events.length < 1 || body.events.length > maxBatch) {
      return { ok: false, error: `events: must be a list of 1 to ${maxBatch} events` };
    }
    inputs = body.events;
    batch = true;
  } else {
    inputs = [body];
  }
  const events: TelemetryEvent[] = [];
  const problems: string[] = [];
  let forbidden = false;
  inputs.forEach((input, i) => {
    if (isObject(input) && input.schema_version !== undefined && input.schema_version !== TELEMETRY_SCHEMA_VERSION) {
      problems.push(`${batch ? `events.${i}.` : ""}schema_version: must be ${TELEMETRY_SCHEMA_VERSION}`);
      return;
    }
    if (device && isObject(input)) {
      const other = (["source", "external_id", "asset_type"] as const).find((k) => input[k] !== undefined && input[k] !== device[k]);
      if (other) {
        problems.push(`${batch ? `events.${i}.` : ""}${other}: a device may only report for itself`);
        forbidden = true;
        return;
      }
    }
    const filled = isObject(input)
      ? {
          ...input,
          ...(device ? { source: device.source, external_id: device.external_id, asset_type: device.asset_type } : {}),
          schema_version: TELEMETRY_SCHEMA_VERSION,
          event_id: input.event_id ?? eventId(i),
        }
      : input;
    const r = parseTelemetryEvent(filled);
    if (r.ok) events.push(r.event);
    else problems.push(batch ? r.error.split("; ").map((p) => `events.${i}.${p}`).join("; ") : r.error);
  });
  if (problems.length > 0) return { ok: false, error: problems.join("; "), ...(forbidden ? { status: 403 } : {}) };
  return { ok: true, events };
}

export interface GatewayOptions {
  producer: Pick<Producer, "send">;
  /** Kafka value encoding; v1 JSON unless main passes the registered Protobuf encoder. */
  encode?: TelemetryEncoder;
  idempotency: IdempotencyStore;
  isReady?: () => boolean;
  maxBatch?: number;
  logger?: FastifyServerOptions["logger"];
  /** Fastify's https options for mTLS (see main.ts); the gateway itself only reads the peer certificate. */
  https?: FastifyServerOptions & { https: object };
  /**
   * With a registry, every request needs a client certificate whose common name is
   * an active device (and, if pinned, whose fingerprint matches).
   */
  devices?: DeviceRegistry;
  /** Requests per second per device (or per address without devices), default 50. */
  rateLimiter?: RateLimiter;
  rateLimitRps?: number;
  /** How long a retry waits for the same key's first request to finish (default 10 s). */
  pendingWaitMs?: number;
  /** Reads the client certificate; tests replace it, since inject() has no TLS socket. */
  peer?: (req: FastifyRequest) => { cn: string; fingerprint: string } | null;
}

/** The client certificate's common name and SHA-256 fingerprint, when the request came over mTLS. */
export function peerIdentity(socket: unknown): { cn: string; fingerprint: string } | null {
  const tls = socket as Partial<TLSSocket>;
  if (typeof tls.getPeerCertificate !== "function" || !tls.authorized) return null;
  const cert = tls.getPeerCertificate();
  const cn = Array.isArray(cert?.subject?.CN) ? cert.subject.CN[0] : cert?.subject?.CN;
  if (!cn) return null;
  return { cn, fingerprint: cert.fingerprint256 };
}

// Kept short enough that `${key}#${index}` stays within the 200-character event_id limit.
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;

export function buildGateway(opts: GatewayOptions): FastifyInstance {
  const app = Fastify({ ...(opts.https ?? {}), logger: opts.logger ?? false, bodyLimit: 2 * 1024 * 1024 });
  const maxBatch = opts.maxBatch ?? 1000;
  const encode = opts.encode ?? encodeTelemetryMessage;

  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    const ready = opts.isReady?.() ?? true;
    return reply.code(ready ? 200 : 503).send({ status: ready ? "ready" : "kafka unavailable" });
  });

  async function accept(body: unknown, key: string | undefined, device: Device | null): Promise<StoredResponse> {
    // A retried request with the same key gets the same ids, so downstream dedup works too.
    const parsed = parseInput(body, maxBatch, (i) => (key ? `${key}#${i}` : randomUUID()), device ?? undefined);
    if (!parsed.ok) {
      const status = parsed.status ?? 400;
      return { status, body: { error: status === 403 ? "forbidden" : "invalid_telemetry", detail: parsed.error } };
    }
    const events = parsed.events;
    try {
      await opts.producer.send({
        topic: Topics.TelemetryRaw,
        acks: -1,
        messages: events.map((e) => ({ key: assetKey(e), value: encode(e) })),
      });
    } catch (err) {
      app.log.error({ err }, "kafka produce failed");
      return { status: 503, body: { error: "unavailable", detail: "telemetry backbone unavailable, retry later" } };
    }
    return { status: 202, body: { accepted: events.length, event_ids: events.map((e) => e.event_id) } };
  }

  const rateLimitRps = opts.rateLimitRps ?? 50;
  const pendingWaitMs = opts.pendingWaitMs ?? 10_000;
  const reused = { error: "idempotency_key_reused", detail: "this Idempotency-Key was already used with a different request body" };

  /** Who is calling: the device behind the client certificate, or null without a registry. */
  async function identify(req: FastifyRequest): Promise<{ device: Device | null; client: string } | { status: number; error: string; detail: string }> {
    if (!opts.devices) return { device: null, client: `ip:${req.ip}` };
    const peer = opts.peer ? opts.peer(req) : peerIdentity(req.raw.socket);
    if (!peer) return { status: 401, error: "unauthenticated", detail: "a valid device certificate is required" };
    const device = await opts.devices.get(peer.cn);
    if (!device || device.status !== "active") {
      return { status: 403, error: "forbidden", detail: `device ${peer.cn} is not registered or not active` };
    }
    if (device.cert_fingerprint && device.cert_fingerprint.toUpperCase() !== peer.fingerprint.toUpperCase()) {
      return { status: 403, error: "forbidden", detail: `this certificate is not the one registered for device ${peer.cn}` };
    }
    return { device, client: `device:${device.device_id}` };
  }

  /** Runs a keyed request once across every replica that shares the store, and replays it to retries. */
  async function once(scopedKey: string, hash: string, run: () => Promise<StoredResponse>): Promise<{ response: StoredResponse; replayed: boolean }> {
    const deadline = Date.now() + pendingWaitMs;
    for (;;) {
      const s = await opts.idempotency.claim(scopedKey, hash);
      if (s.state === "claimed") {
        let response: StoredResponse;
        try {
          response = await run();
        } catch (err) {
          await opts.idempotency.release(scopedKey);
          throw err;
        }
        // Server-side failures are not final: release them so the client's retry runs again.
        if (response.status >= 500) await opts.idempotency.release(scopedKey);
        else await opts.idempotency.complete(scopedKey, hash, response);
        return { response, replayed: false };
      }
      if (s.hash !== hash) return { response: { status: 422, body: reused }, replayed: false };
      if (s.state === "done") return { response: s.response, replayed: true };
      // Another request with this key is still running (here or on another replica): wait for it.
      for (;;) {
        if (Date.now() > deadline) {
          return { response: { status: 409, body: { error: "in_progress", detail: "a request with this Idempotency-Key is still running, retry later" } }, replayed: false };
        }
        await new Promise((r) => setTimeout(r, 25));
        const now = await opts.idempotency.get(scopedKey);
        if (!now) break; // released after a failure: try to claim it ourselves
        if (now.state === "done") {
          return now.hash === hash ? { response: now.response, replayed: true } : { response: { status: 422, body: reused }, replayed: false };
        }
      }
    }
  }

  app.post("/v1/telemetry", async (req, reply) => {
    const who = await identify(req);
    if ("status" in who) return reply.code(who.status).send({ error: who.error, detail: who.detail });
    if (opts.rateLimiter) {
      const limit = await opts.rateLimiter.hit(who.client, who.device?.rate_limit_rps ?? rateLimitRps);
      if (!limit.allowed) {
        return reply.code(429).header("retry-after", String(limit.retryAfterS)).send({ error: "rate_limited", detail: "too many requests, slow down" });
      }
    }

    const raw = req.headers["idempotency-key"];
    const key = Array.isArray(raw) ? raw[0] : raw;
    if (key === undefined) {
      const r = await accept(req.body, undefined, who.device);
      return reply.code(r.status).send(r.body);
    }
    if (!IDEMPOTENCY_KEY.test(key)) {
      return reply.code(400).send({ error: "invalid_idempotency_key", detail: "1-128 printable ASCII characters" });
    }
    const hash = createHash("sha256").update(JSON.stringify(req.body ?? null)).digest("hex");
    // Keys are per device, so two devices can't collide or read each other's answers.
    const scoped = who.device ? `${who.client}:${key}` : key;
    const { response, replayed } = await once(scoped, hash, () => accept(req.body, key, who.device));
    if (replayed) reply.header("idempotent-replayed", "true");
    return reply.code(response.status).send(response.body);
  });

  return app;
}
