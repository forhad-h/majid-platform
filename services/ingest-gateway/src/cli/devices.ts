/**
 * Device registry for the mTLS gateway.
 *
 *   npm run devices -- add van-0001 --source fleet-http [--external-id van-0001] [--asset-type vehicle] [--pin <sha256>] [--rps 10] [--public-key <base64>]
 *   npm run devices -- revoke van-0001
 *   npm run devices -- list
 */
import { parseArgs } from "node:util";
import { createPool } from "@majid/db";
import { PgDeviceRegistry } from "../devices.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    source: { type: "string", default: "fleet-http" },
    "external-id": { type: "string" },
    "asset-type": { type: "string", default: "vehicle" },
    pin: { type: "string" },
    rps: { type: "string" },
    "public-key": { type: "string" },
  },
});
const [command, id] = positionals;
const pool = createPool(undefined, 1);
const registry = new PgDeviceRegistry(pool);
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
    for (const d of await registry.list()) console.log(`${d.device_id}\t${d.status}\t${d.source}:${d.external_id}\t${d.rate_limit_rps ?? "default"} rps\t${d.public_key ? "signed" : "unsigned"}`);
  } else {
    console.error("usage: devices add <id> [--source s] [--external-id e] [--asset-type t] [--pin sha256] [--rps n] [--public-key b64] | revoke <id> | list");
    process.exitCode = 2;
  }
} finally {
  await pool.end();
}
