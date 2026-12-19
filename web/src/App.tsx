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
import { LiveFeed, resolveLiveUrl, type FeedState } from "./live.ts";
import { resolveMapStyle, type ResolvedStyle } from "./mapStyle.ts";
import { ageSeconds, drawPosition } from "./motion.ts";
import { viewBoxFromBounds } from "./viewport.ts";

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
    __majid?: { mode: () => string; has: (assetKey: string) => boolean; count: () => number };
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
      }),
  );
  useEffect(() => {
    if (!enabled) return;
    feed.start();
    window.__majid = { mode: () => feed.getState().mode, has: (k) => feed.has(k), count: () => feed.getState().assets.length };
    return () => feed.stop();
  }, [feed, enabled]);
  useEffect(() => {
    if (viewBox !== undefined) feed.setView(viewBox);
  }, [feed, viewBox]);
  return useSyncExternalStore(feed.subscribe, feed.getState);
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

  useEffect(() => {
    void resolveMapStyle(config.mapStyleUrl).then(setStyle);
  }, []);

  const feed = useLiveFeed(viewBox, style !== null);
  const { assets, skewMs, updatedAt } = feed;

  const onViewChanged = useCallback((e: ViewStateChangeEvent | MapEvent) => {
    const b = e.target.getBounds();
    setViewBox(viewBoxFromBounds({ west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() }));
    setZoom(e.target.getZoom());
  }, []);

  const selected = selectedId ? (assets.find((a) => a.asset_key === selectedId) ?? null) : null;

  const layers = useMemo(
    () => assetLayers({ assets, nowMs: now, skewMs, zoom, selectedId }),
    [assets, now, skewMs, zoom, selectedId],
  );

  const onClick = useCallback((info: PickingInfo<AssetPosition>) => {
    setSelectedId(info.object ? info.object.asset_key : null);
  }, []);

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
        <ul className="legend">
          {LEGEND.map((l) => (
            <li key={l.label}>
              <span className="swatch" style={{ background: `rgb(${l.color[0]} ${l.color[1]} ${l.color[2]})` }} />
              {l.label}
            </li>
          ))}
        </ul>
      </section>

      {selected && <AssetDetails asset={selected} nowMs={now} skewMs={skewMs} onClose={() => setSelectedId(null)} />}
    </div>
  );
}

function AssetDetails(props: { asset: AssetPosition; nowMs: number; skewMs: number; onClose: () => void }) {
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
    </section>
  );
}
