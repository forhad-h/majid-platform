/**
 * Plan 06 demo check: with EMQX, the MQTT bridge and the fleet simulator running
 * (`make dev-mqtt-bridge`, `make dev-fleet-sim`), every simulated van reaches the
 * query API and shows on the map next to the aircraft. Needs the query API
 * (QUERY_API_URL, default :8090) and the map (MAP_URL, default :5173). Writes a
 * screenshot to E2E_OUT (default .tmp/e2e).
 */
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";

const api = process.env.QUERY_API_URL ?? "http://localhost:8090";
const mapUrl = process.env.MAP_URL ?? "http://localhost:5173/";
const out = process.env.E2E_OUT ?? ".tmp/e2e";
const source = process.env.MQTT_BRIDGE_SOURCE ?? "fleet-mqtt";
const expected = Number(process.env.FLEET_SIZE ?? 1000);
await mkdir(out, { recursive: true });

async function latest(query: string): Promise<{ count: number; assets: { asset_type: string; source: string }[] }> {
  const res = await fetch(`${api}/v1/assets/latest?${query}`);
  if (!res.ok) throw new Error(`query API ${res.status}: ${await res.text()}`);
  return (await res.json()) as { count: number; assets: { asset_type: string; source: string }[] };
}

const deadline = Date.now() + 90_000;
let vans = 0;
while (Date.now() < deadline) {
  vans = (await latest(`source=${source}&limit=5000&max_age=60`)).count;
  if (vans >= expected) break;
  await new Promise((r) => setTimeout(r, 1000));
}
if (vans < expected) throw new Error(`only ${vans} of ${expected} simulated vans reached the query API`);
const all = await latest("limit=5000&max_age=900");
const aircraft = all.assets.filter((a) => a.asset_type === "aircraft").length;
console.log(`query API: ${vans} vans from ${source}, ${aircraft} aircraft`);

const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(mapUrl);
  const shown = await page.waitForFunction(
    (min) => {
      const m = /^(\d[\d,]*) assets? in this area/.exec(document.querySelector('[data-testid="asset-count"]')?.textContent ?? "");
      const n = m ? Number(m[1]!.replace(/,/g, "")) : 0;
      return n >= min ? n : false;
    },
    expected,
    { timeout: 45_000 },
  );
  console.log(`map: ${await shown.jsonValue()} assets in view`);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/fleet.png` });
} finally {
  await browser.close();
}
