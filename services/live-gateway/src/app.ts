import { fastifyLogging } from "@majid/telemetry";
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyServerOptions } from "fastify";
import websocket from "@fastify/websocket";
import type { PositionFix, SearchQuery } from "@majid/positions";
import { SocketAuth, type SocketAuthMode, type TokenVerifier } from "bayt-al-hikma/auth";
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
  /** Sign-in on the feed (default off). See protocol.ts for the messages. */
  auth?: LiveAuth;
  /** Logger options, or a logger from `serviceLogger` (its lines also go to the Collector). */
  logger?: FastifyServerOptions["logger"] | FastifyBaseLogger;
  now?: () => Date;
}

export interface LiveAuth {
  mode: SocketAuthMode;
  verifier?: TokenVerifier;
  /** A watcher needs one of these roles (default: any signed-in user). */
  roles?: readonly string[];
  signInWithinMs?: number;
}

/**
 * The WebSocket gateway: `GET /v1/live`. Each connection is a LiveSession fed by the
 * hub; one timer flushes all sessions every flushMs and another sends heartbeats
 * and drops connections that stopped answering pings.
 */
export async function buildLiveGateway(opts: LiveGatewayOptions): Promise<FastifyInstance> {
  const app = Fastify({ ...fastifyLogging(opts.logger) });
  const flushMs = opts.flushMs ?? 200;
  const heartbeatMs = opts.heartbeatMs ?? 10_000;
  const now = opts.now ?? (() => new Date());
  const origins = new Set(opts.allowedOrigins ?? []);
  const authMode: SocketAuthMode = opts.auth?.mode ?? "off";
  if (authMode !== "off" && !opts.auth?.verifier) throw new Error(`live feed sign-in (${authMode}) needs a token verifier`);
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
      const auth =
        authMode === "off"
          ? undefined
          : new SocketAuth({
              mode: authMode,
              ...(opts.auth?.verifier ? { verifier: opts.auth.verifier } : {}),
              ...(opts.auth?.roles ? { roles: opts.auth.roles } : {}),
              ...(opts.auth?.signInWithinMs !== undefined ? { signInWithinMs: opts.auth.signInWithinMs } : {}),
              close: (code, reason) => socket.close(code, reason),
            });
      const session = new LiveSession({
        ...(auth ? { auth } : {}),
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
        auth?.stop();
        opts.hub.delete(session);
        sockets.delete(socket);
      });
      socket.send(JSON.stringify({ type: "hello", server_time: now().toISOString(), flush_ms: flushMs, heartbeat_ms: heartbeatMs, auth: authMode }));
      auth?.start();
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
