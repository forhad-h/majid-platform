import { describe, expect, it, vi } from "vitest";
import type { Geofence, GeofenceStore, NewGeofence } from "@majid/geofences";
import { buildQueryApi } from "./app.ts";

const polygon = { type: "Polygon", coordinates: [[[8.5, 47.3], [8.6, 47.3], [8.6, 47.4], [8.5, 47.4], [8.5, 47.3]]] };

function fakeStore(): GeofenceStore & { rows: Geofence[] } {
  const rows: Geofence[] = [];
  return {
    rows,
    list: vi.fn(async () => rows),
    get: vi.fn(async (id: string) => rows.find((g) => g.id === id) ?? null),
    create: vi.fn(async (g: NewGeofence) => {
      const row: Geofence = {
        id: `00000000-0000-0000-0000-00000000000${rows.length + 1}`,
        name: g.name,
        description: g.description ?? null,
        polygon: g.polygon,
        rules: { enter: true, exit: true, ...g.rules },
        active: g.active ?? true,
        created_at: "2026-12-23T10:00:00.000Z",
        updated_at: "2026-12-23T10:00:00.000Z",
      };
      rows.push(row);
      return row;
    }),
    update: vi.fn(async (id, patch) => {
      const g = rows.find((r) => r.id === id);
      if (!g) return null;
      Object.assign(g, { ...patch, polygon: patch.polygon ?? g.polygon, rules: { ...g.rules, ...patch.rules } });
      return g;
    }),
    delete: vi.fn(async (id: string) => {
      const i = rows.findIndex((r) => r.id === id);
      if (i < 0) return false;
      rows.splice(i, 1);
      return true;
    }),
    recentAlerts: vi.fn(async () => []),
    acknowledge: vi.fn(async () => null),
  };
}

function setup() {
  const geofences = fakeStore();
  const app = buildQueryApi({
    store: { latest: async () => [], near: async () => [], ping: async () => {} },
    geofences,
  });
  return { app, geofences };
}

describe("geofence routes", () => {
  it("creates, lists, changes and deletes a geofence", async () => {
    const { app, geofences } = setup();
    const created = await app.inject({ method: "POST", url: "/v1/geofences", payload: { name: " Zurich ", polygon, rules: { exit: false } } });
    expect(created.statusCode).toBe(201);
    const g = created.json();
    expect(g).toMatchObject({ name: "Zurich", rules: { enter: true, exit: false }, active: true });
    expect(created.headers.location).toBe(`/v1/geofences/${g.id}`);

    expect((await app.inject({ url: "/v1/geofences" })).json().geofences).toHaveLength(1);
    const patched = await app.inject({ method: "PATCH", url: `/v1/geofences/${g.id}`, payload: { active: false }, headers: { "x-majid-actor": "dispatcher.ana" } });
    expect(patched.json()).toMatchObject({ active: false });
    expect(geofences.update).toHaveBeenCalledWith(
      g.id,
      { active: false, polygon: undefined },
      { actor: "api:dispatcher.ana", details: { actor_verified: false, ip: "127.0.0.1" } },
    );
    // A missing or malformed name is recorded as anonymous.
    await app.inject({ method: "PATCH", url: `/v1/geofences/${g.id}`, payload: { active: true }, headers: { "x-majid-actor": "bad name!" } });
    expect(geofences.update).toHaveBeenLastCalledWith(g.id, { active: true, polygon: undefined }, expect.objectContaining({ actor: "api:anonymous" }));

    expect((await app.inject({ method: "DELETE", url: `/v1/geofences/${g.id}` })).statusCode).toBe(204);
    expect((await app.inject({ url: `/v1/geofences/${g.id}` })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/v1/geofences/${g.id}` })).statusCode).toBe(404);
  });

  it.each([
    ["no name", { polygon }, "name"],
    ["an open ring", { name: "x", polygon: { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1]]] } }, "ring"],
    ["a point", { name: "x", polygon: { type: "Point", coordinates: [0, 0] } }, "polygon"],
    ["an unknown field", { name: "x", polygon, colour: "red" }, "colour"],
    ["an unknown rule", { name: "x", polygon, rules: { linger: true } }, "rules"],
  ])("rejects %s", async (_n, payload, detail) => {
    const { app } = setup();
    const r = await app.inject({ method: "POST", url: "/v1/geofences", payload });
    expect(r.statusCode).toBe(400);
    expect(r.json().detail).toContain(detail);
  });

  it("lists recent alerts with a since filter and a limit", async () => {
    const { app, geofences } = setup();
    const r = await app.inject({ url: "/v1/alerts?since=2026-12-23T09:00:00Z&limit=5" });
    expect(r.statusCode).toBe(200);
    expect(geofences.recentAlerts).toHaveBeenCalledWith({ since: new Date("2026-12-23T09:00:00Z"), geofenceId: undefined, limit: 5 });
    expect((await app.inject({ url: "/v1/alerts?limit=9999" })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/v1/alerts/nope/ack" })).statusCode).toBe(404);
  });

  it("answers 503 without a geofence store", async () => {
    const app = buildQueryApi({ store: { latest: async () => [], near: async () => [], ping: async () => {} } });
    expect((await app.inject({ url: "/v1/geofences" })).statusCode).toBe(503);
  });

  it("takes a fence across the antimeridian and stores it in -180..180", async () => {
    const { app, geofences } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/v1/geofences",
      payload: { name: "Date line", polygon: { type: "Polygon", coordinates: [[[179, 0], [-179, 0], [-179, 1], [179, 1], [179, 0]]] } },
    });
    expect(res.statusCode).toBe(201);
    expect(geofences.rows[0]!.polygon.coordinates[0]).toEqual([[179, 0], [-179, 0], [-179, 1], [179, 1], [179, 0]]);
  });
});
