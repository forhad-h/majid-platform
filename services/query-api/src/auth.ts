/**
 * Sign-in on the query API: OIDC access tokens (Keycloak, Auth0, Entra ID...),
 * checked with bayt-al-hikma's shared verifier, so the audit log records who
 * changed a geofence, acknowledged an alert or edited a vehicle's state.
 *
 * QUERY_API_AUTH picks how strict:
 *   off       no tokens checked; changes are recorded as the unverified
 *             `x-majid-actor` name (development without a provider)
 *   optional  a token, when sent, must be valid; without one, as `off`
 *   writes    every change needs a valid token with a write role; reads stay open
 *   all       every /v1 request needs a valid token; changes need a write role
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AuthError, bearerToken, createTokenVerifier, hasAnyRole, type Identity, type TokenVerifier } from "bayt-al-hikma/auth";

export type AuthMode = "off" | "optional" | "writes" | "all";
const MODES: readonly AuthMode[] = ["off", "optional", "writes", "all"];

export interface ApiAuth {
  mode: AuthMode;
  /** Needed unless `mode` is off. */
  verifier?: TokenVerifier;
  /** A change needs one of these roles (default dispatcher, admin). */
  writeRoles?: readonly string[];
}

declare module "fastify" {
  interface FastifyRequest {
    /** The signed-in caller, when a valid token came with the request. */
    identity?: Identity;
  }
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** POST routes that only read. */
const READ_POSTS = new Set(["/v1/assets/within"]);

export function isChange(req: FastifyRequest): boolean {
  return !READ_METHODS.has(req.method) && !READ_POSTS.has(req.routeOptions.url ?? "");
}

/** QUERY_API_AUTH, OIDC_ISSUER, QUERY_API_AUDIENCE, QUERY_API_WRITE_ROLES. */
export function apiAuthFromEnv(env: NodeJS.ProcessEnv = process.env): ApiAuth {
  const issuer = env.OIDC_ISSUER?.trim().replace(/\/$/, "");
  const mode = (env.QUERY_API_AUTH ?? (issuer ? "optional" : "off")) as AuthMode;
  if (!MODES.includes(mode)) throw new Error(`QUERY_API_AUTH must be one of ${MODES.join(", ")}, got ${mode}`);
  if (mode === "off") return { mode };
  if (!issuer) throw new Error(`QUERY_API_AUTH=${mode} needs OIDC_ISSUER`);
  const list = (v: string | undefined, d: string) =>
    (v ?? d)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  return {
    mode,
    verifier: createTokenVerifier({ issuer, audience: list(env.QUERY_API_AUDIENCE, "majid-api") }),
    writeRoles: list(env.QUERY_API_WRITE_ROLES, "dispatcher,admin"),
  };
}

/** Checks the caller's token before every /v1 route, as `auth.mode` says. */
export function registerAuth(app: FastifyInstance, auth: ApiAuth): void {
  if (auth.mode === "off") return;
  const verifier = auth.verifier;
  if (!verifier) throw new Error(`query API sign-in (${auth.mode}) needs a token verifier`);
  const writeRoles = auth.writeRoles ?? ["dispatcher", "admin"];

  const refuse = (reply: FastifyReply, err: AuthError) => {
    const status = err.code === "unavailable" ? 503 : 401;
    if (status === 401) reply.header("www-authenticate", `Bearer error="${err.code === "missing" ? "invalid_request" : "invalid_token"}"`);
    return reply.code(status).send({ error: err.code === "unavailable" ? "auth_unavailable" : "unauthorized", detail: err.message });
  };

  app.addHook("preHandler", async (req, reply) => {
    if (!(req.routeOptions.url ?? "").startsWith("/v1/")) return;
    const change = isChange(req);
    const token = bearerToken(req.headers.authorization);
    const needed = auth.mode === "all" || (auth.mode === "writes" && change);
    if (!token && !needed) return;
    try {
      req.identity = await verifier.verify(token);
    } catch (err) {
      return refuse(reply, err instanceof AuthError ? err : new AuthError("unavailable", String(err)));
    }
    if (change && !hasAnyRole(req.identity, writeRoles)) {
      return reply.code(403).send({ error: "forbidden", detail: `changes need one of the roles ${writeRoles.join(", ")}` });
    }
  });
}
