import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { FastifyRequest } from "fastify";
import type { ChangeActor, GeofenceStore } from "@majid/geofences";
import { normalizePolygon } from "bayt-al-hikma/geo";
import { parsePolygon } from "./areas.ts";

const MAX_ALERTS = 500;

const Rules = z.object({ enter: z.boolean().optional(), exit: z.boolean().optional() }).strict();
const NewGeofence = z
  .object({
    name: z.string().trim().min(1).max(100),
    description: z.string().max(1000).nullable().optional(),
    polygon: z.unknown(),
    rules: Rules.optional(),
    active: z.boolean().optional(),
  })
  .strict();
const GeofencePatch = NewGeofence.partial().strict();
const AlertsQuery = z.object({
  since: z.iso.datetime({ offset: true }).transform((s) => new Date(s)).optional(),
  geofence: z.string().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_ALERTS).default(100),
});

const ACTOR = /^[A-Za-z0-9._@-]{1,64}$/;

/**
 * Who a change is from, for the audit log. A signed-in caller (a valid access
 * token, see auth.ts) is recorded by username, verified, with their subject and
 * display name. Without sign-in (QUERY_API_AUTH off or optional) the name is
 * whatever the caller sends in `x-majid-actor` (or "anonymous"), recorded as
 * unverified with the caller's address.
 */
export function changeActor(req: FastifyRequest): ChangeActor {
  if (req.identity) {
    const { username, sub, name } = req.identity;
    return { actor: `user:${username}`, details: { actor_verified: true, sub, actor_name: name, ip: req.ip } };
  }
  const raw = req.headers["x-majid-actor"];
  const name = typeof raw === "string" && ACTOR.test(raw.trim()) ? raw.trim() : "anonymous";
  return { actor: `api:${name}`, details: { actor_verified: false, ip: req.ip } };
}

/**
 * Geofence CRUD and recent alerts (plan 09). Polygons are GeoJSON, stored in
 * PostGIS with their H3 covering, which the alert engine picks up within seconds.
 */
export function registerGeofenceRoutes(app: FastifyInstance, store: GeofenceStore | undefined): void {
  const unavailable = { error: "unavailable", detail: "geofence store is not configured" };
  const issues = (e: z.ZodError) => e.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");

  function polygonOf(input: unknown) {
    const p = parsePolygon(input);
    if (!p.ok) return { error: `polygon: ${p.error}` };
    // Stored in -180..180. A fence across the antimeridian keeps its edges the short
    // way round (179° to -179°), as H3 and bayt-al-hikma's geofence check read it.
    return { polygon: normalizePolygon({ type: "Polygon", coordinates: p.area.rings }) };
  }

  app.get("/v1/geofences", async (_req, reply) => {
    if (!store) return reply.code(503).send(unavailable);
    return { geofences: await store.list() };
  });

  app.post("/v1/geofences", async (req, reply) => {
    if (!store) return reply.code(503).send(unavailable);
    const b = NewGeofence.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "invalid_geofence", detail: issues(b.error) });
    const p = polygonOf(b.data.polygon);
    if ("error" in p) return reply.code(400).send({ error: "invalid_geofence", detail: p.error });
    const g = await store.create({ ...b.data, polygon: p.polygon }, changeActor(req));
    return reply.code(201).header("location", `/v1/geofences/${g.id}`).send(g);
  });

  app.get<{ Params: { id: string } }>("/v1/geofences/:id", async (req, reply) => {
    if (!store) return reply.code(503).send(unavailable);
    const g = await store.get(req.params.id);
    return g ? g : reply.code(404).send({ error: "not_found" });
  });

  app.patch<{ Params: { id: string } }>("/v1/geofences/:id", async (req, reply) => {
    if (!store) return reply.code(503).send(unavailable);
    const b = GeofencePatch.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "invalid_geofence", detail: issues(b.error) });
    let polygon;
    if (b.data.polygon !== undefined) {
      const p = polygonOf(b.data.polygon);
      if ("error" in p) return reply.code(400).send({ error: "invalid_geofence", detail: p.error });
      polygon = p.polygon;
    }
    const g = await store.update(req.params.id, { ...b.data, polygon }, changeActor(req));
    return g ? g : reply.code(404).send({ error: "not_found" });
  });

  app.delete<{ Params: { id: string } }>("/v1/geofences/:id", async (req, reply) => {
    if (!store) return reply.code(503).send(unavailable);
    return (await store.delete(req.params.id, changeActor(req))) ? reply.code(204).send() : reply.code(404).send({ error: "not_found" });
  });

  app.get("/v1/alerts", async (req, reply) => {
    if (!store) return reply.code(503).send(unavailable);
    const q = AlertsQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: "invalid_query", detail: issues(q.error) });
    const alerts = await store.recentAlerts({ since: q.data.since, geofenceId: q.data.geofence, limit: q.data.limit });
    return reply.header("cache-control", "no-store").send({ alerts });
  });

  app.post<{ Params: { id: string } }>("/v1/alerts/:id/ack", async (req, reply) => {
    if (!store) return reply.code(503).send(unavailable);
    const a = await store.acknowledge(req.params.id, changeActor(req));
    return a ? a : reply.code(404).send({ error: "not_found" });
  });
}
