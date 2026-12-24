import type { SuddenStopRule } from "./rules.ts";

export interface AlertEngineConfig {
  groupId: string;
  reloadMs: number;
  suddenStop: SuddenStopRule | null;
  /** Keep per-asset state in Postgres across restarts (ALERT_KEEP_STATE, default true). */
  keepState: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AlertEngineConfig {
  const num = (name: string, fallback: number) => {
    const v = Number(env[name] ?? fallback);
    if (!Number.isFinite(v) || v < 0) throw new Error(`${name} must be a non-negative number, got ${env[name]}`);
    return v;
  };
  const enabled = (env.ALERT_SUDDEN_STOP ?? "true") !== "false";
  return {
    groupId: env.ALERT_ENGINE_GROUP_ID ?? "alert-engine",
    keepState: (env.ALERT_KEEP_STATE ?? "true") !== "false",
    reloadMs: num("ALERT_GEOFENCE_RELOAD_MS", 2000),
    suddenStop: enabled
      ? {
          fromMps: num("ALERT_SUDDEN_STOP_FROM_MPS", 10),
          toMps: num("ALERT_SUDDEN_STOP_TO_MPS", 1),
          withinS: num("ALERT_SUDDEN_STOP_WITHIN_S", 10),
        }
      : null,
  };
}
