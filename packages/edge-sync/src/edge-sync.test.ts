import { describe, expect, it } from "vitest";
import * as A from "@automerge/automerge";
import { actorFor, conflictsIn, newAssetDoc, parseSyncRequest } from "./index.ts";
import { replayDemo } from "./replay.ts";

describe("asset documents", () => {
  it("start from the same first change on every edge", () => {
    const a = newAssetDoc(actorFor("a"));
    const b = newAssetDoc(actorFor("b"));
    expect(A.getHeads(a)).toEqual(A.getHeads(b));
    expect(A.getActorId(a)).not.toBe(A.getActorId(b));
  });

  it("keep both edges' list items and report the conflicting field", () => {
    const base = newAssetDoc();
    const a = A.change(A.clone(base, { actor: actorFor("a") }), (d) => {
      d.status = "en_route";
      d.notes.push("a");
    });
    const b = A.change(A.clone(base, { actor: actorFor("b") }), (d) => {
      d.status = "stopped";
      d.notes.push("b");
    });
    const merged = A.merge(A.clone(a), b);
    expect([...merged.notes].sort()).toEqual(["a", "b"]);
    expect(Object.keys(conflictsIn(merged))).toEqual(["status"]);
    expect([...conflictsIn(merged).status!].sort()).toEqual(["en_route", "stopped"]);
  });
});

describe("replay demo", () => {
  it("converges in both orders", () => {
    const r = replayDemo();
    expect(r.orders).toEqual([
      [0, 1],
      [1, 0],
    ]);
    expect(r.converged).toBe(true);
    const state = JSON.parse(r.final);
    expect(state.cargo).toEqual(["pallet 1"]);
    expect(state.notes).toHaveLength(2);
    expect(state.driver).toBe("D-104");
  });
});

describe("parseSyncRequest", () => {
  it("accepts a well-formed request and refuses the rest", () => {
    expect(parseSyncRequest({ lamport: 3, heads: ["a".repeat(64)], changes: ["AAE="] })).toEqual({
      lamport: 3,
      heads: ["a".repeat(64)],
      changes: ["AAE="],
    });
    expect(parseSyncRequest({ lamport: -1, heads: [], changes: [] })).toMatch(/lamport/);
    expect(parseSyncRequest({ lamport: 1, heads: ["zz"], changes: [] })).toMatch(/heads/);
    expect(parseSyncRequest({ lamport: 1, heads: [], changes: new Array(1001).fill("") })).toMatch(/at most/);
    expect(parseSyncRequest(null)).toMatch(/object/);
  });
});
