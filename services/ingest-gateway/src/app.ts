import { createHash, randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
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
import type { IdempotencyStore, StoredResponse } from "./idempotency.ts";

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
): { ok: true; events: TelemetryEvent[] } | { ok: false; error: string } {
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
  inputs.forEach((input, i) => {
    if (isObject(input) && input.schema_version !== undefined && input.schema_version !== TELEMETRY_SCHEMA_VERSION) {
      problems.push(`${batch ? `events.${i}.` : ""}schema_version: must be ${TELEMETRY_SCHEMA_VERSION}`);
      return;
    }
    const filled = isObject(input)
      ? { ...input, schema_version: TELEMETRY_SCHEMA_VERSION, event_id: input.event_id ?? eventId(i) }
      : input;
    const r = parseTelemetryEvent(filled);
    if (r.ok) events.push(r.event);
    else problems.push(batch ? r.error.split("; ").map((p) => `events.${i}.${p}`).join("; ") : r.error);
  });
  return problems.length > 0 ? { ok: false, error: problems.join("; ") } : { ok: true, events };
}

export interface GatewayOptions {
  producer: Pick<Producer, "send">;
  /** Kafka value encoding; v1 JSON unless main passes the registered Protobuf encoder. */
  encode?: TelemetryEncoder;
  idempotency: IdempotencyStore;
  isReady?: () => boolean;
  maxBatch?: number;
  logger?: FastifyServerOptions["logger"];
}

// Kept short enough that `${key}#${index}` stays within the 200-character event_id limit.
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;

export function buildGateway(opts: GatewayOptions): FastifyInstance {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 2 * 1024 * 1024 });
  const maxBatch = opts.maxBatch ?? 1000;
  const encode = opts.encode ?? encodeTelemetryMessage;

  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    const ready = opts.isReady?.() ?? true;
    return reply.code(ready ? 200 : 503).send({ status: ready ? "ready" : "kafka unavailable" });
  });

  async function accept(body: unknown, key: string | undefined): Promise<StoredResponse> {
    // A retried request with the same key gets the same ids, so downstream dedup works too.
    const parsed = parseInput(body, maxBatch, (i) => (key ? `${key}#${i}` : randomUUID()));
    if (!parsed.ok) return { status: 400, body: { error: "invalid_telemetry", detail: parsed.error } };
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

  app.post("/v1/telemetry", async (req, reply) => {
    const raw = req.headers["idempotency-key"];
    const key = Array.isArray(raw) ? raw[0] : raw;
    if (key === undefined) {
      const r = await accept(req.body, undefined);
      return reply.code(r.status).send(r.body);
    }
    if (!IDEMPOTENCY_KEY.test(key)) {
      return reply.code(400).send({ error: "invalid_idempotency_key", detail: "1-128 printable ASCII characters" });
    }
    const hash = createHash("sha256").update(JSON.stringify(req.body ?? null)).digest("hex");
    const prior = opts.idempotency.lookup(key);
    if (prior) {
      if (prior.hash !== hash) {
        return reply.code(422).send({
          error: "idempotency_key_reused",
          detail: "this Idempotency-Key was already used with a different request body",
        });
      }
      const r = await prior.result;
      return reply.header("idempotent-replayed", "true").code(r.status).send(r.body);
    }
    const result = accept(req.body, key);
    opts.idempotency.remember(key, hash, result);
    const r = await result;
    return reply.code(r.status).send(r.body);
  });

  return app;
}
