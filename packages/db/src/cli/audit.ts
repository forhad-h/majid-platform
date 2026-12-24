/**
 * The tamper-evident audit log: who changed what, newest last, and whether the
 * hash chain still verifies (exit 1 if it does not).
 *
 *   npm run audit                                every kind, newest 50
 *   npm run audit -- geofence [id]               device, geofence, alert or asset_state
 *   npm run audit -- --limit 200
 */
import { parseArgs } from "node:util";
import { createPool, listAudit, verifyAuditLog } from "../index.ts";

const { positionals, values } = parseArgs({ allowPositionals: true, options: { limit: { type: "string", default: "50" } } });
const [resourceType, resourceId] = positionals;
const limit = Number(values.limit);
if (!Number.isInteger(limit) || limit < 1) throw new Error(`--limit must be a positive whole number, got ${values.limit}`);

const pool = createPool(undefined, 1);
try {
  for (const r of await listAudit(pool, { resourceType, resourceId, limit })) {
    console.log(`${r.ts}\t${r.actor}\t${r.action}\t${r.resource_type}:${r.resource_id}\t${r.details ? JSON.stringify(r.details) : ""}`);
  }
  const check = await verifyAuditLog(pool);
  if (check.ok) console.log(`audit chain verifies (${check.count} rows)`);
  else {
    console.error(`audit chain BROKEN at row ${check.index + 1}: ${check.reason}`);
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
