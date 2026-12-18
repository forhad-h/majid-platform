import type { StyleSpecification } from "maplibre-gl";

/** Lines of longitude and latitude every `step` degrees, as GeoJSON. */
export function graticule(step = 5): GeoJSON.FeatureCollection<GeoJSON.LineString> {
  const features: GeoJSON.Feature<GeoJSON.LineString>[] = [];
  for (let lon = -180; lon <= 180; lon += step) {
    features.push({
      type: "Feature",
      properties: { kind: lon % 30 === 0 ? "major" : "minor" },
      geometry: { type: "LineString", coordinates: [[lon, -85], [lon, 0], [lon, 85]] },
    });
  }
  for (let lat = -80; lat <= 80; lat += step) {
    const coords: [number, number][] = [];
    for (let lon = -180; lon <= 180; lon += 10) coords.push([lon, lat]);
    features.push({
      type: "Feature",
      properties: { kind: lat % 30 === 0 ? "major" : "minor" },
      geometry: { type: "LineString", coordinates: coords },
    });
  }
  return { type: "FeatureCollection", features };
}

/**
 * A basemap that needs no network: a plain background and a lat/lon grid. Used
 * when the configured style can't be loaded (offline, or a blocked tile host), so
 * the assets still draw.
 */
export function offlineStyle(): StyleSpecification {
  return {
    version: 8,
    name: "majid-offline",
    sources: { graticule: { type: "geojson", data: graticule() } },
    layers: [
      { id: "background", type: "background", paint: { "background-color": "#eef1f4" } },
      {
        id: "graticule-minor",
        type: "line",
        source: "graticule",
        filter: ["==", ["get", "kind"], "minor"],
        paint: { "line-color": "#d3d9df", "line-width": 0.6 },
      },
      {
        id: "graticule-major",
        type: "line",
        source: "graticule",
        filter: ["==", ["get", "kind"], "major"],
        paint: { "line-color": "#b8c1ca", "line-width": 1 },
      },
    ],
  };
}

export type ResolvedStyle = { style: string | StyleSpecification; offline: boolean };

/** Checks the configured style loads; falls back to the offline style if not. */
export async function resolveMapStyle(
  url: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 5000,
): Promise<ResolvedStyle> {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { version?: unknown };
    if (body.version !== 8) throw new Error("not a MapLibre style");
    return { style: url, offline: false };
  } catch {
    return { style: offlineStyle(), offline: true };
  }
}
