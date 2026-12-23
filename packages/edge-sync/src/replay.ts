import * as A from "@automerge/automerge";
import { replayOrders, stableJson, type ReplayResult } from "bayt-al-hikma/crdt";
import { actorFor, newAssetDoc, type AssetStateDoc } from "./doc.ts";
import type { PgEdgeSync } from "./index.ts";

export interface ReplayReport extends ReplayResult {
  /** Who made each change set, in the order given. */
  labels: string[];
  /** For a stored asset: whether the replays match what the server holds. */
  matchesStored?: boolean;
}

/**
 * Two edges go offline from the same state of one van and both change it: the
 * van's agent marks it en route and loads a pallet, a dispatcher's console marks
 * it stopped, assigns a driver and notes a fuel stop. Merging in either order
 * gives one state.
 */
export function replayDemo(): ReplayReport {
  const base = newAssetDoc();
  const edit = (device: string, f: (d: AssetStateDoc) => void) =>
    A.getChanges(base, A.change(A.clone(base, { actor: actorFor(device) }), f));
  const tracker = edit("van-0001", (d) => {
    d.status = "en_route";
    d.odometer_km = 18_204;
    d.cargo.push("pallet 1");
    d.notes.push("left depot 07:10");
  });
  const dispatch = edit("console:dispatch-1", (d) => {
    d.status = "stopped";
    d.driver = "D-104";
    d.notes.push("fuel stop 07:40");
  });
  return { labels: ["van-0001", "console:dispatch-1"], ...replayOrders([tracker, dispatch], { base: A.save(base) }) };
}

/** Replays what every edge sent for an asset, in every order (up to 120), against the stored state. */
export async function replayAsset(sync: PgEdgeSync, assetKey: string): Promise<ReplayReport | null> {
  const [log, stored] = await Promise.all([sync.log(assetKey), sync.state(assetKey)]);
  if (!stored) return null;
  const r = replayOrders(
    log.map((e) => e.changes),
    { base: A.save(newAssetDoc()), maxOrders: 120 },
  );
  return {
    labels: log.map((e) => `#${e.id} ${e.device_id ?? "?"} (lamport ${e.lamport})`),
    ...r,
    matchesStored: r.converged && r.final === stableJson(stored.state),
  };
}

export function formatReport(r: ReplayReport): string {
  const lines = r.orders.map((order, i) => `order ${order.map((k) => r.labels[k]).join(" -> ")}\n  ${r.states[i]}`);
  lines.push(`converged: ${r.converged ? "yes" : "NO"} (${r.orders.length} orders)`);
  if (r.matchesStored !== undefined) lines.push(`matches the stored state: ${r.matchesStored ? "yes" : "NO"}`);
  return lines.join("\n");
}
