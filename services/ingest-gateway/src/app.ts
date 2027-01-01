import { createHash, randomUUID } from "node:crypto";
import { SpanKind, SpanStatusCode, context, getTracer, instrumentFastify, lazyCounter, trace, traceHeaders, fastifyLogging } from "@majid/telemetry";
import { parseSyncRequest, SyncRejected, type PgEdgeSync } from "@majid/edge-sync";
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from "fastify";
import {
  assetKey,
  encodeTelemetryMessage,
  parseTelemetryEvent,
  TELEMETRY_SCHEMA_VERSION,
  Topics,
  type TelemetryEncoder,
  type TelemetryEvent,
} from "@majid/contracts";
import type { TLSSocket } from "node:tls";
import { normalizeFingerprint, type Device, type DeviceRegistry } from "@majid/devices";
import type { IdempotencyStore, StoredResponse } from "./idempotency.ts";
import type { RateLimiter } from "./rate-limit.ts";
import { importVerifyKey, verifyPositionEvent } from "bayt-al-hikma/signing";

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
  /**
   * Publishes a request's fixes; settles once they are acknowledged. main passes a
   * CoalescingSender over the idempotent producer, so requests that arrive while a
   * send is in flight go together in the next one instead of queueing behind each
   * other (bayt-al-hikma/produce).
   */
  producer: { send(record: { topic: string; acks?: number; messages: { key: string; value: Buffer | string; headers?: Record<string, string> }[] }): Promise<unknown> };
  /** Kafka value encoding; v1 JSON unless main passes the registered Protobuf encoder. */
  encode?: TelemetryEncoder;
  idempotency: IdempotencyStore;
  isReady?: () => boolean;
  /** This gateway's region (plan 16), echoed in /readyz and accepted responses so clients see where they landed. */
  region?: string;
  maxBatch?: number;
  /** Logger options, or a logger from `serviceLogger` (its lines also go to the Collector). */
  logger?: FastifyServerOptions["logger"] | FastifyBaseLogger;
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
  /** Edge asset-state sync (plan 12); without it `/v1/edge/sync` answers 503. */
  edgeSync?: Pick<PgEdgeSync, "sync">;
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

const tracer = getTracer("@majid/ingest-gateway");
const eventsCounter = lazyCounter("@majid/ingest-gateway", "majid.gateway.events", {
  description: "Telemetry events by outcome (accepted, rejected, unavailable)",
});

/** /healthz (the process is up) and /readyz (it can publish: 503 while Kafka is gone). */
function addHealthRoutes(app: FastifyInstance, opts: Pick<GatewayOptions, "isReady" | "region">) {
  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    const ready = opts.isReady?.() ?? true;
    return reply.code(ready ? 200 : 503).send({ status: ready ? "ready" : "kafka unavailable", ...(opts.region ? { region: opts.region } : {}) });
  });
}

/**
 * The same /healthz and /readyz on a plain HTTP port of their own, for checkers
 * that can't present a device certificate to the mTLS listener: Route 53's health
 * checks, which take a region out of DNS while its gateway can't publish
 * (deploy/terraform/regions, public_dns). It serves nothing else.
 */
export function buildHealthServer(opts: Pick<GatewayOptions, "isReady" | "region">): FastifyInstance {
  const app = Fastify({ logger: false });
  addHealthRoutes(app, opts);
  return app;
}

export function buildGateway(opts: GatewayOptions): FastifyInstance {
  const app = Fastify({ ...(opts.https ?? {}), ...fastifyLogging(opts.logger), bodyLimit: 2 * 1024 * 1024 });
  const maxBatch = opts.maxBatch ?? 1000;
  const encode = opts.encode ?? encodeTelemetryMessage;
  instrumentFastify(app, "@majid/ingest-gateway");

  addHealthRoutes(app, opts);

  // Imported once per public key; a registry change brings a new key string.
  type VerifyKey = Awaited<ReturnType<typeof importVerifyKey>>;
  const verifyKeys = new Map<string, Promise<VerifyKey>>();
  const verifyKeyFor = (publicKey: string): Promise<VerifyKey> => {
    const cached = verifyKeys.get(publicKey);
    if (cached) return cached;
    if (verifyKeys.size > 10_000) verifyKeys.clear();
    const k = importVerifyKey(publicKey);
    k.catch(() => verifyKeys.delete(publicKey));
    verifyKeys.set(publicKey, k);
    return k;
  };

  /** Indexes of the events whose signature doesn't verify with the device's key. */
  async function badSignatures(events: TelemetryEvent[], publicKey: string): Promise<number[] | string> {
    let k: VerifyKey;
    try {
      k = await verifyKeyFor(publicKey);
    } catch {
      return "the device's registered public key is not a valid Ed25519 key";
    }
    const ok = await Promise.all(events.map((e) => verifyPositionEvent(e, k)));
    return ok.flatMap((v, i) => (v ? [] : [i]));
  }

  async function accept(body: unknown, key: string | undefined, device: Device | null): Promise<StoredResponse> {
    // A retried request with the same key gets the same ids, so downstream dedup works too.
    const parsed = parseInput(body, maxBatch, (i) => (key ? `${key}#${i}` : randomUUID()), device ?? undefined);
    if (!parsed.ok) {
      eventsCounter.add(1, { outcome: "rejected" });
      const status = parsed.status ?? 400;
      return { status, body: { error: status === 403 ? "forbidden" : "invalid_telemetry", detail: parsed.error } };
    }
    const events = parsed.events;
    if (device?.public_key) {
      // Signed devices: every fix must verify, or none of the request is published.
      const bad = await badSignatures(events, device.public_key);
      if (typeof bad === "string") return { status: 500, body: { error: "device_key_invalid", detail: bad } };
      if (bad.length > 0) {
        eventsCounter.add(events.length, { outcome: "rejected" });
        const where = events.length === 1 ? "signature" : bad.slice(0, 20).map((i) => `events.${i}.signature`).join(", ");
        return { status: 422, body: { error: "invalid_signature", detail: `${where}: does not verify with the device's key` } };
      }
    }
    // The produce span's context rides in every message's headers, so the writer's
    // spans join this request's trace.
    // Cut off from Kafka: refuse at once, so a device fails over to another region
    // instead of waiting out the producer's retries (plan 16).
    if (opts.isReady && !opts.isReady()) {
      eventsCounter.add(events.length, { outcome: "unavailable" });
      return { status: 503, body: { error: "unavailable", detail: "telemetry backbone unavailable, retry later" } };
    }
    const produce = tracer.startSpan(`${Topics.TelemetryRaw} publish`, {
      kind: SpanKind.PRODUCER,
      attributes: { "messaging.system": "kafka", "messaging.destination.name": Topics.TelemetryRaw, "messaging.batch.message_count": events.length },
    });
    const headers = traceHeaders(trace.setSpan(context.active(), produce));
    try {
      await opts.producer.send({
        topic: Topics.TelemetryRaw,
        acks: -1,
        messages: events.map((e) => ({ key: assetKey(e), value: encode(e), headers })),
      });
    } catch (err) {
      app.log.error({ err }, "kafka produce failed");
      produce.recordException(err as Error);
      produce.setStatus({ code: SpanStatusCode.ERROR });
      eventsCounter.add(events.length, { outcome: "unavailable" });
      return { status: 503, body: { error: "unavailable", detail: "telemetry backbone unavailable, retry later" } };
    } finally {
      produce.end();
    }
    eventsCounter.add(events.length, { outcome: "accepted" });
    const region = opts.region ? { region: opts.region } : {};
    return { status: 202, body: { accepted: events.length, event_ids: events.map((e) => e.event_id), ...region } };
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
    if (device.cert_fingerprint && normalizeFingerprint(device.cert_fingerprint) !== normalizeFingerprint(peer.fingerprint)) {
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

  /**
   * Edge asset-state sync. The asset is the one the device is registered for, so a
   * device can only change its own asset's state. Without a registry (dev only) the
   * body names the asset. Safe to retry: changes the server has are ignored.
   */
  app.post("/v1/edge/sync", async (req, reply) => {
    if (!opts.edgeSync) return reply.code(503).send({ error: "unavailable", detail: "edge sync is not configured" });
    const who = await identify(req);
    if ("status" in who) return reply.code(who.status).send({ error: who.error, detail: who.detail });
    if (opts.rateLimiter) {
      const limit = await opts.rateLimiter.hit(who.client, who.device?.rate_limit_rps ?? rateLimitRps);
      if (!limit.allowed) {
        return reply.code(429).header("retry-after", String(limit.retryAfterS)).send({ error: "rate_limited", detail: "too many requests, slow down" });
      }
    }
    const parsed = parseSyncRequest(req.body);
    if (typeof parsed === "string") return reply.code(400).send({ error: "invalid_sync", detail: parsed });
    let assetKey: string;
    if (who.device) {
      assetKey = `${who.device.source}:${who.device.external_id}`;
    } else {
      const asset = (req.body as { asset_key?: unknown }).asset_key;
      if (typeof asset !== "string" || !/^[a-z0-9-]{1,32}:[\x21-\x7e]{1,128}$/.test(asset)) {
        return reply.code(400).send({ error: "invalid_sync", detail: "asset_key (source:external_id) is required without device certificates" });
      }
      assetKey = asset;
    }
    try {
      return reply.send(await opts.edgeSync.sync(assetKey, who.device?.device_id ?? null, parsed));
    } catch (e) {
      if (e instanceof SyncRejected) return reply.code(422).send({ error: "invalid_changes", detail: e.message });
      throw e;
    }
  });

  return app;
}
