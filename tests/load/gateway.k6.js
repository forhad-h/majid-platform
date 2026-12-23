// Plan 07: load on the ingest gateway (POST /v1/telemetry) with k6.
//
//   docker run --rm --network host -v "$PWD/tests/load:/load" grafana/k6 run /load/gateway.k6.js
//
// Each virtual user posts batches of BATCH fixes (default 100) for its own assets,
// with an Idempotency-Key per request, for DURATION (default 30s) at VUS users.
// Thresholds: under 1% failed requests and p99 under 500 ms.
import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

const URL = __ENV.GATEWAY_URL || "http://localhost:8080/v1/telemetry";
const BATCH = Number(__ENV.BATCH || 100);
const ASSETS_PER_VU = Number(__ENV.ASSETS_PER_VU || 500);
const SOURCE = __ENV.LOAD_SOURCE || `k6-${Date.now().toString(36)}`;
const events = new Counter("telemetry_events");

export const options = {
  vus: Number(__ENV.VUS || 16),
  duration: __ENV.DURATION || "30s",
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(99)<500"],
  },
  summaryTrendStats: ["avg", "p(50)", "p(95)", "p(99)", "max"],
};

let n = 0;
export default function () {
  const now = Date.now();
  const fixes = [];
  for (let k = 0; k < BATCH; k++) {
    const a = (n * BATCH + k) % ASSETS_PER_VU;
    fixes.push({
      source: SOURCE,
      external_id: `vu${__VU}-a${a}`,
      asset_type: "vehicle",
      // One fix per asset per batch, a millisecond apart per round, so none collide.
      ts: new Date(now + Math.floor((n * BATCH + k) / ASSETS_PER_VU)).toISOString(),
      lat: 47 + (a % 100) / 100,
      lon: 8 + Math.floor(a / 100) / 100,
      speed_mps: 10,
      heading_deg: 90,
    });
  }
  n += 1;
  const res = http.post(URL, JSON.stringify({ events: fixes }), {
    headers: { "content-type": "application/json", "idempotency-key": `${SOURCE}-${__VU}-${n}` },
  });
  if (check(res, { accepted: (r) => r.status === 202 })) events.add(BATCH);
}
