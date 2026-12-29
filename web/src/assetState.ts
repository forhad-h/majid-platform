/** A vehicle's dispatch state (plan 12's edge state) on the map: read it, and edit it as an online console. */

export interface AssetState {
  status?: string;
  driver?: string | null;
  odometer_km?: number;
  cargo: string[];
  notes: string[];
}

export interface StoredAssetState {
  asset_key: string;
  state: AssetState;
  updated_at: string;
  /** Fields with concurrent writes (from the van and a console): every value written. */
  conflicts: Record<string, unknown[]>;
}

/** What the dispatch panel may change; each field given changes it. */
export interface StateEdit {
  status?: string;
  driver?: string | null;
  add_note?: string;
}

/** Statuses the panel offers; the van may report others, which show as they are. */
export const STATUSES = ["available", "en_route", "loading", "stopped", "in_workshop", "off_duty"] as const;

const url = (base: string, key: string) => `${base.replace(/\/$/, "")}/v1/assets/${encodeURIComponent(key)}/state`;

async function detail(res: Response): Promise<string> {
  try {
    return ((await res.json()) as { detail?: string }).detail ?? `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/** The asset's merged state, or null when no edge has synced any yet. */
export async function fetchAssetState(base: string, key: string, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<StoredAssetState | null> {
  const res = await fetch(url(base, key), { headers, signal: signal ?? null });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(await detail(res));
  return (await res.json()) as StoredAssetState;
}

export async function editAssetState(base: string, key: string, edit: StateEdit, headers: Record<string, string> = {}): Promise<StoredAssetState> {
  const res = await fetch(url(base, key), {
    method: "PATCH",
    headers: { "content-type": "application/json", "x-console-id": "map", ...headers },
    body: JSON.stringify(edit),
  });
  if (res.status === 401) throw new Error("Sign in again to edit");
  if (res.status === 403) throw new Error("Your account may not edit vehicles (needs the dispatcher role)");
  if (!res.ok) throw new Error(await detail(res));
  return (await res.json()) as StoredAssetState;
}

/** Only the fields the dispatcher actually changed, so an untouched field isn't rewritten. */
export function editFrom(current: AssetState | null, form: { status: string; driver: string; note: string }): StateEdit {
  const edit: StateEdit = {};
  if (form.status && form.status !== (current?.status ?? "")) edit.status = form.status;
  const driver = form.driver.trim();
  if (driver !== (current?.driver ?? "")) edit.driver = driver === "" ? null : driver;
  if (form.note.trim()) edit.add_note = form.note.trim();
  return edit;
}
