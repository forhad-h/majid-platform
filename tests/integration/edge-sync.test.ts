/**
 * Plan 12 demo: two edges change one van's state while offline (the van's own agent,
 * which syncs through the mTLS gateway, and a dispatcher's console, which syncs
 * through the query API), then reconnect in turn. Both end
 * with the server's merged state, the conflicting field is reported, and the replay
 * tool rebuilds the same state from the sync log in every order.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { createPool, listAudit, migrate, type Pool, type StateChange } from "@majid/db";
import { PgEdgeSync, SyncRejected, type SyncResponse, type VehicleStateChange } from "@majid/edge-sync";
import { replayAsset } from "../../packages/edge-sync/src/replay.ts";
import { buildGateway } from "../../services/ingest-gateway/src/app.ts";
import { buildQueryApi } from "../../services/query-api/src/app.ts";
import { PgLatestPositionStore } from "../../services/query-api/src/store.ts";
import { PgDeviceRegistry } from "@majid/devices";
import { MemoryIdempotencyStore } from "../../services/ingest-gateway/src/idempotency.ts";
import { EdgeAssetState } from "../../services/edge-agent/src/state.ts";
import type { SyncSender } from "../../services/edge-agent/src/transport.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const SOURCE = `it-sync-${run}`.slice(0, 32);
const VAN = "van-0001";
const ASSET = `${SOURCE}:${VAN}`;
const TRACKER = `${run}-tracker`;
const OTHER = `${run}-other`;

let pool: Pool;
let gateway: FastifyInstance;
let api: FastifyInstance;
let sync: PgEdgeSync;
let work: string;

const sender =
  (device: string): SyncSender =>
  async (req) => {
    const r = await gateway.inject({ method: "POST", url: "/v1/edge/sync", headers: { "x-test-cn": device }, payload: req });
    if (r.statusCode !== 200) throw new Error(`${r.statusCode} ${r.body}`);
    return r.json() as SyncResponse;
  };
const consoleSender: SyncSender = async (req) => {
  const r = await api.inject({
    method: "POST",
    url: `/v1/assets/${ASSET}/state/sync`,
    headers: { "x-console-id": "dispatch-1", "x-majid-actor": "dispatcher.ana" },
    payload: req,
  });
  if (r.statusCode !== 200) throw new Error(`${r.statusCode} ${r.body}`);
  return r.json() as SyncResponse;
};
const offline: SyncSender = () => Promise.reject(new Error("no signal"));

beforeAll(async () => {
  pool = createPool();
  await migrate(pool);
  const registry = new PgDeviceRegistry(pool, 0);
  for (const [id, ext] of [
    [TRACKER, VAN],
    [OTHER, "van-0002"],
  ] as const) {
    await registry.upsert({
      device_id: id,
      source: SOURCE,
      external_id: ext,
      asset_type: "vehicle",
      cert_fingerprint: null,
      rate_limit_rps: null,
    });
  }
  sync = new PgEdgeSync(pool);
  gateway = buildGateway({
    producer: { send: async () => [] },
    idempotency: new MemoryIdempotencyStore(60_000),
    devices: registry,
    edgeSync: sync,
    peer: (req) => {
      const cn = req.headers["x-test-cn"];
      return typeof cn === "string" ? { cn, fingerprint: "" } : null;
    },
  });
  api = buildQueryApi({ store: new PgLatestPositionStore(pool), assetState: sync });
  work = mkdtempSync(join(tmpdir(), "majid-sync-"));
});

afterAll(async () => {
  await gateway?.close();
  await api?.close();
  await pool.query("DELETE FROM edge_sync_log WHERE asset_key LIKE $1", [`${SOURCE}:%`]);
  await pool.query("DELETE FROM asset_state WHERE asset_key LIKE $1", [`${SOURCE}:%`]);
  await pool.query("DELETE FROM outbox WHERE msg_key LIKE $1", [`device:${run}-%`]);
  await pool.query("DELETE FROM devices WHERE device_id LIKE $1", [`${run}-%`]);
  await pool.end();
  if (work) rmSync(work, { recursive: true, force: true });
});

describe("two edges diverge offline and converge on reconnect", () => {
  it("merges both sides, reports the conflict and replays to the same state", async () => {
    const tracker = new EdgeAssetState(join(work, "tracker.sqlite"), TRACKER);
    const dispatch = new EdgeAssetState(join(work, "console.sqlite"), "console:dispatch-1");

    // Offline from the start: neither edge has ever reached the server.
    tracker.update((d) => {
      d.status = "en_route";
      d.odometer_km = 18_204;
      d.cargo.push("pallet 1");
      d.notes.push("left depot 07:10");
    });
    dispatch.update((d) => {
      d.status = "stopped";
      d.driver = "D-104";
      d.notes.push("fuel stop 07:40");
    });
    expect(await tracker.sync(offline)).toBe(false);

    // The edge state survives a restart of the agent.
    tracker.close();
    const tracker2 = new EdgeAssetState(join(work, "tracker.sqlite"), TRACKER);
    expect(tracker2.state.cargo).toEqual(["pallet 1"]);

    // Back online: the van, then the console, then the van again to pick up the console's changes.
    expect(await tracker2.sync(sender(TRACKER))).toBe(true);
    expect(await dispatch.sync(consoleSender)).toBe(true);
    expect(await tracker2.sync(sender(TRACKER))).toBe(true);

    const stored = (await sync.state(ASSET))!;
    expect(tracker2.state).toEqual(stored.state);
    expect(dispatch.state).toEqual(stored.state);
    const viaApi = await api.inject({ method: "GET", url: `/v1/assets/${ASSET}/state` });
    expect(viaApi.json().state).toEqual(stored.state);
    expect(stored.state.cargo).toEqual(["pallet 1"]);
    expect([...stored.state.notes].sort()).toEqual(["fuel stop 07:40", "left depot 07:10"]);
    expect(stored.state.driver).toBe("D-104");
    expect(stored.state.odometer_km).toBe(18_204);
    expect(Object.keys(stored.conflicts)).toEqual(["status"]);
    expect([...stored.conflicts.status!].sort()).toEqual(["en_route", "stopped"]);
    // Lamport times only move forward: the server is past both edges, and each edge past the server's answer.
    expect(stored.lamport).toBeGreaterThan(1);
    expect(tracker2.lamport).toBeGreaterThan(stored.lamport - 1);

    const report = (await replayAsset(sync, ASSET))!;
    expect(report.orders).toHaveLength(2); // two syncs brought new changes; the third brought none
    expect(report.converged).toBe(true);
    expect(report.matchesStored).toBe(true);
    tracker2.close();
    dispatch.close();
  });

  it("files a device's changes under its own asset only", async () => {
    const other = new EdgeAssetState(join(work, "other.sqlite"), OTHER);
    other.update((d) => void (d.status = "in_workshop"));
    expect(await other.sync(sender(OTHER))).toBe(true);
    expect((await sync.state(`${SOURCE}:van-0002`))!.state.status).toBe("in_workshop");
    expect((await sync.state(ASSET))!.state.status).not.toBe("in_workshop");
    other.close();
  });

  it("refuses changes that are not Automerge changes", async () => {
    const r = await gateway.inject({
      method: "POST",
      url: "/v1/edge/sync",
      headers: { "x-test-cn": TRACKER },
      payload: { lamport: 1, heads: [], changes: ["AAAA"] },
    });
    expect(r.statusCode).toBe(422);
    const anon = await gateway.inject({ method: "POST", url: "/v1/edge/sync", payload: { lamport: 1, heads: [], changes: [] } });
    expect(anon.statusCode).toBe(401);
  });
});

describe("the dispatch console's edits", () => {
  it("go into the audit log; the vehicles' syncs do not", async () => {
    const rows = await listAudit(pool, { resourceType: "asset_state", resourceId: ASSET });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.action === "asset_state.edited" && r.actor === "api:dispatcher.ana")).toBe(true);
    expect(rows.every((r) => r.details?.edge === "console:dispatch-1" && r.details?.actor_verified === false)).toBe(true);
    expect(rows[0]!.details?.changes).toBeGreaterThan(0);
  });

  it("take plain-field edits from the map, merged like a sync and picked up by the van", async () => {
    const before = (await sync.state(ASSET))!;
    const edited = await api.inject({
      method: "PATCH",
      url: `/v1/assets/${ASSET}/state`,
      headers: { "x-majid-actor": "dispatcher.ana" },
      payload: { status: "loading", add_note: "dock 4", remove_cargo: "pallet 1" },
    });
    expect(edited.statusCode).toBe(200);
    const state = edited.json().state;
    expect(state.status).toBe("loading");
    expect(state.notes).toEqual([...before.state.notes, "dock 4"]);
    expect(state.cargo).toEqual([]);

    // The van syncs and gets the console's edit; the log still replays to the same state.
    const tracker = new EdgeAssetState(join(work, "tracker.sqlite"), TRACKER);
    expect(await tracker.sync(sender(TRACKER))).toBe(true);
    expect(tracker.state.status).toBe("loading");
    tracker.close();
    expect((await replayAsset(sync, ASSET))!.matchesStored).toBe(true);

    const rows = await listAudit(pool, { resourceType: "asset_state", resourceId: ASSET });
    const last = rows.at(-1)!;
    expect(last.actor).toBe("api:dispatcher.ana");
    expect(last.details).toMatchObject({ edge: "console:map", fields: ["status", "add_note", "remove_cargo"] });

    expect((await api.inject({ method: "PATCH", url: `/v1/assets/${ASSET}/state`, payload: {} })).statusCode).toBe(400);
    expect((await api.inject({ method: "PATCH", url: `/v1/assets/${ASSET}/state`, payload: { colour: "red" } })).statusCode).toBe(400);
  });
});

describe("regions share vehicle state (plan 16)", () => {
  // One database stands in for two regions: each "region" keeps its own document
  // of the van under its own key, and the outbox row is what MirrorMaker 2 would copy.
  const IN_A = `${SOURCE}:van-in-a`;
  const IN_B = `${SOURCE}:van-in-b`;
  const published = async (key: string): Promise<VehicleStateChange[]> => {
    const r = await pool.query<{ payload: string }>("SELECT payload FROM outbox WHERE topic = 'vehicle.state' AND msg_key = $1 ORDER BY id", [key]);
    return r.rows.map((row) => (JSON.parse(row.payload) as StateChange<VehicleStateChange>).data);
  };

  afterAll(async () => {
    await pool.query("DELETE FROM outbox WHERE topic = 'vehicle.state' AND msg_key LIKE $1", [`${SOURCE}:%`]);
  });

  it("publishes a region's edits and merges another region's, once, without sending them back", async () => {
    const a = new PgEdgeSync(pool, { region: "a" });
    const b = new PgEdgeSync(pool, { region: "b" });
    await a.edit(IN_A, "dispatch-a", { driver: "Lina", add_note: "set in a" }, { actor: "dispatcher.a" });
    const [fromA] = await published(IN_A);
    expect(fromA).toMatchObject({ asset_key: IN_A, region: "a" });
    expect(fromA!.changes.length).toBeGreaterThan(0);

    // Region b merges a's change into its document; a second copy changes nothing.
    expect(await b.applyRemote({ ...fromA!, asset_key: IN_B })).toBeGreaterThan(0);
    expect(await b.applyRemote({ ...fromA!, asset_key: IN_B })).toBe(0);
    expect((await b.state(IN_B))!.state).toMatchObject({ driver: "Lina", notes: ["set in a"] });
    expect(await published(IN_B)).toEqual([]);

    // b's own edit goes out and a merges it: both end with the same document.
    await b.edit(IN_B, "dispatch-b", { add_note: "set in b" }, { actor: "dispatcher.b" });
    const fromB = await published(IN_B);
    expect(fromB).toHaveLength(1);
    expect(await a.applyRemote({ ...fromB[0]!, asset_key: IN_A })).toBeGreaterThan(0);
    const [stateA, stateB] = [(await a.state(IN_A))!, (await b.state(IN_B))!];
    expect(stateA.state).toEqual(stateB.state);
    expect(stateA.heads).toEqual(stateB.heads);
    expect(stateA.state.notes).toEqual(["set in a", "set in b"]);
    expect(await published(IN_A)).toHaveLength(1);

    const log = await pool.query<{ edge_device_id: string }>("SELECT edge_device_id FROM edge_sync_log WHERE asset_key = $1 ORDER BY seq", [IN_A]);
    expect(log.rows.map((r) => r.edge_device_id)).toEqual(["console:dispatch-a", "region:b"]);
  });

  it("refuses changes that don't decode", async () => {
    await expect(new PgEdgeSync(pool).applyRemote({ asset_key: IN_A, region: "b", changes: ["@@@"], heads: [] })).rejects.toBeInstanceOf(SyncRejected);
  });

  it("publishes nothing with one region", async () => {
    const key = `${SOURCE}:van-one-region`;
    await new PgEdgeSync(pool).edit(key, "dispatch", { status: "parked" }, { actor: "dispatcher" });
    expect(await published(key)).toEqual([]);
  });
});
