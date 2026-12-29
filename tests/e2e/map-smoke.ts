/**
 * Browser smoke test for the live map (plans 02 and 03). Needs the slice running and
 * the map served: fresh fixes on telemetry.raw (adapter), the position cache, the
 * live gateway, the query API, and the map at MAP_URL (default :5173). Run with
 * `make e2e-map`.
 *
 * Checks that aircraft load over live push, that one can be picked and moves while
 * you watch, that a new fix reaches two open windows within a second, and that the
 * map falls back to polling when the WebSocket is refused. Screenshots go to E2E_OUT
 * (default .tmp/e2e).
 */
import { mkdir } from "node:fs/promises";
import { chromium, type Page } from "playwright";
import { encodeTelemetryMessage, Topics } from "@majid/contracts";
import { createIdempotentProducer, createKafka } from "@majid/kafka";

const url = process.env.MAP_URL ?? "http://localhost:5173/";
const out = process.env.E2E_OUT ?? ".tmp/e2e";
await mkdir(out, { recursive: true });

// SwiftShader gives headless Chromium WebGL2 without a GPU, which deck.gl needs.
const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
const pageErrors: string[] = [];
async function openMap(): Promise<Page> {
  const p = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  p.on("pageerror", (e) => pageErrors.push(e.message));
  p.on("console", (m) => {
    // The basemap host may be unreachable from CI; the map falls back on purpose.
    // A refused WebSocket is the fallback test's own doing.
    if (m.type() === "error" && !/Failed to load resource|WebSocket/.test(m.text())) pageErrors.push(m.text());
  });
  return p;
}
const page = await openMap();
const mode = (p: Page) => p.getAttribute('[data-testid="status"]', "data-mode");
const assetsShown = (p: Page) =>
  p.waitForFunction(
    () => /^[1-9]\d* assets? in this area/.test(document.querySelector('[data-testid="asset-count"]')?.textContent ?? ""),
    null,
    { timeout: 45_000 },
  );

declare global {
  interface Window {
    __majid?: { mode: () => string; has: (assetKey: string) => boolean; count: () => number; liveUser?: () => string | null };
  }
}

function fail(msg: string): never {
  throw new Error(msg);
}

try {
  await page.goto(url);
  await assetsShown(page);
  await page.waitForSelector('[data-testid="status"][data-mode="live"]', { timeout: 10_000 }).catch(() => {});
  const count = await page.textContent('[data-testid="asset-count"]');
  const status = (await page.textContent('[data-testid="status"]')) ?? "";
  console.log(`map: ${count?.trim()} | ${status.trim()}`);
  if (/Can't reach/.test(status)) fail(`query API error: ${status}`);
  if ((await mode(page)) !== "live") fail(`map is not on live push: ${status}`);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/map.png` });

  // Find aircraft by their colour in a screenshot. Some may be parked (speed 0), so
  // try them in turn until one is seen moving.
  const png = (await page.screenshot()).toString("base64");
  const hits = await page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    const found: { x: number; y: number }[] = [];
    // Skip the status panel (top left), the details panel (top right) and the map
    // controls (bottom right).
    for (let y = 170; y < c.height - 100; y++) {
      for (let x = 0; x < c.width - (y < 300 ? 300 : 60); x++) {
        const i = (y * c.width + x) * 4;
        const blue = d[i]! < 40 && d[i + 1]! > 90 && d[i + 1]! < 130 && d[i + 2]! > 230;
        if (blue && found.every((f) => Math.hypot(f.x - x, f.y - y) > 30)) found.push({ x, y });
      }
    }
    return found;
  }, png);
  if (hits.length === 0) fail("no aircraft drawn on the map");
  console.log(`found ${hits.length} aircraft on screen`);

  const details = page.locator('[data-testid="asset-details"]');
  const position = () => details.locator("dt:text-is('Position') + dd").textContent();
  let moved = false;
  for (const hit of hits.slice(0, 8)) {
    await page.mouse.click(hit.x + 1, hit.y + 1);
    if (!(await details.isVisible().catch(() => false))) {
      await details.waitFor({ timeout: 2_000 }).catch(() => {});
      if (!(await details.isVisible())) continue;
    }
    const name = await details.locator("h2").textContent();
    const before = await position();
    await page.waitForTimeout(3_000);
    const after = await position();
    console.log(`selected ${name}: ${before} -> ${after}`);
    if (before !== after) {
      moved = true;
      break;
    }
  }
  if (!moved) fail("no selected aircraft moved");
  await page.screenshot({ path: `${out}/selected.png` });

  // Plan 03's demo: a fix reaches two open windows within a second.
  const second = await openMap();
  await second.goto(url);
  await second.waitForSelector('[data-testid="status"][data-mode="live"]', { timeout: 20_000 });
  const kafka = createKafka("e2e-map");
  const producer = createIdempotentProducer(kafka);
  await producer.connect();
  try {
    const id = `e2e${Date.now().toString(36)}`;
    const key = `e2e:${id}`;
    const t0 = Date.now();
    await producer.send({
      topic: Topics.TelemetryRaw,
      messages: [
        {
          key,
          value: encodeTelemetryMessage({
            schema_version: 1,
            event_id: key,
            source: "e2e",
            external_id: id,
            asset_type: "vehicle",
            callsign: "E2E",
            ts: new Date().toISOString(),
            lat: 46.8,
            lon: 8.2,
            speed_mps: 15,
            heading_deg: 0,
          }),
        },
      ],
    });
    const arrived = (p: Page) => p.waitForFunction((k) => window.__majid?.has(k) === true, key, { timeout: 10_000, polling: 20 }).then(() => Date.now() - t0);
    const [a, b] = await Promise.all([arrived(page), arrived(second)]);
    console.log(`new fix reached window 1 in ${a} ms and window 2 in ${b} ms`);
    if (Math.max(a, b) > 1000) fail(`a fix took ${Math.max(a, b)} ms to reach both windows (target: under 1 s)`);
  } finally {
    await producer.disconnect();
  }
  await second.close();

  // With the WebSocket refused, the map polls the query API instead.
  const fallback = await openMap();
  await fallback.routeWebSocket(/\/live/, (ws) => ws.close());
  await fallback.goto(url);
  await assetsShown(fallback);
  await fallback.waitForSelector('[data-testid="status"][data-mode="polling"]', { timeout: 10_000 });
  console.log(`fallback: ${(await fallback.textContent('[data-testid="status"]'))?.trim()}`);
  await fallback.screenshot({ path: `${out}/fallback.png` });
  await fallback.close();

  if (pageErrors.length > 0) fail(`page errors:\n${pageErrors.join("\n")}`);
  console.log("map smoke test passed");
} finally {
  await browser.close();
}
