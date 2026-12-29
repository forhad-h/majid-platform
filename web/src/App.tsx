import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { MapboxOverlay, type MapboxOverlayProps } from "@deck.gl/mapbox";
import type { PickingInfo } from "@deck.gl/core";
import { Map, NavigationControl, useControl, type MapEvent, type ViewStateChangeEvent } from "react-map-gl/maplibre";
import "maplibre-gl/dist/maplibre-gl.css";
import type { AssetPosition, ViewBox } from "./api.ts";
import { config } from "./config.ts";
import { assetLabel, formatAge, formatAltitude, formatCoord, formatHeading, formatSpeed } from "./format.ts";
import { LEGEND } from "./icons.ts";
import { assetLayers } from "./layers.ts";
import { acknowledgeAlert, alertLine, createGeofence, fetchAlerts, fetchGeofences, geofenceLayers, ringFromClicks, type Alert, type Geofence } from "./geofences.ts";
import { editAssetState, editFrom, fetchAssetState, STATUSES, type StoredAssetState } from "./assetState.ts";
import { LiveFeed, resolveLiveUrl, type FeedState } from "./live.ts";
import { resolveMapStyle, type ResolvedStyle } from "./mapStyle.ts";
import { ageSeconds, drawPosition } from "./motion.ts";
import { viewBoxFromBounds } from "./viewport.ts";
import { accessToken, auth, authHeaders, currentPath, useSession } from "./auth.ts";

function DeckOverlay(props: MapboxOverlayProps) {
  const overlay = useControl<MapboxOverlay>(() => new MapboxOverlay(props));
  overlay.setProps(props);
  return null;
}

/** Re-renders every `ms` so dead-reckoned positions and ages keep moving between polls. */
function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

declare global {
  interface Window {
    /** Read-only handle for the browser smoke test and for debugging in the console. */
    __majid?: { mode: () => string; has: (assetKey: string) => boolean; count: () => number; liveUser: () => string | null };
  }
}

/** One feed for the page: WebSocket push with a polling fallback (live.ts). */
function useLiveFeed(viewBox: ViewBox | null | undefined, enabled: boolean): FeedState {
  const [feed] = useState(
    () =>
      new LiveFeed({
        liveUrl: config.liveUrl ? resolveLiveUrl(config.liveUrl, window.location.href) : null,
        apiBase: config.apiBase,
        pollMs: config.pollMs,
        maxAgeSeconds: config.maxAgeSeconds,
        token: accessToken,
      }),
  );
  // Signing in or out, or a renewed token, reaches the feed at once.
  useEffect(() => auth?.subscribe(() => feed.renewSignIn()), [feed]);
  useEffect(() => {
    if (!enabled) return;
    feed.start();
    window.__majid = { mode: () => feed.getState().mode, has: (k) => feed.has(k), count: () => feed.getState().assets.length, liveUser: () => feed.signedInAs };
    return () => feed.stop();
  }, [feed, enabled]);
  useEffect(() => {
    if (viewBox !== undefined) feed.setView(viewBox);
  }, [feed, viewBox]);
  return useSyncExternalStore(feed.subscribe, feed.getState);
}

/** Geofences (every 10 s) and recent alerts (every 3 s) from the query API. */
function useGeofencesAndAlerts(enabled: boolean) {
  const [geofences, setGeofences] = useState<Geofence[]>([]);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    const loadFences = () =>
      authHeaders()
        .then((h) => fetchGeofences(config.apiBase, undefined, h))
        .then((g) => !stop && setGeofences(g))
        .catch(() => undefined);
    const loadAlerts = () =>
      authHeaders()
        .then((h) => fetchAlerts(config.apiBase, 8, undefined, h))
        .then((a) => !stop && setAlerts(a))
        .catch(() => undefined);
    void loadFences();
    void loadAlerts();
    const f = setInterval(loadFences, 10_000);
    const a = setInterval(loadAlerts, 3_000);
    return () => {
      stop = true;
      clearInterval(f);
      clearInterval(a);
    };
  }, [enabled, tick]);
  return { geofences, alerts, reload: () => setTick((t) => t + 1) };
}

function statusText(s: FeedState, updatedAgo: number | null): string {
  const every = `${Math.round(config.pollMs / 1000)} s`;
  const updated = updatedAgo === null ? "waiting for data" : `updated ${formatAge(updatedAgo)}`;
  if (s.mode === "polling" && s.error) return `Can't reach the query API: ${s.error}`;
  switch (s.mode) {
    case "connecting":
      return "Connecting to live updates…";
    case "live":
      return `Live · ${updated}`;
    case "polling":
      return s.pushEnabled
        ? `Live updates unavailable, refreshing every ${every} · ${updated}`
        : `Refreshing every ${every} · ${updated}`;
  }
}

export function App() {
  const [style, setStyle] = useState<ResolvedStyle | null>(null);
  // undefined until the map has loaded and reported its bounds; null means the whole world.
  const [viewBox, setViewBox] = useState<ViewBox | null | undefined>(undefined);
  const [zoom, setZoom] = useState(config.initialView.zoom);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const now = useNow(1000);
  const session = useSession();
  // With sign-in on, only a signed-in user may draw, acknowledge or edit (the query API checks the role).
  const mayDraw = !session.enabled || session.status === "signed-in";
  const [alertError, setAlertError] = useState<string | null>(null);

  useEffect(() => {
    void resolveMapStyle(config.mapStyleUrl).then(setStyle);
  }, []);

  const feed = useLiveFeed(viewBox, style !== null);
  const { geofences, alerts, reload } = useGeofencesAndAlerts(style !== null);
  // Draw tool: null when not drawing, else the points clicked so far.
  const [draft, setDraft] = useState<[number, number][] | null>(null);
  const [drawError, setDrawError] = useState<string | null>(null);
  const { assets, skewMs, updatedAt } = feed;

  const onViewChanged = useCallback((e: ViewStateChangeEvent | MapEvent) => {
    const b = e.target.getBounds();
    setViewBox(viewBoxFromBounds({ west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() }));
    setZoom(e.target.getZoom());
  }, []);

  const selected = selectedId ? (assets.find((a) => a.asset_key === selectedId) ?? null) : null;

  const layers = useMemo(
    () => [...geofenceLayers(geofences, draft ?? [], alerts), ...assetLayers({ assets, nowMs: now, skewMs, zoom, selectedId })],
    [geofences, draft, alerts, assets, now, skewMs, zoom, selectedId],
  );

  const onClick = useCallback(
    (info: PickingInfo<AssetPosition>) => {
      if (draft !== null) {
        if (info.coordinate) setDraft([...draft, [info.coordinate[0]!, info.coordinate[1]!]]);
        return;
      }
      setSelectedId(info.object ? info.object.asset_key : null);
    },
    [draft],
  );

  const saveDraft = useCallback(async () => {
    const ring = draft ? ringFromClicks(draft) : null;
    if (!ring) return;
    try {
      await createGeofence(config.apiBase, `Geofence ${geofences.length + 1}`, ring, await authHeaders());
      setDraft(null);
      setDrawError(null);
      reload();
    } catch (err) {
      setDrawError((err as Error).message);
    }
  }, [draft, geofences.length, reload]);

  const getTooltip = useCallback(
    (info: PickingInfo<AssetPosition>) => (info.object ? { text: assetLabel(info.object) } : null),
    [],
  );

  if (!style) return <div className="loading">Loading map…</div>;

  const updatedAgo = updatedAt === null ? null : Math.max(0, Math.round((now - updatedAt) / 1000));

  return (
    <div className="app">
      <Map
        initialViewState={config.initialView}
        mapStyle={style.style}
        onLoad={onViewChanged}
        onMoveEnd={onViewChanged}
        style={{ position: "absolute", inset: 0 }}
        attributionControl={{ compact: true }}
      >
        <NavigationControl position="bottom-right" />
        <DeckOverlay layers={layers} onClick={onClick} getTooltip={getTooltip} />
      </Map>

      <section className="panel hud" aria-label="Map status">
        <h1>Ibn Majid · Live map</h1>
        <p className="count" data-testid="asset-count">
          {assets.length} {assets.length === 1 ? "asset" : "assets"} in this area
          {feed.truncated ? " (the most recent only)" : ""}
        </p>
        <p
          className={feed.mode === "polling" && feed.error ? "status error" : feed.mode === "live" ? "status live" : "status"}
          data-testid="status"
          data-mode={feed.mode}
        >
          {statusText(feed, updatedAgo)}
        </p>
        {style.offline && <p className="status muted">Basemap unavailable, showing an offline grid.</p>}
        <SignIn session={session} />
        <div className="draw" data-testid="draw-tools">
          {draft === null ? (
            mayDraw ? (
              <button type="button" data-testid="draw-geofence" onClick={() => setDraft([])}>
                Draw geofence
              </button>
            ) : (
              <button type="button" data-testid="sign-in-to-draw" onClick={() => void auth?.signIn(currentPath())}>
                Sign in to draw geofences
              </button>
            )
          ) : (
            <>
              <span>{draft.length < 3 ? `Click the map to add corners (${draft.length} of at least 3)` : `${draft.length} corners`}</span>
              <button type="button" data-testid="save-geofence" disabled={ringFromClicks(draft) === null} onClick={() => void saveDraft()}>
                Save
              </button>
              <button type="button" onClick={() => setDraft(null)}>
                Cancel
              </button>
            </>
          )}
          {drawError && <p className="status error">{drawError}</p>}
        </div>
        <p className="muted" data-testid="geofence-count">
          {geofences.filter((g) => g.active).length} geofences
        </p>
        <ul className="legend">
          {LEGEND.map((l) => (
            <li key={l.label}>
              <span className="swatch" style={{ background: `rgb(${l.color[0]} ${l.color[1]} ${l.color[2]})` }} />
              {l.label}
            </li>
          ))}
        </ul>
      </section>

      {alerts.length > 0 && (
        <section className="panel alerts" aria-label="Recent alerts" data-testid="alerts">
          <h2>Alerts</h2>
          <ul>
            {alerts.map((a) => (
              <li key={a.id} className={a.severity} data-alert-id={a.id}>
                <button type="button" className="link" data-testid="alert-asset" onClick={() => setSelectedId(a.asset_key)}>
                  {alertLine(a, now)}
                </button>{" "}
                {a.acknowledged_at ? (
                  <span className="muted" data-testid="alert-acknowledged">
                    acknowledged
                  </span>
                ) : mayDraw ? (
                  <button
                    type="button"
                    data-testid="acknowledge-alert"
                    onClick={() =>
                      void authHeaders()
                        .then((h) => acknowledgeAlert(config.apiBase, a.id, h))
                        .then(() => {
                          setAlertError(null);
                          reload();
                        })
                        .catch((err: Error) => setAlertError(err.message))
                    }
                  >
                    Acknowledge
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
          {alertError && <p className="status error">{alertError}</p>}
        </section>
      )}

      {selected && <AssetDetails asset={selected} nowMs={now} skewMs={skewMs} mayEdit={mayDraw} onClose={() => setSelectedId(null)} />}
    </div>
  );
}

/** Who is signed in, with sign-in and sign-out; nothing when the map has no sign-in. */
function SignIn({ session }: { session: ReturnType<typeof useSession> }) {
  if (!session.enabled || session.status === "loading") return null;
  if (session.status === "signed-in" && session.user) {
    return (
      <p className="session" data-testid="session">
        Signed in as <strong data-testid="session-name">{session.user.name}</strong>{" "}
        <button type="button" className="link" onClick={() => void auth?.signOut()}>
          Sign out
        </button>
      </p>
    );
  }
  return (
    <p className="session" data-testid="session">
      {session.status === "expired" ? <span role="alert">Your session has ended. </span> : null}
      <button type="button" data-testid="sign-in" onClick={() => void auth?.signIn(currentPath())}>
        Sign in
      </button>
    </p>
  );
}

function AssetDetails(props: { asset: AssetPosition; nowMs: number; skewMs: number; mayEdit: boolean; onClose: () => void }) {
  const a = props.asset;
  const [lon, lat] = drawPosition(a, props.nowMs, props.skewMs);
  const rows: [string, string][] = [
    ["ID", `${a.source} · ${a.external_id}`],
    ["Type", a.asset_type],
    ["Altitude", formatAltitude(a.altitude_m)],
    ["Speed", formatSpeed(a.speed_mps)],
    ["Heading", formatHeading(a.heading_deg)],
    ["Last fix", formatAge(ageSeconds(a.ts, props.nowMs, props.skewMs))],
    ["Position", formatCoord(lat, lon)],
  ];
  return (
    <section className="panel details" aria-label="Selected asset" data-testid="asset-details">
      <header>
        <h2>{assetLabel(a)}</h2>
        <button type="button" onClick={props.onClose} aria-label="Close">
          ×
        </button>
      </header>
      <dl>
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <p className="muted">Position is projected from the last fix along its heading.</p>
      <DispatchPanel assetKey={a.asset_key} mayEdit={props.mayEdit} />
    </section>
  );
}

/** The vehicle's dispatch state (status, driver, notes), editable by a signed-in dispatcher. */
function DispatchPanel({ assetKey, mayEdit }: { assetKey: string; mayEdit: boolean }) {
  const [stored, setStored] = useState<StoredAssetState | null | undefined>(undefined);
  const [form, setForm] = useState({ status: "", driver: "", note: "" });
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const ctl = new AbortController();
    setStored(undefined);
    authHeaders()
      .then((h) => fetchAssetState(config.apiBase, assetKey, h, ctl.signal))
      .then((s) => {
        setStored(s);
        setForm({ status: s?.state.status ?? "", driver: s?.state.driver ?? "", note: "" });
      })
      .catch((err: Error) => !ctl.signal.aborted && setError(err.message));
    return () => ctl.abort();
  }, [assetKey]);

  const save = async () => {
    const edit = editFrom(stored?.state ?? null, form);
    if (Object.keys(edit).length === 0) return;
    setSaving(true);
    try {
      const next = await editAssetState(config.apiBase, assetKey, edit, await authHeaders());
      setStored(next);
      setForm({ status: next.state.status ?? "", driver: next.state.driver ?? "", note: "" });
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  if (stored === undefined && !error) return <p className="muted">Loading dispatch state…</p>;
  const st = stored?.state;
  return (
    <div className="dispatch" data-testid="dispatch">
      <h3>Dispatch</h3>
      {st ? (
        <dl>
          <div>
            <dt>Status</dt>
            <dd data-testid="dispatch-status">{st.status ?? "not set"}</dd>
          </div>
          <div>
            <dt>Driver</dt>
            <dd>{st.driver ?? "none"}</dd>
          </div>
          {st.cargo.length > 0 && (
            <div>
              <dt>Cargo</dt>
              <dd>{st.cargo.join(", ")}</dd>
            </div>
          )}
        </dl>
      ) : (
        <p className="muted">No dispatch state yet.</p>
      )}
      {st && st.notes.length > 0 && (
        <ul className="notes" data-testid="dispatch-notes">
          {st.notes.slice(-3).map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      )}
      {stored && Object.keys(stored.conflicts).length > 0 && (
        <p className="status muted">Edited in two places at once: {Object.keys(stored.conflicts).join(", ")}.</p>
      )}
      {mayEdit ? (
        <form
          className="dispatch-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label>
            Status
            <select data-testid="dispatch-status-input" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
              <option value="">(unchanged)</option>
              {[...new Set([...STATUSES, ...(st?.status ? [st.status] : [])])].map((s) => (
                <option key={s} value={s}>
                  {s.replace(/_/g, " ")}
                </option>
              ))}
            </select>
          </label>
          <label>
            Driver
            <input data-testid="dispatch-driver-input" value={form.driver} maxLength={80} onChange={(e) => setForm({ ...form, driver: e.target.value })} />
          </label>
          <label>
            Note
            <input data-testid="dispatch-note-input" value={form.note} maxLength={500} onChange={(e) => setForm({ ...form, note: e.target.value })} />
          </label>
          <button type="submit" data-testid="dispatch-save" disabled={saving || Object.keys(editFrom(st ?? null, form)).length === 0}>
            {saving ? "Saving…" : "Save"}
          </button>
        </form>
      ) : (
        <p className="muted">Sign in to edit.</p>
      )}
      {error && <p className="status error">{error}</p>}
    </div>
  );
}
