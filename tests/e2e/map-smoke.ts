/**
 * Browser smoke test for the live map (plan 02). Needs the slice running and the
 * map served: TimescaleDB with fresh fixes (writer + adapter), the query API, and
 * the map at MAP_URL (default: `vite preview` on :4173). Run with `make e2e-map`.
 *
 * Checks that aircraft load, that one can be picked on the map, and that its
 * position moves while you watch. Screenshots go to E2E_OUT (default .tmp/e2e).
 */
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";

const url = process.env.MAP_URL ?? "http://localhost:5173/";
const out = process.env.E2E_OUT ?? ".tmp/e2e";
await mkdir(out, { recursive: true });

// SwiftShader gives headless Chromium WebGL2 without a GPU, which deck.gl needs.
const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const pageErrors: string[] = [];
page.on("pageerror", (e) => pageErrors.push(e.message));
page.on("console", (m) => {
  // The basemap host may be unreachable from CI; the map falls back on purpose.
  if (m.type() === "error" && !/Failed to load resource/.test(m.text())) pageErrors.push(m.text());
});

function fail(msg: string): never {
  throw new Error(msg);
}

try {
  await page.goto(url);
  await page.waitForFunction(
    () => /^[1-9]\d* assets? in this area/.test(document.querySelector('[data-testid="asset-count"]')?.textContent ?? ""),
    null,
    { timeout: 45_000 },
  );
  await page.waitForFunction(() => /^Updated/.test(document.querySelector('[data-testid="status"]')?.textContent ?? ""), null, {
    timeout: 10_000,
  }).catch(() => {});
  const count = await page.textContent('[data-testid="asset-count"]');
  const status = (await page.textContent('[data-testid="status"]')) ?? "";
  console.log(`map: ${count?.trim()} | ${status.trim()}`);
  if (/Can't reach/.test(status)) fail(`query API error: ${status}`);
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
  if (pageErrors.length > 0) fail(`page errors:\n${pageErrors.join("\n")}`);
  console.log("map smoke test passed");
} finally {
  await browser.close();
}
