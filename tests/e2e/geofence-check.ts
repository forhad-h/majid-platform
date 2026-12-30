/**
 * Plan 09 demo check: draw a geofence on the map, and an alert fires when an asset
 * enters it. Needs the alert engine, the query API, the map (MAP_URL, default
 * :5173) and moving assets in the starting view (the fleet simulator's vans around
 * Zurich). Draws a square around the middle of the view with the draw tool, saves
 * it, then waits for "entered <that geofence>" in the alerts panel. Removes the
 * geofence afterwards. Writes a screenshot to E2E_OUT (default .tmp/e2e).
 *
 * With SIGN_IN_USER and SIGN_IN_PASSWORD (a demo account of the dev Keycloak,
 * `make auth-up`), it first signs in through the map's Sign in button and the
 * provider's login page, as a dispatcher would, and then checks that the audit
 * log names that user, verified, as the geofence's creator. The query API should
 * then run with QUERY_API_AUTH=writes, and the map with VITE_OIDC_ISSUER.
 */
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { createPool, listAudit } from "@majid/db";

const api = process.env.QUERY_API_URL ?? "http://localhost:8090";
const mapUrl = process.env.MAP_URL ?? "http://localhost:5173/";
const out = process.env.E2E_OUT ?? ".tmp/e2e";
const signInUser = process.env.SIGN_IN_USER;
const signInPassword = process.env.SIGN_IN_PASSWORD;
const issuer = process.env.OIDC_ISSUER ?? "http://localhost:8180/realms/majid";

/** A token for cleaning up, from the dev realm's password-grant client (development only). */
async function devToken(): Promise<Record<string, string>> {
  if (!signInUser || !signInPassword) return {};
  const res = await fetch(`${issuer}/protocol/openid-connect/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "password", client_id: "majid-dev-cli", username: signInUser, password: signInPassword }),
  });
  if (!res.ok) throw new Error(`dev token: ${res.status}`);
  return { authorization: `Bearer ${((await res.json()) as { access_token: string }).access_token}` };
}
await mkdir(out, { recursive: true });

const before = new Set(((await (await fetch(`${api}/v1/geofences`)).json()) as { geofences: { id: string }[] }).geofences.map((g) => g.id));
const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
let createdId: string | null = null;
let editedAsset: string | null = null;
let acknowledgedAlert: string | null = null;
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(mapUrl);
  if (signInUser && signInPassword) {
    // Drawing needs a signed-in dispatcher: the map offers to sign in instead.
    await page.click('[data-testid="sign-in-to-draw"]', { timeout: 45_000 });
    await page.waitForSelector("#username", { timeout: 30_000 });
    await page.fill("#username", signInUser);
    await page.fill("#password", signInPassword);
    await page.click("#kc-login");
    await page.waitForSelector('[data-testid="session-name"]', { timeout: 30_000 });
    console.log(`signed in on the map as ${await page.textContent('[data-testid="session-name"]')}`);
    // The map hands its token to the live feed too, which then knows who is watching.
    await page.waitForFunction((u) => window.__majid?.liveUser?.() === u, signInUser, { timeout: 15_000 });
    console.log(`live feed: signed in as ${signInUser}`);
  }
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

  // The dispatcher acknowledges an alert for that geofence and edits a vehicle's
  // dispatch state from the map. The map lists the newest 8 alerts and vans keep
  // crossing the fence, so an item may leave the list between finding and clicking
  // it: each step takes whichever item for this fence is on screen, and retries.
  const mineItems = page.locator('[data-testid="alerts"] li', { hasText: `entered ${mine.name}` });
  // Read the alert from the database: with a thousand vans crossing the fence it can
  // fall out of any recent-alerts page before the check runs.
  const alertAssetKey = async (id: string) => {
    const pool = createPool(undefined, 1);
    try {
      const r = await pool.query<{ asset_key: string; acknowledged_at: Date | null }>("SELECT asset_key, acknowledged_at FROM alerts WHERE id = $1", [id]);
      return r.rows[0] ?? null;
    } finally {
      await pool.end();
    }
  };
  async function clickFirst(testId: string): Promise<string> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const item = mineItems.filter({ has: page.locator(`[data-testid="${testId}"]`) }).first();
      const id = await item.getAttribute("data-alert-id", { timeout: 15_000 });
      try {
        await page.locator(`[data-alert-id="${id}"] [data-testid="${testId}"]`).click({ timeout: 2_000 });
        return id!;
      } catch {
        // gone from the list before the click; take the next one
      }
    }
    throw new Error(`no ${testId} button stayed on the map long enough to click`);
  }
  // An alert of this geofence acknowledged since `since`, by anyone (only this check acknowledges here).
  const acknowledgedSince = async (since: Date) => {
    const pool = createPool(undefined, 1);
    try {
      const r = await pool.query<{ id: string }>(
        "SELECT id FROM alerts WHERE geofence_id = $1 AND acknowledged_at >= $2 ORDER BY acknowledged_at LIMIT 1",
        [mine.id, since],
      );
      return r.rows[0]?.id ?? null;
    } finally {
      await pool.end();
    }
  };
  // New alerts keep arriving at the top of the list, so the row under the pointer can
  // change between finding the button and the click landing: the click may
  // acknowledge a neighbouring alert of this fence, or none. So check for any alert of
  // this fence acknowledged since the click, and click again if none was.
  let acknowledged: string | null = null;
  for (let attempt = 0; attempt < 3 && !acknowledged; attempt++) {
    const since = new Date(Date.now() - 2_000);
    const clicked = await clickFirst("acknowledge-alert");
    const deadline = Date.now() + 10_000;
    while (!(acknowledged = await acknowledgedSince(since)) && Date.now() < deadline) {
      const shown = await page.locator('[data-testid="alerts"] .status.error').textContent().catch(() => null);
      if (shown) throw new Error(`acknowledging failed on the map: ${shown}`);
      await page.waitForTimeout(250);
    }
    if (!acknowledged) console.log(`clicked Acknowledge on ${clicked}, but no alert of this fence was acknowledged; clicking again`);
  }
  if (!acknowledged) throw new Error("no alert of this geofence was acknowledged after three clicks");
  console.log(`acknowledged the alert ${acknowledged} on the map`);
  const openedId = await clickFirst("alert-asset");
  const assetKey = (await alertAssetKey(openedId))?.asset_key ?? null;
  await page.waitForSelector('[data-testid="dispatch-status-input"]', { timeout: 15_000 });
  const note = `checked by e2e ${Date.now().toString(36)}`;
  await page.selectOption('[data-testid="dispatch-status-input"]', "loading");
  await page.fill('[data-testid="dispatch-note-input"]', note);
  await page.click('[data-testid="dispatch-save"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="dispatch-status"]')?.textContent === "loading", null, { timeout: 15_000 });
  console.log(`set ${assetKey} to loading with a note from the map`);
  editedAsset = assetKey;
  acknowledgedAlert = acknowledged;
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/geofence.png` });

  if (signInUser) {
    const pool = createPool(undefined, 1);
    try {
      const [created] = await listAudit(pool, { resourceType: "geofence", resourceId: mine.id });
      if (created?.actor !== `user:${signInUser}` || created.details?.actor_verified !== true) {
        throw new Error(`audit log has ${created?.actor ?? "nothing"} (verified: ${String(created?.details?.actor_verified)}) for the drawn geofence`);
      }
      console.log(`audit log: geofence.created by ${created.actor} (${String(created.details?.actor_name)}), verified`);
      for (const [type, id, action] of [
        ["alert", acknowledgedAlert, "alert.acknowledged"],
        ["asset_state", editedAsset, "asset_state.edited"],
      ] as const) {
        const rows = await listAudit(pool, { resourceType: type, resourceId: id! });
        const row = rows.filter((r) => r.action === action).at(-1);
        if (row?.actor !== `user:${signInUser}` || row.details?.actor_verified !== true) {
          throw new Error(`audit log has ${row?.actor ?? "nothing"} for ${action} on ${id}`);
        }
        console.log(`audit log: ${action} by ${row.actor}, verified`);
      }
    } finally {
      await pool.end();
    }
  }
} finally {
  await browser.close();
  if (createdId) {
    const res = await fetch(`${api}/v1/geofences/${createdId}`, { method: "DELETE", headers: await devToken() });
    if (!res.ok) console.error(`could not remove the drawn geofence: ${res.status}`);
  }
}
