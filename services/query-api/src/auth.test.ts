import { describe, expect, it, vi } from "vitest";
import { createTestIssuer } from "bayt-al-hikma/auth/testing";
import type { GeofenceStore } from "@majid/geofences";
import { buildQueryApi } from "./app.ts";
import { apiAuthFromEnv, type AuthMode } from "./auth.ts";

const polygon = { type: "Polygon", coordinates: [[[8.5, 47.3], [8.6, 47.3], [8.6, 47.4], [8.5, 47.4], [8.5, 47.3]]] };
const issuer = await createTestIssuer("http://oidc.test/realms/majid", "majid-api");

function setup(mode: AuthMode, corsOrigins?: string[]) {
  const created = { id: "00000000-0000-0000-0000-000000000001", name: "Zurich", polygon, rules: { enter: true, exit: true }, active: true };
  const geofences = {
    list: vi.fn(async () => []),
    get: vi.fn(async () => null),
    create: vi.fn(async () => created),
    update: vi.fn(async () => created),
    delete: vi.fn(async () => true),
    recentAlerts: vi.fn(async () => []),
    acknowledge: vi.fn(async () => null),
  } as unknown as GeofenceStore & { create: ReturnType<typeof vi.fn> };
  const app = buildQueryApi({
    store: { latest: async () => [], near: async () => [], ping: async () => {} },
    geofences,
    auth: { mode, verifier: issuer.verifier("majid-api"), writeRoles: ["dispatcher", "admin"] },
    ...(corsOrigins ? { corsOrigins } : {}),
  });
  const create = (headers: Record<string, string> = {}) => app.inject({ method: "POST", url: "/v1/geofences", payload: { name: "Zurich", polygon }, headers });
  return { app, geofences, create };
}

const bearer = async (opts: Parameters<typeof issuer.token>[0] = {}) => ({ authorization: `Bearer ${await issuer.token(opts)}` });

describe("query API sign-in", () => {
  it("records a signed-in dispatcher by name, verified", async () => {
    const { geofences, create } = setup("writes");
    const res = await create(await bearer({ username: "dana", givenName: "Dana", familyName: "Rossi", sub: "u-dana", roles: ["dispatcher"] }));
    expect(res.statusCode).toBe(201);
    expect(geofences.create).toHaveBeenCalledWith(expect.anything(), {
      actor: "user:dana",
      details: { actor_verified: true, sub: "u-dana", actor_name: "Dana Rossi", ip: "127.0.0.1" },
    });
  });

  it("in writes mode refuses changes without a valid token, or without a write role, and leaves reads open", async () => {
    const { app, geofences, create } = setup("writes");
    const none = await create({ "x-majid-actor": "dispatcher.ana" });
    expect(none.statusCode).toBe(401);
    expect(none.headers["www-authenticate"]).toContain("Bearer");
    expect((await create(await bearer({ ttlSec: -60, roles: ["dispatcher"] }))).statusCode).toBe(401);
    expect((await create(await bearer({ audience: "other-api", roles: ["dispatcher"] }))).statusCode).toBe(401);
    expect((await create({ authorization: "Bearer not-a-token" })).statusCode).toBe(401);
    expect((await create(await bearer({ roles: ["viewer"] }))).statusCode).toBe(403);
    expect(geofences.create).not.toHaveBeenCalled();
    expect((await app.inject({ url: "/v1/geofences" })).statusCode).toBe(200);
    // A read-only POST stays open too.
    expect((await app.inject({ method: "POST", url: "/v1/assets/within", payload: { polygon } })).statusCode).not.toBe(401);
  });

  it("in all mode needs a token for reads too, but not for health checks", async () => {
    const { app } = setup("all");
    expect((await app.inject({ url: "/v1/geofences" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/v1/geofences", headers: await bearer({ roles: ["viewer"] }) })).statusCode).toBe(200);
    expect((await app.inject({ url: "/healthz" })).statusCode).toBe(200);
  });

  it("in optional mode takes unsigned changes as before, but refuses a bad token", async () => {
    const { geofences, create } = setup("optional");
    expect((await create({ "x-majid-actor": "ops.lee" })).statusCode).toBe(201);
    expect(geofences.create).toHaveBeenLastCalledWith(expect.anything(), { actor: "api:ops.lee", details: { actor_verified: false, ip: "127.0.0.1" } });
    expect((await create({ authorization: "Bearer not-a-token" })).statusCode).toBe(401);
    expect((await create(await bearer({ username: "dana", roles: ["admin"] }))).statusCode).toBe(201);
    expect(geofences.create).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ actor: "user:dana" }));
  });
});

describe("CORS preflight", () => {
  it("answers an allowed origin's preflight before sign-in, and nobody else's", async () => {
    const { app, geofences } = setup("all", ["https://map.example"]);
    const ask = (origin: string) =>
      app.inject({
        method: "OPTIONS",
        url: "/v1/geofences",
        headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type" },
      });
    const ok = await ask("https://map.example");
    expect(ok.statusCode).toBe(204);
    expect(ok.headers).toMatchObject({
      "access-control-allow-origin": "https://map.example",
      "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE",
      "access-control-allow-headers": "authorization, content-type, x-console-id",
    });
    const other = await ask("https://evil.example");
    expect(other.statusCode).not.toBe(204);
    expect(other.headers["access-control-allow-origin"]).toBeUndefined();
    expect(geofences.create).not.toHaveBeenCalled();
  });
});

describe("apiAuthFromEnv", () => {
  it("is off without a provider and optional with one", () => {
    expect(apiAuthFromEnv({}).mode).toBe("off");
    const a = apiAuthFromEnv({ OIDC_ISSUER: "http://kc/realms/majid/" });
    expect(a.mode).toBe("optional");
    expect(a.verifier?.issuer).toBe("http://kc/realms/majid");
    expect(a.writeRoles).toEqual(["dispatcher", "admin"]);
  });
  it("refuses a mode without a provider, and an unknown mode", () => {
    expect(() => apiAuthFromEnv({ QUERY_API_AUTH: "writes" })).toThrow(/OIDC_ISSUER/);
    expect(() => apiAuthFromEnv({ QUERY_API_AUTH: "maybe" })).toThrow(/QUERY_API_AUTH/);
  });
});
