import { useCallback, useEffect, useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { MapboxOverlay, type MapboxOverlayProps } from "@deck.gl/mapbox";
import type { PickingInfo } from "@deck.gl/core";
import { Map, NavigationControl, useControl, type MapEvent, type ViewStateChangeEvent } from "react-map-gl/maplibre";
import "maplibre-gl/dist/maplibre-gl.css";
import { fetchLatest, type AssetPosition, type ViewBox } from "./api.ts";
import { config } from "./config.ts";
import { assetLabel, formatAge, formatAltitude, formatCoord, formatHeading, formatSpeed } from "./format.ts";
import { LEGEND } from "./icons.ts";
import { assetLayers } from "./layers.ts";
import { resolveMapStyle, type ResolvedStyle } from "./mapStyle.ts";
import { ageSeconds, clockSkewMs, drawPosition } from "./motion.ts";
import { viewBoxFromBounds, viewBoxKey } from "./viewport.ts";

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

export function App() {
  const [style, setStyle] = useState<ResolvedStyle | null>(null);
  // undefined until the map has loaded and reported its bounds; null means the whole world.
  const [viewBox, setViewBox] = useState<ViewBox | null | undefined>(undefined);
  const [zoom, setZoom] = useState(config.initialView.zoom);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [skewMs, setSkewMs] = useState(0);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const now = useNow(1000);

  useEffect(() => {
    void resolveMapStyle(config.mapStyleUrl).then(setStyle);
  }, []);

  const query = useQuery({
    queryKey: ["assets-latest", viewBoxKey(viewBox ?? null)],
    queryFn: async ({ signal }) => {
      const r = await fetchLatest(config.apiBase, { bbox: viewBox ?? null, maxAgeSeconds: config.maxAgeSeconds }, signal);
      const received = Date.now();
      setSkewMs(clockSkewMs(r.server_time, received));
      setUpdatedAt(received);
      return r;
    },
    enabled: style !== null && viewBox !== undefined,
    refetchInterval: config.pollMs,
    refetchIntervalInBackground: false,
    placeholderData: keepPreviousData,
    retry: 1,
  });

  const onViewChanged = useCallback((e: ViewStateChangeEvent | MapEvent) => {
    const b = e.target.getBounds();
    setViewBox(viewBoxFromBounds({ west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() }));
    setZoom(e.target.getZoom());
  }, []);

  const assets = query.data?.assets ?? [];
  const selected = selectedId ? (assets.find((a) => a.asset_id === selectedId) ?? null) : null;

  const layers = useMemo(
    () => assetLayers({ assets, nowMs: now, skewMs, zoom, selectedId }),
    [assets, now, skewMs, zoom, selectedId],
  );

  const onClick = useCallback((info: PickingInfo<AssetPosition>) => {
    setSelectedId(info.object ? info.object.asset_id : null);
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
          {query.data?.truncated ? " (the most recent only)" : ""}
        </p>
        <p className={query.isError ? "status error" : "status"} data-testid="status">
          {query.isError
            ? `Can't reach the query API: ${(query.error as Error).message}`
            : updatedAgo === null
              ? "Waiting for data…"
              : `Updated ${formatAge(updatedAgo)}, refreshing every ${Math.round(config.pollMs / 1000)} s`}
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
