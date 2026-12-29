import { describe, expect, it } from "vitest";
import { existingKeysQuery, newRows, sqlString, uniqueRows } from "./dedup.ts";

const r = (external_id: string, ts: string, source = "fleet") => ({ source, external_id, ts });

describe("dropping fixes ClickHouse already holds", () => {
  it("quotes strings so a device's name can't end the literal", () => {
    expect(sqlString("van-1")).toBe("'van-1'");
    expect(sqlString(`o'brien\\`)).toBe(`'o\\'brien\\\\'`);
  });

  it("keeps the first copy of a fix repeated inside a batch, same instant in any ISO form", () => {
    const rows = [r("a", "2026-12-29T10:00:00Z"), r("a", "2026-12-29T10:00:00.000Z"), r("b", "2026-12-29T10:00:00Z"), r("a", "2026-12-29T10:00:01Z")];
    expect(uniqueRows(rows)).toEqual([rows[0], rows[2], rows[3]]);
  });

  it("looks up only the batch's assets over its time span", () => {
    const q = existingKeysQuery([r("a", "2026-12-29T10:00:00Z"), r("b'x", "2026-12-29T10:00:05Z"), r("a", "2026-12-29T10:00:02Z")]);
    expect(q).toContain("(source, external_id) IN (('fleet', 'a'), ('fleet', 'b\\'x'))");
    expect(q).toContain(`fromUnixTimestamp64Milli(${Date.parse("2026-12-29T10:00:00Z")}, 'UTC')`);
    expect(q).toContain(`fromUnixTimestamp64Milli(${Date.parse("2026-12-29T10:00:05Z")}, 'UTC')`);
  });

  it("returns only fixes not yet stored, and counts the rest", async () => {
    const stored = [{ source: "fleet", external_id: "a", ts_ms: Date.parse("2026-12-29T10:00:00Z") }];
    const ch = { query: async () => ({ rows: stored as never[], elapsedMs: 0, rowsRead: 0 }) };
    const rows = [r("a", "2026-12-29T10:00:00.000Z"), r("a", "2026-12-29T10:00:01Z"), r("a", "2026-12-29T10:00:01Z")];
    expect(await newRows(ch, rows)).toEqual({ rows: [rows[1]], duplicates: 2 });
    expect(await newRows(ch, [])).toEqual({ rows: [], duplicates: 0 });
  });
});
