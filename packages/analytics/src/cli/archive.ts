/**
 * npm run analytics:archive -- [--older-than-days 30] [--source NAME] [--dry-run]
 * Archives fixes older than the cutoff from ClickHouse to object storage as Parquet,
 * one file per day and source, and records each in telemetry_archive. Needs
 * ARCHIVE_S3_URL (the bucket as ClickHouse reaches it) and, unless ClickHouse has
 * its own credentials, ARCHIVE_S3_ACCESS_KEY and ARCHIVE_S3_SECRET_KEY.
 */
import { parseArgs } from "node:util";
import { archiveOldDays, archiveTargetFromEnv } from "../archive.ts";
import { clickHouseFromEnv } from "../client.ts";

const { values } = parseArgs({
  options: { "older-than-days": { type: "string" }, source: { type: "string" }, "dry-run": { type: "boolean" } },
});
const olderThanDays = Number(values["older-than-days"] ?? process.env.ARCHIVE_AFTER_DAYS ?? 30);
const r = await archiveOldDays(clickHouseFromEnv(), archiveTargetFromEnv(), {
  olderThanDays,
  source: values.source,
  dryRun: values["dry-run"],
});
for (const a of r.archived) console.log(`${values["dry-run"] ? "would archive" : "archived"} ${a.day} ${a.source}: ${a.fixes} fixes -> ${a.uri}`);
for (const s of r.skipped) console.log(`skipped ${s.day} ${s.source}: ${s.why}`);
console.log(`archive: ${r.archived.length} file(s) ${values["dry-run"] ? "to write" : "written"}, ${r.skipped.length} skipped, cutoff ${olderThanDays} days`);
