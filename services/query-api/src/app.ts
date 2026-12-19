import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { z } from "zod";
import { parseBBox } from "@majid/geo";
import type { LatestPositionStore } from "./store.ts";

export interface QueryApiOptions {
  store: LatestPositionStore;
  /** Most assets one response may hold; the map asks for fewer when zoomed out. */
  maxLimit?: number;
  logger?: FastifyServerOptions["logger"];
  /** Origins allowed to call the API from a browser. The dev map uses Vite's proxy instead. */
  corsOrigins?: string[];
  now?: () => Date;
}

const SOURCE = /^[A-Za-z0-9._:-]{1,64}$/;

export function buildQueryApi(opts: QueryApiOptions): FastifyInstance {
  const app = Fastify({ logger: opts.logger ?? false });
  const maxLimit = opts.maxLimit ?? 5000;
  const now = opts.now ?? (() => new Date());
  const cors = new Set(opts.corsOrigins ?? []);

  const LatestParams = z.object({
    bbox: z.string().max(200).optional(),
    max_age: z.coerce.number().int().min(1).max(3600).default(900),
    source: z
      .string()
      .max(500)
      .optional()
      .transform((s) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : null))
      .refine((xs) => xs === null || (xs.length > 0 && xs.length <= 20 && xs.every((x) => SOURCE.test(x))), {
        message: "source must be up to 20 comma-separated source names",
      }),
    limit: z.coerce.number().int().min(1).max(maxLimit).default(Math.min(2000, maxLimit)),
  });

  if (cors.size > 0) {
    app.addHook("onRequest", async (req, reply) => {
      const origin = req.headers.origin;
      if (origin && cors.has(origin)) {
        reply.header("access-control-allow-origin", origin).header("vary", "origin");
      }
    });
  }

  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    try {
      await opts.store.ping();
      return { status: "ready" };
    } catch {
      return reply.code(503).send({ status: "position store unavailable" });
    }
  });

  app.get("/v1/assets/latest", async (req, reply) => {
    const parsed = LatestParams.safeParse(req.query);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`).join("; ");
      return reply.code(400).send({ error: "invalid_query", detail });
    }
    const p = parsed.data;
    let bbox = null;
    if (p.bbox !== undefined) {
      const b = parseBBox(p.bbox);
      if (!b.ok) return reply.code(400).send({ error: "invalid_query", detail: `bbox: ${b.error}` });
      bbox = b.bbox;
    }
    let assets;
    try {
      // Ask for one more than the limit to tell the client the result was cut.
      assets = await opts.store.latest({ bbox, maxAgeSeconds: p.max_age, sources: p.source, limit: p.limit + 1 });
    } catch (err) {
      req.log.error({ err }, "latest positions query failed");
      return reply.code(503).send({ error: "unavailable", detail: "position store unavailable, retry later" });
    }
    const truncated = assets.length > p.limit;
    if (truncated) assets = assets.slice(0, p.limit);
    return reply.header("cache-control", "no-store").send({
      server_time: now().toISOString(),
      count: assets.length,
      truncated,
      assets,
    });
  });

  return app;
}
