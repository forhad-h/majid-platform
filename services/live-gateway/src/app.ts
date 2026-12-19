import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import websocket from "@fastify/websocket";
import type { PositionFix, SearchQuery } from "@majid/positions";
import type { LiveHub } from "./hub.ts";
import { LiveSession } from "./session.ts";

export interface LiveGatewayOptions {
  hub: LiveHub;
  search(q: SearchQuery): Promise<PositionFix[]>;
  ping(): Promise<void>;
  /** How often pending changes go out to each client. */
  flushMs?: number;
  heartbeatMs?: number;
  maxLimit?: number;
  /** Browser origins allowed to connect. Empty allows any (the dev map goes through Vite's proxy). */
  allowedOrigins?: string[];
  logger?: FastifyServerOptions["logger"];
  now?: () => Date;
}

/**
 * The WebSocket gateway: `GET /v1/live`. Each connection is a LiveSession fed by the
 * hub; one timer flushes all sessions every flushMs and another sends heartbeats
 * and drops connections that stopped answering pings.
 */
export async function buildLiveGateway(opts: LiveGatewayOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false });
  const flushMs = opts.flushMs ?? 200;
  const heartbeatMs = opts.heartbeatMs ?? 10_000;
  const now = opts.now ?? (() => new Date());
  const origins = new Set(opts.allowedOrigins ?? []);
  const alive = new WeakMap<object, boolean>();
  const sockets = new Set<{ ping(): void; terminate(): void }>();

  await app.register(websocket, { options: { maxPayload: 16 * 1024 } });

  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    try {
      await opts.ping();
      return { status: "ready", clients: opts.hub.sessions.size };
    } catch {
      return reply.code(503).send({ status: "position cache unavailable" });
    }
  });

  app.get(
    "/v1/live",
    {
      websocket: true,
      preValidation: async (req, reply) => {
        const origin = req.headers.origin;
        if (origins.size > 0 && origin && !origins.has(origin)) await reply.code(403).send({ error: "origin_not_allowed" });
      },
    },
    (socket, req) => {
      const session = new LiveSession({
        send: (msg) => {
          if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
        },
        bufferedAmount: () => socket.bufferedAmount,
        search: opts.search,
        close: (code, reason) => socket.close(code, reason),
        now,
        ...(opts.maxLimit !== undefined ? { maxLimit: opts.maxLimit } : {}),
      });
      opts.hub.add(session);
      sockets.add(socket);
      alive.set(socket, true);
      socket.on("pong", () => alive.set(socket, true));
      socket.on("message", (data, isBinary) => {
        if (isBinary) return;
        session.onMessage(data.toString()).catch((err) => req.log.error({ err }, "live message failed"));
      });
      socket.on("close", () => {
        opts.hub.delete(session);
        sockets.delete(socket);
      });
      socket.send(JSON.stringify({ type: "hello", server_time: now().toISOString(), flush_ms: flushMs, heartbeat_ms: heartbeatMs }));
    },
  );

  const flushTimer = setInterval(() => opts.hub.flushAll(), flushMs);
  const heartbeatTimer = setInterval(() => {
    for (const s of opts.hub.sessions) s.heartbeat();
    for (const socket of sockets) {
      if (alive.get(socket) === false) {
        socket.terminate();
        continue;
      }
      alive.set(socket, false);
      socket.ping();
    }
  }, heartbeatMs);
  app.addHook("onClose", async () => {
    clearInterval(flushTimer);
    clearInterval(heartbeatTimer);
  });

  return app;
}
