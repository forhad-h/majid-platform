import { assetKey, type TelemetryEvent } from "@majid/contracts";
import { DEFAULT_RULES, type AlertEvent, type GeofenceRules } from "@majid/geofences";
import { GeofenceIndex, type IndexedGeofence } from "bayt-al-hikma/geofence";

export interface SuddenStopRule {
  /** Speed the asset was moving at (m/s) ... */
  fromMps: number;
  /** ... and the speed it dropped to or below (m/s) ... */
  toMps: number;
  /** ... within this many seconds. */
  withinS: number;
}

export const DEFAULT_SUDDEN_STOP: SuddenStopRule = { fromMps: 10, toMps: 1, withinS: 10 };

export interface GeofenceSet {
  readonly geofences: readonly IndexedGeofence[];
  readonly names: ReadonlyMap<string, string>;
  readonly rules: ReadonlyMap<string, GeofenceRules>;
}

/** One asset's state as it is saved between restarts. */
export interface SavedAssetState {
  asset_key: string;
  ts_ms: number;
  inside: string[];
  speeds: { tsMs: number; mps: number }[];
  stopped: boolean;
}

interface AssetState {
  tsMs: number;
  inside: Set<string>;
  /** Recent (time, speed) samples within the sudden-stop window. */
  speeds: { tsMs: number; mps: number }[];
  /** No second sudden-stop alert until the asset is moving again. */
  stopped: boolean;
}

/**
 * Evaluates every fix against the geofences and the sudden-stop rule, per asset.
 *
 * - Enter/exit: an alert when an asset's set of containing geofences changes
 *   between two consecutive fixes. The first fix seen for an asset only sets its
 *   state; `restore` brings back saved state, so a restart carries on instead.
 * - Sudden stop: speed was at least `fromMps` and is now at most `toMps`, within
 *   `withinS` seconds; once per stop.
 * - Fixes older than the asset's last one are ignored (state is per asset, and
 *   Kafka keeps one asset's fixes in order on one partition).
 */
export class RuleEngine {
  private index: GeofenceIndex;
  private set: GeofenceSet;
  private readonly assets = new Map<string, AssetState>();

  constructor(
    set: GeofenceSet,
    private readonly suddenStop: SuddenStopRule | null = DEFAULT_SUDDEN_STOP,
    private readonly maxAssets = 500_000,
  ) {
    this.set = set;
    this.index = new GeofenceIndex(set.geofences);
  }

  /** Swaps in a new set of geofences; asset state carries over. */
  setGeofences(set: GeofenceSet): void {
    this.set = set;
    this.index = new GeofenceIndex(set.geofences);
    const ids = new Set(set.geofences.map((g) => g.id));
    // A deleted or deactivated geofence is simply gone: no exit alerts for it.
    for (const s of this.assets.values()) for (const id of s.inside) if (!ids.has(id)) s.inside.delete(id);
  }

  get trackedAssets(): number {
    return this.assets.size;
  }

  /** Brings back saved state (after a restart or a rebalance); geofences no longer active are dropped. */
  restore(saved: readonly SavedAssetState[]): void {
    const ids = new Set(this.set.geofences.map((g) => g.id));
    for (const s of saved) {
      const cur = this.assets.get(s.asset_key);
      if (cur && cur.tsMs >= s.ts_ms) continue; // what we hold is newer
      this.assets.set(s.asset_key, {
        tsMs: s.ts_ms,
        inside: new Set(s.inside.filter((id) => ids.has(id))),
        speeds: s.speeds.map((x) => ({ ...x })),
        stopped: s.stopped,
      });
    }
  }

  /**
   * Puts some assets back exactly as `saved` has them (a snapshot taken before a
   * batch), forgetting those it doesn't hold: after a batch that could not be
   * finished, so that evaluating it again raises its alerts again.
   */
  rewind(keys: Iterable<string>, saved: readonly SavedAssetState[]): void {
    const byKey = new Map(saved.map((s) => [s.asset_key, s]));
    for (const key of keys) {
      const s = byKey.get(key);
      if (!s) this.assets.delete(key);
      else this.assets.set(key, { tsMs: s.ts_ms, inside: new Set(s.inside), speeds: s.speeds.map((x) => ({ ...x })), stopped: s.stopped });
    }
  }

  /** The state of some assets, to save. */
  snapshot(keys: Iterable<string>): SavedAssetState[] {
    const out: SavedAssetState[] = [];
    for (const key of keys) {
      const s = this.assets.get(key);
      if (s) out.push({ asset_key: key, ts_ms: s.tsMs, inside: [...s.inside], speeds: s.speeds.map((x) => ({ ...x })), stopped: s.stopped });
    }
    return out;
  }

  evaluate(e: TelemetryEvent): AlertEvent[] {
    const key = assetKey(e);
    const tsMs = Date.parse(e.ts);
    const inside = new Set(this.index.containing({ lat: e.lat, lon: e.lon }));
    const prev = this.assets.get(key);
    if (prev && tsMs <= prev.tsMs) return [];

    const out: AlertEvent[] = [];
    const base = { asset_key: key, event_ts: new Date(tsMs).toISOString(), lat: e.lat, lon: e.lon };
    const label = e.callsign?.trim() || key;
    if (prev) {
      for (const id of inside) {
        if (prev.inside.has(id) || !(this.set.rules.get(id) ?? DEFAULT_RULES).enter) continue;
        const name = this.set.names.get(id) ?? id;
        out.push({ ...base, alert_id: `geofence_enter:${key}:${id}:${tsMs}`, kind: "geofence_enter", severity: "warning", geofence_id: id, geofence_name: name, message: `${label} entered ${name}` });
      }
      for (const id of prev.inside) {
        if (inside.has(id) || !(this.set.rules.get(id) ?? DEFAULT_RULES).exit) continue;
        const name = this.set.names.get(id) ?? id;
        out.push({ ...base, alert_id: `geofence_exit:${key}:${id}:${tsMs}`, kind: "geofence_exit", severity: "info", geofence_id: id, geofence_name: name, message: `${label} left ${name}` });
      }
    }

    const state: AssetState = prev ?? { tsMs, inside, speeds: [], stopped: false };
    state.tsMs = tsMs;
    state.inside = inside;
    if (this.suddenStop && e.speed_mps != null) {
      const r = this.suddenStop;
      state.speeds = state.speeds.filter((s) => tsMs - s.tsMs <= r.withinS * 1000);
      if (e.speed_mps <= r.toMps) {
        const fast = [...state.speeds].reverse().find((s) => s.mps >= r.fromMps); // the latest fast sample
        if (fast && !state.stopped) {
          state.stopped = true;
          out.push({
            ...base,
            alert_id: `sudden_stop:${key}::${tsMs}`,
            kind: "sudden_stop",
            severity: "critical",
            geofence_id: null,
            geofence_name: null,
            message: `${label} stopped suddenly (${Math.round(fast.mps * 3.6)} to ${Math.round(e.speed_mps * 3.6)} km/h in ${Math.round((tsMs - fast.tsMs) / 1000)} s)`,
            context: { from_mps: fast.mps, to_mps: e.speed_mps, seconds: (tsMs - fast.tsMs) / 1000 },
          });
        }
      } else if (e.speed_mps > r.toMps) {
        state.stopped = false;
      }
      state.speeds.push({ tsMs, mps: e.speed_mps });
    }
    if (!prev) {
      if (this.assets.size >= this.maxAssets) {
        const oldest = this.assets.keys().next().value;
        if (oldest !== undefined) this.assets.delete(oldest);
      }
      this.assets.set(key, state);
    }
    return out;
  }
}
