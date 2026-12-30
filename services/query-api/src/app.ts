import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from "fastify";
import { instrumentFastify, fastifyLogging } from "@majid/telemetry";
import { parseSyncRequest, SyncRejected, type PgEdgeSync } from "@majid/edge-sync";
import { z } from "zod";
import { cellToChildren } from "bayt-al-hikma/h3";
import { safeParseBBox } from "bayt-al-hikma/geo";
import { DEFAULT_H3_RESOLUTION } from "@majid/contracts";
import { cellsAsBigInt, h3Area, h3Contains, MAX_K, parsePolygon, polygonContains } from "./areas.ts";
import type { AreaHit, AreaQuery, HistoryArea, HistoryStore } from "./history.ts";
import type { LatestPositionStore } from "./store.ts";
import type { GeofenceStore } from "@majid/geofences";
import { changeActor, registerGeofenceRoutes } from "./geofence-routes.ts";
import { registerAnalyticsRoutes, type AnalyticsStore } from "./analytics-routes.ts";
import { registerAuth, type ApiAuth } from "./auth.ts";

export interface QueryApiOptions {
  store: LatestPositionStore;
  /** ClickHouse rollups (plan 08); without it the analytics endpoints answer 503. */
  analytics?: AnalyticsStore;
  /** Geofences and alerts (plan 09); without it those endpoints answer 503. */
  geofences?: GeofenceStore;
  /** Edge asset state (plan 12); without it the `/v1/assets/:key/state` endpoints answer 503. */
  assetState?: Pick<PgEdgeSync, "state" | "sync" | "edit">;
  /** TimescaleDB history; without it the history endpoints answer 503. */
  history?: HistoryStore;
  /** Resolution of `telemetry.h3_cell` (H3_RESOLUTION), for H3 history queries. */
  storedH3Resolution?: number;
  /** Most assets one response may hold; the map asks for fewer when zoomed out. */
  maxLimit?: number;
  /** Logger options, or a logger from `serviceLogger` (its lines also go to the Collector). */
  logger?: FastifyServerOptions["logger"] | FastifyBaseLogger;
  /** Origins allowed to call the API from a browser. The dev map uses Vite's proxy instead. */
  corsOrigins?: string[];
  /** Sign-in (auth.ts); default off. */
  auth?: ApiAuth;
  now?: () => Date;
}

const SOURCE = /^[A-Za-z0-9._:-]{1,64}$/;
/** Longest time window an area history query may cover. */
export const MAX_HISTORY_WINDOW_MS = 7 * 86_400_000;
/** Longest time window of one asset's track. */
export const MAX_TRACK_WINDOW_MS = 31 * 86_400_000;
/** Most stored-resolution cells an H3 history query may expand to. */
export const MAX_HISTORY_CELLS = 50_000;
const HOUR_MS = 3_600_000;

const isoTime = z.iso.datetime({ offset: true }).transform((s) => new Date(s));

export function buildQueryApi(opts: QueryApiOptions): FastifyInstance {
  const app = Fastify({ ...fastifyLogging(opts.logger) });
  instrumentFastify(app, "@majid/query-api");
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

  // Shared by the area queries: current positions, or history when from/to is given.
  const AreaParams = {
    max_age: LatestParams.shape.max_age,
    source: LatestParams.shape.source,
    limit: LatestParams.shape.limit,
    from: isoTime.optional(),
    to: isoTime.optional(),
  };
  const NearParams = z.object({
    lon: z.coerce.number().min(-180).max(180),
    lat: z.coerce.number().min(-90).max(90),
    radius_m: z.coerce.number().positive().max(20_000_000).default(5000),
    ...AreaParams,
  });
  const H3Params = z.object({
    cell: z.string().min(1).max(24),
    k: z.coerce.number().int().min(0).max(MAX_K).default(1),
    ...AreaParams,
  });
  const WithinBody = z.object({
    polygon: z.unknown(),
    ...AreaParams,
    // In a JSON body, numbers arrive as numbers and sources may be a list.
    source: z
      .union([z.array(z.string()), z.string()])
      .optional()
      .transform((v) => (Array.isArray(v) ? v.join(",") : v))
      .pipe(LatestParams.shape.source),
  });
  const TrackParams = z.object({
    from: isoTime.optional(),
    to: isoTime.optional(),
    limit: z.coerce.number().int().min(1).max(10_000).default(1000),
    order: z.enum(["asc", "desc"]).default("asc"),
  });
  const storedRes = opts.storedH3Resolution ?? DEFAULT_H3_RESOLUTION;

  const invalid = (reply: FastifyReply, detail: string) => reply.code(400).send({ error: "invalid_query", detail });
  function parse<T>(schema: z.ZodType<T>, input: unknown, reply: FastifyReply): T | null {
    const r = schema.safeParse(input);
    if (r.success) return r.data;
    void invalid(reply, r.error.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`).join("; "));
    return null;
  }

  /** The history window, or a string saying why it is not acceptable. */
  function timeWindow(p: { from?: Date; to?: Date }, maxMs: number, defaultMs: number): { from: Date; to: Date } | string {
    const to = p.to ?? now();
    const from = p.from ?? new Date(to.getTime() - defaultMs);
    if (from >= to) return "from must be before to";
    if (to.getTime() - from.getTime() > maxMs) return `the time window may be at most ${maxMs / 86_400_000} days`;
    return { from, to };
  }

  async function historyAnswer(req: FastifyRequest, reply: FastifyReply, q: Omit<AreaQuery, "from" | "to">, p: { from?: Date; to?: Date }) {
    if (!opts.history) return reply.code(503).send({ error: "unavailable", detail: "history store is not configured" });
    const w = timeWindow(p, MAX_HISTORY_WINDOW_MS, HOUR_MS);
    if (typeof w === "string") return invalid(reply, w);
    let hits: AreaHit[];
    try {
      hits = await opts.history.inArea({ ...q, ...w, limit: q.limit + 1 });
    } catch (err) {
      req.log.error({ err }, "history area query failed");
      return reply.code(503).send({ error: "unavailable", detail: "history store unavailable, retry later" });
    }
    const truncated = hits.length > q.limit;
    if (truncated) hits = hits.slice(0, q.limit);
    return reply.header("cache-control", "no-store").send({
      server_time: now().toISOString(),
      mode: "history",
      from: w.from.toISOString(),
      to: w.to.toISOString(),
      count: hits.length,
      truncated,
      assets: hits,
    });
  }

  async function currentAnswer<T>(req: FastifyRequest, reply: FastifyReply, limit: number, run: (limit: number) => Promise<T[]>) {
    let assets: T[];
    try {
      assets = await run(limit + 1);
    } catch (err) {
      req.log.error({ err }, "current positions query failed");
      return reply.code(503).send({ error: "unavailable", detail: "position store unavailable, retry later" });
    }
    const truncated = assets.length > limit;
    if (truncated) assets = assets.slice(0, limit);
    return reply.header("cache-control", "no-store").send({
      server_time: now().toISOString(),
      mode: "current",
      count: assets.length,
      truncated,
      assets,
    });
  }

  // Handler time, so a benchmark can tell server time from network and client time.
  app.addHook("onRequest", async (req) => {
    (req as FastifyRequest & { startedAt?: bigint }).startedAt = process.hrtime.bigint();
  });
  app.addHook("onSend", async (req, reply) => {
    const started = (req as FastifyRequest & { startedAt?: bigint }).startedAt;
    if (started !== undefined) reply.header("server-timing", `app;dur=${(Number(process.hrtime.bigint() - started) / 1e6).toFixed(2)}`);
  });

  if (cors.size > 0) {
    app.addHook("onRequest", async (req, reply) => {
      const origin = req.headers.origin;
      if (!origin || !cors.has(origin)) return;
      reply.header("access-control-allow-origin", origin).header("vary", "origin");
      // A browser asks first before a change or a request with a token: answer here,
      // before routing and sign-in, which would refuse an OPTIONS.
      if (req.method === "OPTIONS" && req.headers["access-control-request-method"]) {
        return reply
          .code(204)
          .header("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE")
          .header("access-control-allow-headers", "authorization, content-type, x-console-id")
          .header("access-control-max-age", "600")
          .send();
      }
    });
  }

  registerAuth(app, opts.auth ?? { mode: "off" });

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
      const b = safeParseBBox(p.bbox);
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

  app.get("/v1/assets/near", async (req, reply) => {
    const p = parse(NearParams, req.query, reply);
    if (!p) return reply;
    if (p.from || p.to) {
      const area: HistoryArea = { kind: "circle", lon: p.lon, lat: p.lat, radiusM: p.radius_m };
      return historyAnswer(req, reply, { area, sources: p.source, limit: p.limit }, p);
    }
    return currentAnswer(req, reply, p.limit, async (limit) => {
      const hits = await opts.store.near({
        lon: p.lon,
        lat: p.lat,
        radiusM: p.radius_m,
        maxAgeSeconds: p.max_age,
        sources: p.source,
        limit,
      });
      return hits.map((h) => ({ ...h.position, distance_m: Math.round(h.distanceM * 10) / 10 }));
    });
  });

  app.post("/v1/assets/within", async (req, reply) => {
    const p = parse(WithinBody, req.body ?? {}, reply);
    if (!p) return reply;
    const poly = parsePolygon(p.polygon);
    if (!poly.ok) return invalid(reply, `polygon: ${poly.error}`);
    const area = poly.area;
    if (p.from || p.to) {
      return historyAnswer(req, reply, { area: { kind: "polygon", polygon: area }, sources: p.source, limit: p.limit }, p);
    }
    return currentAnswer(req, reply, p.limit, (limit) =>
      opts.store.latest({
        bbox: area.bbox,
        maxAgeSeconds: p.max_age,
        sources: p.source,
        limit,
        filter: (f) => polygonContains(area, f.lon, f.lat),
      }),
    );
  });

  app.get("/v1/assets/h3", async (req, reply) => {
    const p = parse(H3Params, req.query, reply);
    if (!p) return reply;
    const r = h3Area(p.cell, p.k);
    if (!r.ok) return invalid(reply, r.error);
    const area = r.area;
    if (p.from || p.to) {
      // telemetry.h3_cell holds one resolution; coarser cells expand to their children.
      if (area.resolution > storedRes) {
        return invalid(reply, `history is indexed at H3 resolution ${storedRes}; use a cell of that resolution or coarser`);
      }
      const expansion = 7 ** (storedRes - area.resolution);
      if (area.cells.size * expansion > MAX_HISTORY_CELLS) {
        return invalid(reply, `that area covers more than ${MAX_HISTORY_CELLS} cells at resolution ${storedRes}; use a smaller k or a finer cell`);
      }
      const stored = area.resolution === storedRes ? [...area.cells] : [...area.cells].flatMap((c) => cellToChildren(c, storedRes));
      return historyAnswer(req, reply, { area: { kind: "cells", cells: cellsAsBigInt(stored) }, sources: p.source, limit: p.limit }, p);
    }
    return currentAnswer(req, reply, p.limit, (limit) =>
      opts.store.latest({
        bbox: area.bbox,
        maxAgeSeconds: p.max_age,
        sources: p.source,
        limit,
        filter: (f) => h3Contains(area, f.lon, f.lat),
      }),
    );
  });

  app.get<{ Params: { asset: string } }>("/v1/assets/:asset/history", async (req, reply) => {
    const p = parse(TrackParams, req.query, reply);
    if (!p) return reply;
    if (!opts.history) return reply.code(503).send({ error: "unavailable", detail: "history store is not configured" });
    const w = timeWindow(p, MAX_TRACK_WINDOW_MS, HOUR_MS);
    if (typeof w === "string") return invalid(reply, w);
    const asset = req.params.asset;
    if (asset.length > 200) return invalid(reply, "asset must be source:external_id or an asset id");
    let r;
    try {
      r = await opts.history.track({ asset, ...w, limit: p.limit + 1, order: p.order });
    } catch (err) {
      req.log.error({ err }, "track query failed");
      return reply.code(503).send({ error: "unavailable", detail: "history store unavailable, retry later" });
    }
    if (!r) return reply.code(404).send({ error: "not_found", detail: "no such asset" });
    const truncated = r.fixes.length > p.limit;
    const fixes = truncated ? r.fixes.slice(0, p.limit) : r.fixes;
    return reply.header("cache-control", "no-store").send({
      server_time: now().toISOString(),
      asset: r.asset,
      from: w.from.toISOString(),
      to: w.to.toISOString(),
      order: p.order,
      count: fixes.length,
      truncated,
      fixes,
    });
  });

  registerGeofenceRoutes(app, opts.geofences);
  registerAnalyticsRoutes(app, opts.analytics);

  // The asset's merged edge state: what its edges last synced, with any conflicting writes.
  app.get<{ Params: { key: string } }>("/v1/assets/:key/state", async (req, reply) => {
    if (!opts.assetState) return reply.code(503).send({ error: "unavailable", detail: "asset state is not configured" });
    const state = await opts.assetState.state(req.params.key);
    if (!state) return reply.code(404).send({ error: "not_found", detail: `no synced state for ${req.params.key}` });
    return state;
  });

  // The dispatch console is an edge too: it can edit an asset's state offline and sync
  // the same way a vehicle does (the vehicle's own agent syncs through the gateway).
  const ASSET_KEY = /^[a-z0-9-]{1,32}:[\x21-\x7e]{1,128}$/;
  const CONSOLE_ID = /^[A-Za-z0-9._-]{1,64}$/;
  app.post<{ Params: { key: string } }>("/v1/assets/:key/state/sync", async (req, reply) => {
    if (!opts.assetState) return reply.code(503).send({ error: "unavailable", detail: "asset state is not configured" });
    if (!ASSET_KEY.test(req.params.key)) return reply.code(400).send({ error: "invalid_asset", detail: "asset key is source:external_id" });
    const parsed = parseSyncRequest(req.body);
    if (typeof parsed === "string") return reply.code(400).send({ error: "invalid_sync", detail: parsed });
    const rawConsole = req.headers["x-console-id"];
    const consoleId = typeof rawConsole === "string" && CONSOLE_ID.test(rawConsole) ? rawConsole : "default";
    try {
      return await opts.assetState.sync(req.params.key, `console:${consoleId}`, parsed, changeActor(req));
    } catch (e) {
      if (e instanceof SyncRejected) return reply.code(422).send({ error: "invalid_changes", detail: e.message });
      throw e;
    }
  });

  // An online console's edit as plain fields (the map's dispatch panel): the server
  // makes it a change by the console's own Automerge actor and merges it like a sync.
  const StateEditBody = z
    .object({
      status: z.string().trim().min(1).max(40).optional(),
      driver: z.string().trim().min(1).max(80).nullable().optional(),
      odometer_km: z.number().min(0).max(10_000_000).optional(),
      add_note: z.string().trim().min(1).max(500).optional(),
      add_cargo: z.string().trim().min(1).max(100).optional(),
      remove_cargo: z.string().trim().min(1).max(100).optional(),
    })
    .strict()
    .refine((e) => Object.keys(e).length > 0, { message: "give at least one field to change" });
  app.patch<{ Params: { key: string } }>("/v1/assets/:key/state", async (req, reply) => {
    if (!opts.assetState) return reply.code(503).send({ error: "unavailable", detail: "asset state is not configured" });
    if (!ASSET_KEY.test(req.params.key)) return reply.code(400).send({ error: "invalid_asset", detail: "asset key is source:external_id" });
    const parsed = StateEditBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_edit", detail: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") });
    }
    const rawConsole = req.headers["x-console-id"];
    const consoleId = typeof rawConsole === "string" && CONSOLE_ID.test(rawConsole) ? rawConsole : "map";
    try {
      return await opts.assetState.edit(req.params.key, consoleId, parsed.data, changeActor(req));
    } catch (e) {
      if (e instanceof SyncRejected) return reply.code(422).send({ error: "invalid_edit", detail: e.message });
      throw e;
    }
  });

  return app;
}
