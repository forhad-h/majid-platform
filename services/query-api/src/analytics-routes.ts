import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { DailyRow, HourlyRow, QueryResult } from "@majid/analytics";

/** What the analytics endpoints need (ClickHouse rollups in production). */
export interface AnalyticsStore {
  daily(days: number, source?: string): Promise<QueryResult<DailyRow>>;
  hourly(days: number, source: string): Promise<QueryResult<HourlyRow>>;
}

const SOURCE = /^[A-Za-z0-9._:-]{1,64}$/;
const Daily = z.object({
  days: z.coerce.number().int().min(1).max(400).default(30),
  source: z.string().regex(SOURCE).optional(),
});
const Hourly = z.object({
  days: z.coerce.number().int().min(1).max(90).default(7),
  source: z.string().regex(SOURCE),
});

/**
 * Dashboard queries over weeks and months (plan 08), answered by ClickHouse's
 * daily and hourly rollups. `query_ms` is the server's own time.
 */
export function registerAnalyticsRoutes(app: FastifyInstance, store: AnalyticsStore | undefined): void {
  const unavailable = { error: "unavailable", detail: "analytics store is not configured" };
  const invalid = (e: z.ZodError) => ({ error: "invalid_query", detail: e.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`).join("; ") });

  app.get("/v1/analytics/daily", async (req, reply) => {
    if (!store) return reply.code(503).send(unavailable);
    const q = Daily.safeParse(req.query);
    if (!q.success) return reply.code(400).send(invalid(q.error));
    try {
      const r = await store.daily(q.data.days, q.data.source);
      return { days: q.data.days, query_ms: Math.round(r.elapsedMs), rows: r.rows };
    } catch (err) {
      req.log.error({ err }, "analytics query failed");
      return reply.code(503).send({ error: "unavailable", detail: "analytics store unavailable, retry later" });
    }
  });

  app.get("/v1/analytics/hourly", async (req, reply) => {
    if (!store) return reply.code(503).send(unavailable);
    const q = Hourly.safeParse(req.query);
    if (!q.success) return reply.code(400).send(invalid(q.error));
    try {
      const r = await store.hourly(q.data.days, q.data.source);
      return { days: q.data.days, source: q.data.source, query_ms: Math.round(r.elapsedMs), rows: r.rows };
    } catch (err) {
      req.log.error({ err }, "analytics query failed");
      return reply.code(503).send({ error: "unavailable", detail: "analytics store unavailable, retry later" });
    }
  });
}
