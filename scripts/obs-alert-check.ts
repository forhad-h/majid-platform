/**
 * Checks two OpenObserve alerts end to end against the shared telemetry stack
 * (`make up obs-up`): imports infra/observability/alerts, makes TimescaleDB log
 * an ERROR line (a query on a table that doesn't exist) and a service log ERROR
 * lines through the services' own logger (shipped as OTLP logs), and waits for
 * OpenObserve's scheduled evaluation to notify "majid-database-errors" and
 * "majid-app-errors" here.
 * The import's --fire option checks that every alert can notify; this checks that
 * a rule actually fires on what the platform logs.
 */
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { flushLogs, serviceLogger } from "@majid/telemetry";

const PORT = Number(process.env.OBS_ALERT_RECEIVER_PORT ?? 9099);
const TIMEOUT_MS = Number(process.env.OBS_ALERT_CHECK_TIMEOUT_MS ?? 240_000);
const ALERTS = ["majid-database-errors", "majid-app-errors"];
const env = {
  ...process.env,
  OPENOBSERVE_USER: process.env.OPENOBSERVE_USER ?? "admin@majid.local",
  OPENOBSERVE_PASSWORD: process.env.OPENOBSERVE_PASSWORD ?? "Majid-dev-2026!",
  OBS_ALERT_DESTINATION: process.env.OBS_ALERT_DESTINATION ?? "majid-alerts",
};

const fired = new Map<string, string>();
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    for (const a of ALERTS) if (body.includes(a) && !body.includes("[TEST]") && !fired.has(a)) fired.set(a, body);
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
console.log(`obs alert check: TimescaleDB logged an error (${marker})`);

// A service's own ERROR lines, as every service now logs: stdout and OTLP logs.
const log = serviceLogger("alert-check", { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://localhost:4318" });
for (let i = 0; i < 6; i++) log.error({ marker, attempt: i }, "alert check: a deliberate error line");
await flushLogs();
console.log(`obs alert check: majid-alert-check logged 6 ERROR lines; waiting for ${ALERTS.map((a) => `"${a}"`).join(" and ")}`);

const deadline = Date.now() + TIMEOUT_MS;
while (fired.size < ALERTS.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1000));
server.close();
const missing = ALERTS.filter((a) => !fired.has(a));
if (missing.length > 0) {
  console.error(`obs alert check: FAIL: ${missing.map((a) => `"${a}"`).join(", ")} never notified within ${TIMEOUT_MS / 1000} s`);
  process.exit(1);
}
for (const [a, body] of fired) console.log(`obs alert check: ok: "${a}" fired: ${body.slice(0, 300)}`);
