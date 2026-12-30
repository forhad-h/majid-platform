import { flushLogs, serviceLogger } from "@majid/telemetry";
/**
 * The edge agent for one vehicle (plan 11). Records a signed fix every
 * EDGE_INTERVAL_MS into its buffer and uploads the backlog to the mTLS gateway
 * every EDGE_UPLOAD_MS, oldest first. Keeps recording while the gateway is
 * unreachable and catches up when it is back.
 *
 * It also keeps the asset's state (plan 12) as an Automerge document: it marks the
 * van moving or stopped from its own fixes, offline too, and syncs the document
 * with the gateway every EDGE_SYNC_MS.
 *
 *   EDGE_DEVICE_ID=van-0001 EDGE_SIGNING_KEY_FILE=.tmp/pki/devices/van-0001.ed25519 npm run dev:edge-agent
 */
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { importSigningKey } from "bayt-al-hikma/signing";
import { EdgeAgent } from "./agent.ts";
import { FixBuffer } from "./buffer.ts";
import { EdgeAssetState } from "./state.ts";
import { failoverSender, failoverSyncSender, gatewayPool, httpsSender, httpsSyncSender } from "./transport.ts";
import { Uploader } from "./uploader.ts";

const log = serviceLogger("edge-agent");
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
const tls = {
  ca: readFileSync(`${pki}/device-ca.crt`),
  cert: readFileSync(`${pki}/devices/${deviceId}.crt`),
  key: readFileSync(`${pki}/devices/${deviceId}.key`),
};
// EDGE_GATEWAY_URLS (plan 16): regional gateways in order of preference,
// `eu=https://eu.example:8080/v1/telemetry,us=https://...`; the agent fails over
// between them. Otherwise it talks to the one gateway at EDGE_GATEWAY_URL.
const pool = env.EDGE_GATEWAY_URLS
  ? gatewayPool({
      urls: env.EDGE_GATEWAY_URLS,
      tls,
      intervalMs: Number(env.EDGE_HEALTH_MS ?? 2000),
      onSwitch: (e) => log.warn({ from: e.from?.name, to: e.to.name, reason: e.reason, detail: e.detail }, `gateway ${e.reason} to ${e.to.name}`),
    }).start()
  : undefined;
const gatewayUrl = new URL(env.EDGE_GATEWAY_URL ?? "https://localhost:8080/v1/telemetry");
const uploader = new Uploader(
  buffer,
  pool ? failoverSender(pool, tls) : httpsSender({ url: gatewayUrl.toString(), ...tls }),
  deviceId,
  Number(env.EDGE_BATCH ?? 500),
  log,
);

const state = new EdgeAssetState(bufferPath, deviceId);
const syncSend = pool ? failoverSyncSender(pool, tls) : httpsSyncSender({ url: new URL("/v1/edge/sync", gatewayUrl).toString(), ...tls });

const intervalMs = Number(env.EDGE_INTERVAL_MS ?? 1000);
const uploadMs = Number(env.EDGE_UPLOAD_MS ?? 2000);
log.info({ deviceId, bufferPath, pending: buffer.pending(), intervalMs, uploadMs, regions: pool?.status().map((r) => r.name) }, "edge agent started");

const rec = setInterval(
  () =>
    void agent
      .record(Date.now())
      .then((fix) => {
        const status = (fix.speed_mps ?? 0) > 0.5 ? "moving" : "stopped";
        if (state.state.status !== status) state.update((d) => void (d.status = status));
      })
      .catch((err) => log.error({ err: String(err) }, "record failed")),
  intervalMs,
);
const sync = setInterval(
  () => void state.sync(syncSend).then((ok) => ok || log.warn("state sync failed, will retry")),
  Number(env.EDGE_SYNC_MS ?? 10_000),
);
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
const stats = setInterval(() => log.info({ recorded: agent.recorded, pending: buffer.pending(), dropped: buffer.dropped, ...uploader.stats, region: pool?.current().name }, "progress"), 15_000);

async function stop() {
  clearInterval(rec);
  clearInterval(up);
  clearInterval(stats);
  clearInterval(sync);
  pool?.stop();
  buffer.close();
  state.close();
  await flushLogs();
  process.exit(0);
}
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
