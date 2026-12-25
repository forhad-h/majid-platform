/**
 * Device registry for the mTLS gateway.
 *
 *   npm run devices -- add van-0001 --source fleet-http [--external-id van-0001] [--asset-type vehicle] [--pin <sha256>] [--rps 10] [--public-key <base64>]
 *   npm run devices -- revoke van-0001
 *   npm run devices -- list
 *   npm run devices -- audit [van-0001]   who changed what (newest 50), and whether the chain still verifies
 *
 * Every change goes into the tamper-evident audit log as `cli:<your user name>`,
 * or as `--actor`.
 */
import { userInfo } from "node:os";
import { parseArgs } from "node:util";
import { createPool, listAudit, verifyAuditLog } from "@majid/db";
import { PgDeviceRegistry } from "@majid/devices";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    source: { type: "string", default: "fleet-http" },
    "external-id": { type: "string" },
    "asset-type": { type: "string", default: "vehicle" },
    pin: { type: "string" },
    rps: { type: "string" },
    "public-key": { type: "string" },
    actor: { type: "string" },
  },
});
const [command, id] = positionals;
const pool = createPool(undefined, 1);
const actor = values.actor ?? `cli:${process.env.SUDO_USER ?? userInfo().username}`;
const registry = new PgDeviceRegistry(pool, 30_000, Date.now, actor);
try {
  if (command === "add" && id) {
    const d = await registry.upsert({
      device_id: id,
      source: values.source!,
      external_id: values["external-id"] ?? id,
      asset_type: values["asset-type"]!,
      cert_fingerprint: values.pin ?? null,
      rate_limit_rps: values.rps ? Number(values.rps) : null,
      public_key: values["public-key"] ?? null,
    });
    console.log(`registered ${d.device_id} as ${d.source}:${d.external_id} (${d.asset_type})${d.public_key ? ", signed fixes only" : ""}`);
  } else if (command === "revoke" && id) {
    console.log((await registry.setStatus(id, "revoked")) ? `revoked ${id}` : `no device ${id}`);
  } else if (command === "list") {
    for (const d of await registry.list())
      console.log(
        `${d.device_id}\t${d.status}\t${d.source}:${d.external_id}\t${d.rate_limit_rps ?? "default"} rps\t${d.public_key ? "signed" : "unsigned"}`,
      );
  } else if (command === "audit") {
    for (const r of await listAudit(pool, { resourceType: "device", resourceId: id, limit: 50 })) {
      console.log(`${r.ts}\t${r.actor}\t${r.action}\t${r.resource_id}\t${r.details ? JSON.stringify(r.details) : ""}`);
    }
    const check = await verifyAuditLog(pool);
    if (check.ok) console.log(`audit chain verifies (${check.count} rows)`);
    else {
      console.error(`audit chain BROKEN at row ${check.index + 1}: ${check.reason}`);
      process.exitCode = 1;
    }
  } else {
    console.error(
      "usage: devices add <id> [--source s] [--external-id e] [--asset-type t] [--pin sha256] [--rps n] [--public-key b64] | revoke <id> | list | audit [id]  (--actor name)",
    );
    process.exitCode = 2;
  }
} finally {
  await pool.end();
}
