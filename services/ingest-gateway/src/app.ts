import { createHash, randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { z } from "zod";
import {
  assetKey,
  encodeTelemetryMessage,
  formatIssues,
  TELEMETRY_SCHEMA_VERSION,
  TelemetryEventSchema,
  Topics,
  type TelemetryEvent,
} from "@majid/contracts";
import type { Producer } from "@majid/kafka";
import type { IdempotencyStore, StoredResponse } from "./idempotency.ts";

/** What devices send: the event envelope, where the gateway fills in version and id. */
const InputEventSchema = TelemetryEventSchema.extend({
  schema_version: z.literal(TELEMETRY_SCHEMA_VERSION).optional(),
  event_id: z.string().min(1).max(200).optional(),
});

export interface GatewayOptions {
  producer: Pick<Producer, "send">;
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
  const BodySchema = z.union([
    z.object({ events: z.array(InputEventSchema).min(1).max(maxBatch) }).strict(),
    InputEventSchema,
  ]);

  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    const ready = opts.isReady?.() ?? true;
    return reply.code(ready ? 200 : 503).send({ status: ready ? "ready" : "kafka unavailable" });
  });

  async function accept(body: unknown, key: string | undefined): Promise<StoredResponse> {
    const parsed = BodySchema.safeParse(body);
    if (!parsed.success) {
      return { status: 400, body: { error: "invalid_telemetry", detail: formatIssues(parsed.error) } };
    }
    const inputs = "events" in parsed.data ? parsed.data.events : [parsed.data];
    const events: TelemetryEvent[] = inputs.map((e, i) => ({
      ...e,
      schema_version: TELEMETRY_SCHEMA_VERSION,
      // A retried request with the same key gets the same ids, so downstream dedup works too.
      event_id: e.event_id ?? (key ? `${key}#${i}` : randomUUID()),
    }));
    try {
      await opts.producer.send({
        topic: Topics.TelemetryRaw,
        acks: -1,
        messages: events.map((e) => ({ key: assetKey(e), value: encodeTelemetryMessage(e) })),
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
