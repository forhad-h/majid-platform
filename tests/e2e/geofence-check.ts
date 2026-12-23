/**
 * Plan 09 demo check: draw a geofence on the map, and an alert fires when an asset
 * enters it. Needs the alert engine, the query API, the map (MAP_URL, default
 * :5173) and moving assets in the starting view (the fleet simulator's vans around
 * Zurich). Draws a square around the middle of the view with the draw tool, saves
 * it, then waits for "entered <that geofence>" in the alerts panel. Removes the
 * geofence afterwards. Writes a screenshot to E2E_OUT (default .tmp/e2e).
 */
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";

const api = process.env.QUERY_API_URL ?? "http://localhost:8090";
const mapUrl = process.env.MAP_URL ?? "http://localhost:5173/";
const out = process.env.E2E_OUT ?? ".tmp/e2e";
await mkdir(out, { recursive: true });

const before = new Set(((await (await fetch(`${api}/v1/geofences`)).json()) as { geofences: { id: string }[] }).geofences.map((g) => g.id));
const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
let createdId: string | null = null;
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(mapUrl);
  await page.waitForSelector('[data-testid="draw-geofence"]', { timeout: 45_000 });
  // Let the map finish loading before clicking on it.
  await page.waitForFunction(() => (window.__majid?.count() ?? 0) > 0, null, { timeout: 45_000 });
  await page.click('[data-testid="draw-geofence"]');
  // A square of 300 px around the centre: about 4.6° by 3° at the starting zoom, holding Zurich.
  for (const [x, y] of [[490, 250], [790, 250], [790, 550], [490, 550]] as const) {
    await page.mouse.click(x, y);
    await page.waitForTimeout(150);
  }
  await page.click('[data-testid="save-geofence"]');
  await page.waitForFunction(() => /^[1-9]\d* geofences/.test(document.querySelector('[data-testid="geofence-count"]')?.textContent ?? ""), null, { timeout: 15_000 });

  const after = ((await (await fetch(`${api}/v1/geofences`)).json()) as { geofences: { id: string; name: string }[] }).geofences;
  const mine = after.find((g) => !before.has(g.id));
  if (!mine) throw new Error("the drawn geofence was not saved");
  createdId = mine.id;
  console.log(`drew and saved "${mine.name}" (${mine.id})`);

  const line = await page.waitForFunction(
    (name) => Array.from(document.querySelectorAll('[data-testid="alerts"] li')).map((li) => li.textContent ?? "").find((t) => t.includes(`entered ${name}`)) ?? false,
    mine.name,
    { timeout: 45_000 },
  );
  console.log(`alert on the map: ${await line.jsonValue()}`);
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/geofence.png` });
} finally {
  await browser.close();
  if (createdId) await fetch(`${api}/v1/geofences/${createdId}`, { method: "DELETE" });
}
