/** An alert as it travels on the `alerts` topic and is stored in the `alerts` table. */
export const ALERT_KINDS = ["geofence_enter", "geofence_exit", "sudden_stop"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

export type Severity = "info" | "warning" | "critical";

export interface AlertEvent {
  /** Stable for the fix that raised it: `kind:asset_key:geofence:ts`. */
  readonly alert_id: string;
  readonly kind: AlertKind;
  readonly severity: Severity;
  readonly asset_key: string;
  readonly geofence_id: string | null;
  readonly geofence_name: string | null;
  readonly message: string;
  /** Time of the fix that raised the alert. */
  readonly event_ts: string;
  readonly lat: number;
  readonly lon: number;
  readonly context?: Readonly<Record<string, unknown>>;
}

export interface GeofenceRules {
  readonly enter: boolean;
  readonly exit: boolean;
}

export const DEFAULT_RULES: GeofenceRules = { enter: true, exit: true };
