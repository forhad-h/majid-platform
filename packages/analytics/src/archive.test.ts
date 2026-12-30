import { describe, expect, it } from "vitest";
import { ARCHIVE_COLUMNS, archiveGlob, archiveTargetFromEnv, archiveUri, daysToArchive, s3Function } from "./archive.ts";

const target = { url: "http://s3:9000/majid-archive/", accessKeyId: "key", secretAccessKey: "it's secret" };

describe("telemetry archive", () => {
  it("names one Parquet file per day and source, Hive style", () => {
    expect(archiveUri(target, "2026-11-01", "fleet-mqtt")).toBe("http://s3:9000/majid-archive/telemetry/day=2026-11-01/source=fleet-mqtt/fixes.parquet");
    expect(archiveGlob(target)).toBe("http://s3:9000/majid-archive/telemetry/day=*/source=*/fixes.parquet");
    expect(() => archiveUri(target, "2026-11-1", "x")).toThrow(/not a day/);
    expect(() => archiveUri(target, "2026-11-01", "../etc")).toThrow(/can't name/);
  });

  it("quotes the keys, or leaves them to the server's own credentials", () => {
    expect(s3Function(target, "http://s3/x.parquet", "a UInt8")).toBe("s3('http://s3/x.parquet', 'key', 'it\\'s secret', 'Parquet', 'a UInt8')");
    expect(s3Function({ url: "https://b.s3.amazonaws.com" }, "https://b.s3.amazonaws.com/x.parquet", "a UInt8")).toBe(
      "s3('https://b.s3.amazonaws.com/x.parquet', 'Parquet', 'a UInt8')",
    );
    expect(ARCHIVE_COLUMNS).toMatch(/^ts DateTime64\(3, 'UTC'\), source String, .* event_id String$/);
  });

  it("reads its target from the environment and wants both keys or neither", () => {
    expect(archiveTargetFromEnv({ ARCHIVE_S3_URL: "http://s3:9000/b" })).toEqual({ url: "http://s3:9000/b" });
    expect(() => archiveTargetFromEnv({})).toThrow(/ARCHIVE_S3_URL/);
    expect(() => archiveTargetFromEnv({ ARCHIVE_S3_URL: "x", ARCHIVE_S3_ACCESS_KEY: "k" })).toThrow(/both/);
  });

  it("asks for days before the cutoff, never today", async () => {
    const seen: Record<string, string | number>[] = [];
    const ch = {
      query: async <T>(_sql: string, params: Record<string, string | number> = {}) => {
        seen.push(params);
        return { rows: [{ day: "2026-11-01", source: "s", fixes: "3" }] as T[], elapsedMs: 0, rowsRead: 0 };
      },
    };
    expect(await daysToArchive(ch, { olderThanDays: 30, now: new Date("2026-12-30T10:00:00Z") })).toEqual([{ day: "2026-11-01", source: "s", fixes: 3 }]);
    expect(seen[0]).toEqual({ cutoff: "2026-11-30" });
    await expect(daysToArchive(ch, { olderThanDays: 0 })).rejects.toThrow(/at least 1/);
  });
});
