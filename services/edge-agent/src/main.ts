/**
 * The edge agent for one vehicle (plan 11). Records a signed fix every
 * EDGE_INTERVAL_MS into its buffer and uploads the backlog to the mTLS gateway
 * every EDGE_UPLOAD_MS, oldest first. Keeps recording while the gateway is
 * unreachable and catches up when it is back.
 *
 *   EDGE_DEVICE_ID=van-0001 EDGE_SIGNING_KEY_FILE=.tmp/pki/devices/van-0001.ed25519 npm run dev:edge-agent
 */
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { pino } from "pino";
import { importSigningKey } from "bayt-al-hikma/signing";
import { EdgeAgent } from "./agent.ts";
import { FixBuffer } from "./buffer.ts";
import { httpsSender } from "./transport.ts";
import { Uploader } from "./uploader.ts";

const log = pino({ name: "edge-agent" });
const env = process.env;
const deviceId = env.EDGE_DEVICE_ID ?? "van-0001";
const pki = env.GATEWAY_TLS_DIR ?? ".tmp/pki";
const bufferPath = env.EDGE_BUFFER ?? `.tmp/edge/${deviceId}.sqlite`;
mkdirSync(dirname(bufferPath), { recursive: true });

const buffer = new FixBuffer(bufferPath);
const key = await importSigningKey(readFileSync(env.EDGE_SIGNING_KEY_FILE ?? `${pki}/devices/${deviceId}.ed25519`, "utf8").trim());
const agent = new EdgeAgent(
  { deviceId, source: env.EDGE_SOURCE ?? "fleet-http", externalId: env.EDGE_EXTERNAL_ID ?? deviceId, assetType: "vehicle" },
  key,
  buffer,
);
const uploader = new Uploader(
  buffer,
  httpsSender({
    url: env.EDGE_GATEWAY_URL ?? "https://localhost:8080/v1/telemetry",
    ca: readFileSync(`${pki}/device-ca.crt`),
    cert: readFileSync(`${pki}/devices/${deviceId}.crt`),
    key: readFileSync(`${pki}/devices/${deviceId}.key`),
  }),
  deviceId,
  Number(env.EDGE_BATCH ?? 500),
  log,
);

const intervalMs = Number(env.EDGE_INTERVAL_MS ?? 1000);
const uploadMs = Number(env.EDGE_UPLOAD_MS ?? 2000);
log.info({ deviceId, bufferPath, pending: buffer.pending(), intervalMs, uploadMs }, "edge agent started");

const rec = setInterval(() => void agent.record(Date.now()).catch((err) => log.error({ err: String(err) }, "record failed")), intervalMs);
let uploading = false;
const up = setInterval(() => {
  if (uploading) return;
  uploading = true;
  buffer.prune();
  void uploader
    .flush()
    .catch((err) => log.error({ err: String(err) }, "upload error"))
    .finally(() => (uploading = false));
}, uploadMs);
const stats = setInterval(() => log.info({ recorded: agent.recorded, pending: buffer.pending(), dropped: buffer.dropped, ...uploader.stats }, "progress"), 15_000);

function stop() {
  clearInterval(rec);
  clearInterval(up);
  clearInterval(stats);
  buffer.close();
  process.exit(0);
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
