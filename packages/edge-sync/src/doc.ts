import { createHash } from "node:crypto";
import * as A from "@automerge/automerge";

/**
 * What an edge (a vehicle's agent, a driver's tablet) knows about its asset and may
 * change offline. Plain fields resolve conflicting writes by Automerge's rule (one
 * deterministic winner, the other kept as a conflict); lists merge both sides' items.
 */
export type AssetStateDoc = {
  status?: string;
  driver?: string | null;
  odometer_km?: number;
  cargo: string[];
  notes: string[];
  [key: string]: unknown;
};

/** The actor of the shared first change: the same bytes on every edge and the server. */
const SKELETON_ACTOR = "00".repeat(16);

/**
 * A new asset document. Its first change is built the same way everywhere (fixed
 * actor and time), so two edges that start offline share it and their lists merge
 * instead of competing as two different lists.
 */
export function newAssetDoc(actor?: string): A.Doc<AssetStateDoc> {
  const skeleton = A.change(A.init<AssetStateDoc>({ actor: SKELETON_ACTOR }), { time: 0 }, (d) => {
    d.cargo = [];
    d.notes = [];
  });
  return actor ? A.clone(skeleton, { actor }) : skeleton;
}

/** A stable Automerge actor id for a device (hex, 16 bytes). */
export function actorFor(deviceId: string): string {
  return createHash("sha256").update(`majid-edge:${deviceId}`).digest("hex").slice(0, 32);
}

/** Fields whose concurrent writes conflicted, with every value written. */
export function conflictsIn(doc: A.Doc<AssetStateDoc>): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const key of Object.keys(doc)) {
    const c = A.getConflicts(doc, key);
    if (c && Object.keys(c).length > 1)
      out[key] = Object.values(c).map((v) => (typeof v === "object" && v !== null ? A.toJS(v as never) : v));
  }
  return out;
}
