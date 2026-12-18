/**
 * Icons for deck.gl's IconLayer, drawn as SVG data URLs. They are used as masks,
 * so the layer colours them per asset. Both point north; the layer rotates them.
 */
const svg = (body: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">${body}</svg>`,
)}`;

const AIRCRAFT = svg(
  '<path fill="#000" d="M32 2c2.6 0 4 2.6 4 6v14l22 13v6l-22-6v13l7 5v5l-11-3-11 3v-5l7-5V35l-22 6v-6l22-13V8c0-3.4 1.4-6 4-6z"/>',
);
const ARROW = svg('<path fill="#000" d="M32 4 54 58 32 46 10 58z"/>');
const DOT = svg('<circle cx="32" cy="32" r="20" fill="#000"/>');

export type IconKind = "aircraft" | "arrow" | "dot";

const def = (id: IconKind, url: string) => ({ id, url, width: 64, height: 64, anchorY: 32, mask: true });

export const ICONS = {
  aircraft: def("aircraft", AIRCRAFT),
  arrow: def("arrow", ARROW),
  dot: def("dot", DOT),
} as const;

/** Aircraft get a plane, other assets with a heading an arrow, the rest a dot. */
export function iconKind(a: { asset_type: string; heading_deg: number | null }): IconKind {
  if (a.heading_deg == null) return "dot";
  return a.asset_type === "aircraft" ? "aircraft" : "arrow";
}

type RGBA = [number, number, number, number];

const TYPE_COLORS: Record<string, RGBA> = {
  aircraft: [13, 110, 253, 255],
  vehicle: [214, 102, 0, 255],
  vessel: [0, 150, 136, 255],
  person: [156, 39, 176, 255],
};
const OTHER: RGBA = [90, 98, 110, 255];

/** Colour by asset type; faded once the last fix is a minute old. */
export function assetColor(assetType: string, ageSeconds: number, selected = false): RGBA {
  if (selected) return [220, 20, 60, 255];
  const [r, g, b] = TYPE_COLORS[assetType] ?? OTHER;
  return [r, g, b, ageSeconds > 60 ? 110 : 255];
}

export const LEGEND: { label: string; color: RGBA }[] = [
  { label: "Aircraft", color: TYPE_COLORS.aircraft! },
  { label: "Vehicle", color: TYPE_COLORS.vehicle! },
  { label: "Vessel", color: TYPE_COLORS.vessel! },
  { label: "Other", color: OTHER },
];
