/** Geofences and alerts on the map (plan 09): the API client, the layers and the draw tool's geometry. */
import { PathLayer, PolygonLayer, ScatterplotLayer } from "@deck.gl/layers";
import { normalizeLon, unwrapPolygon } from "bayt-al-hikma/geo";

export interface Geofence {
  id: string;
  name: string;
  polygon: { type: "Polygon"; coordinates: [number, number][][] };
  active: boolean;
}

export interface Alert {
  id: string;
  kind: "geofence_enter" | "geofence_exit" | "sudden_stop";
  severity: "info" | "warning" | "critical";
  asset_key: string;
  geofence_id: string | null;
  message: string;
  event_ts: string;
  lat: number;
  lon: number;
  acknowledged_at?: string | null;
}

const json = async <T>(res: Response): Promise<T> => {
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      detail = ((await res.json()) as { detail?: string }).detail ?? detail;
    } catch {
      // keep the status
    }
    throw new Error(detail);
  }
  return (await res.json()) as T;
};

const url = (base: string, path: string) => `${base.replace(/\/$/, "")}${path}`;

/** Request headers, such as the signed-in user's `Authorization`. */
export type Headers = Record<string, string>;

export async function fetchGeofences(base: string, signal?: AbortSignal, headers: Headers = {}): Promise<Geofence[]> {
  return (await json<{ geofences: Geofence[] }>(await fetch(url(base, "/v1/geofences"), { signal: signal ?? null, headers }))).geofences;
}

export async function fetchAlerts(base: string, limit: number, signal?: AbortSignal, headers: Headers = {}): Promise<Alert[]> {
  return (await json<{ alerts: Alert[] }>(await fetch(url(base, `/v1/alerts?limit=${limit}`), { signal: signal ?? null, headers }))).alerts;
}

export async function createGeofence(base: string, name: string, ring: [number, number][], headers: Headers = {}): Promise<Geofence> {
  const res = await fetch(url(base, "/v1/geofences"), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ name, polygon: { type: "Polygon", coordinates: [ring] } }),
  });
  if (res.status === 401) throw new Error("Sign in again to save geofences");
  if (res.status === 403) throw new Error("Your account may not change geofences (needs the dispatcher role)");
  return json<Geofence>(res);
}

export async function acknowledgeAlert(base: string, id: string, headers: Headers = {}): Promise<Alert> {
  const res = await fetch(url(base, `/v1/alerts/${encodeURIComponent(id)}/ack`), { method: "POST", headers });
  if (res.status === 401) throw new Error("Sign in again to acknowledge alerts");
  if (res.status === 403) throw new Error("Your account may not acknowledge alerts (needs the dispatcher role)");
  return json<Alert>(res);
}

/**
 * The closed ring for the points clicked so far (first point repeated at the
 * end), or null with fewer than three distinct points.
 */
export function ringFromClicks(points: readonly [number, number][]): [number, number][] | null {
  const distinct = points.filter((p, i) => i === 0 || p[0] !== points[i - 1]![0] || p[1] !== points[i - 1]![1]);
  if (distinct.length < 3) return null;
  // The map reports longitudes past ±180 on its world copies: fold them back, so a
  // fence drawn across the antimeridian is sent the short way round (179° to -179°).
  const ring = distinct.map((p) => [round6(normalizeLon(p[0])), round6(p[1])] as [number, number]);
  ring.push([...ring[0]!]);
  return ring;
}

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** Short text for an alert in the list: what happened and how long ago. */
export function alertLine(a: Alert, nowMs: number): string {
  const s = Math.max(0, Math.round((nowMs - Date.parse(a.event_ts)) / 1000));
  const ago = s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
  return `${a.message} · ${ago}`;
}

export function geofenceLayers(geofences: readonly Geofence[], draft: readonly [number, number][], recentAlerts: readonly Alert[]) {
  return [
    new PolygonLayer<Geofence>({
      id: "geofences",
      data: geofences.filter((g) => g.active),
      // A fence across the antimeridian is drawn in 0..360, so it doesn't span the world.
      getPolygon: (g) => unwrapPolygon(g.polygon).coordinates,
      getFillColor: [124, 58, 237, 40],
      getLineColor: [124, 58, 237, 220],
      lineWidthUnits: "pixels",
      getLineWidth: 2,
      pickable: false,
    }),
    new ScatterplotLayer<Alert>({
      id: "alerts",
      data: recentAlerts,
      getPosition: (a) => [a.lon, a.lat],
      radiusUnits: "pixels",
      getRadius: 9,
      stroked: true,
      filled: false,
      lineWidthUnits: "pixels",
      getLineWidth: 3,
      getLineColor: (a) => (a.severity === "critical" ? [220, 38, 38, 230] : a.severity === "warning" ? [234, 88, 12, 230] : [37, 99, 235, 200]),
    }),
    new PathLayer<[number, number][]>({
      id: "geofence-draft",
      data: draft.length > 0 ? [[...draft]] : [],
      getPath: (p) => p,
      getColor: [124, 58, 237, 255],
      widthUnits: "pixels",
      getWidth: 2,
    }),
    new ScatterplotLayer<[number, number]>({
      id: "geofence-draft-points",
      data: [...draft],
      getPosition: (p) => p,
      radiusUnits: "pixels",
      getRadius: 4,
      getFillColor: [124, 58, 237, 255],
    }),
  ];
}
