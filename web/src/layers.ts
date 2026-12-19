import { IconLayer, TextLayer } from "@deck.gl/layers";
import type { AssetPosition } from "./api.ts";
import { assetLabel } from "./format.ts";
import { assetColor, ICONS, iconKind } from "./icons.ts";
import { ageSeconds, drawPosition } from "./motion.ts";

export interface LayerState {
  assets: AssetPosition[];
  nowMs: number;
  skewMs: number;
  zoom: number;
  selectedId: string | null;
}

/** Callsigns appear once the map is zoomed in far enough to read them. */
export const LABEL_MIN_ZOOM = 7.5;

export function assetLayers(s: LayerState) {
  const position = (d: AssetPosition) => drawPosition(d, s.nowMs, s.skewMs);
  const icons = new IconLayer<AssetPosition>({
    id: "assets",
    data: s.assets,
    pickable: true,
    // Flat on the map, so a heading stays true to north when the map is rotated.
    billboard: false,
    sizeUnits: "pixels",
    getIcon: (d) => ICONS[iconKind(d)],
    getPosition: position,
    getAngle: (d) => -(d.heading_deg ?? 0),
    getSize: (d) => (d.asset_key === s.selectedId ? 34 : iconKind(d) === "dot" ? 12 : 24),
    getColor: (d) => assetColor(d.asset_type, ageSeconds(d.ts, s.nowMs, s.skewMs), d.asset_key === s.selectedId),
    updateTriggers: {
      getPosition: [s.nowMs, s.skewMs],
      getColor: [s.nowMs, s.selectedId],
      getSize: [s.selectedId],
    },
  });
  if (s.zoom < LABEL_MIN_ZOOM) return [icons];
  const labels = new TextLayer<AssetPosition>({
    id: "asset-labels",
    data: s.assets,
    getPosition: position,
    getText: assetLabel,
    getSize: 12,
    getColor: [33, 37, 41, 255],
    getPixelOffset: [0, 20],
    fontFamily: "system-ui, sans-serif",
    fontWeight: 600,
    outlineWidth: 3,
    outlineColor: [255, 255, 255, 220],
    fontSettings: { sdf: true },
    updateTriggers: { getPosition: [s.nowMs, s.skewMs] },
  });
  return [icons, labels];
}
