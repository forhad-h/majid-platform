/**
 * Checks one OpenObserve alert end to end against the shared telemetry stack
 * (`make up obs-up`): imports infra/observability/alerts, makes TimescaleDB log
 * an ERROR line (a query on a table that doesn't exist), and waits for OpenObserve's
 * scheduled evaluation to notify the "majid-database-errors" webhook here.
 * The import's --fire option checks that every alert can notify; this checks that
 * a rule actually fires on what the platform logs.
 */
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";

const PORT = Number(process.env.OBS_ALERT_RECEIVER_PORT ?? 9099);
const TIMEOUT_MS = Number(process.env.OBS_ALERT_CHECK_TIMEOUT_MS ?? 240_000);
const ALERT = "majid-database-errors";
const env = {
  ...process.env,
  OPENOBSERVE_USER: process.env.OPENOBSERVE_USER ?? "admin@majid.local",
  OPENOBSERVE_PASSWORD: process.env.OPENOBSERVE_PASSWORD ?? "Majid-dev-2026!",
  OBS_ALERT_DESTINATION: process.env.OBS_ALERT_DESTINATION ?? "majid-alerts",
};

let fired: string | null = null;
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (body.includes(ALERT) && !body.includes("[TEST]")) fired = body;
    res.end("ok");
  });
}).listen(PORT, "0.0.0.0");

// A fresh import resets the alert's schedule and silence.
execFileSync("node", ["node_modules/bayt-al-hikma/infra/observability/alerts.mjs", "infra/observability/alerts"], { env, stdio: "inherit" });
const marker = `majid_alert_check_${Date.now().toString(36)}`;
try {
  execFileSync(
    "docker",
    ["compose", "-f", "infra/compose/docker-compose.yml", "-f", "infra/compose/docker-compose.observability.yml", "exec", "-T", "timescaledb", "psql", "-U", "majid", "-d", "majid", "-c", `SELECT * FROM ${marker}`],
    { stdio: "pipe" },
  );
} catch {
  // Expected: the table doesn't exist, so TimescaleDB logs an ERROR line.
}
console.log(`obs alert check: TimescaleDB logged an error (${marker}); waiting for "${ALERT}"`);

const deadline = Date.now() + TIMEOUT_MS;
while (!fired && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1000));
server.close();
if (!fired) {
  console.error(`obs alert check: FAIL: "${ALERT}" never notified within ${TIMEOUT_MS / 1000} s`);
  process.exit(1);
}
console.log(`obs alert check: ok: "${ALERT}" fired: ${(fired as string).slice(0, 300)}`);
