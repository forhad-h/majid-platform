/**
 * Kafka topic names. These mirror the topics named in design/spec.md section 7.
 * Keep this the single source of truth; services import from here.
 */
export const Topics = {
  /** Validated telemetry events, keyed by asset key (`source:external_id`). */
  TelemetryRaw: "telemetry.raw",
  /** Messages that failed validation or could not be written, with an error header. */
  TelemetryDlq: "telemetry.dlq",
  /** Rule firings (geofence, anomaly). Produced by later plans. */
  Alerts: "alerts",
  /** Geofence and device changes, written through the outbox exactly once. Keyed by entity. */
  StateChanges: "state.changes",
  /**
   * Vehicle state changes (Automerge changes) a region merged, through the outbox,
   * keyed by asset; MirrorMaker 2 copies them to the other regions, which merge them.
   */
  VehicleState: "vehicle.state",
  /** The outbox relay's commit markers (compacted, one partition). */
  OutboxRelayState: "outbox.relay-state",
} as const;

export type TopicName = (typeof Topics)[keyof typeof Topics];

/** Dev-stack topic layout. Production sizing lives with the load-test plan. */
export interface TopicSettings {
  numPartitions: number;
  /** Topic-level settings, such as `cleanup.policy`. */
  config?: Record<string, string>;
}

export const DevTopicConfig: Record<TopicName, TopicSettings> = {
  [Topics.TelemetryRaw]: { numPartitions: 12 },
  [Topics.TelemetryDlq]: { numPartitions: 3 },
  [Topics.Alerts]: { numPartitions: 3 },
  [Topics.StateChanges]: { numPartitions: 3 },
  [Topics.VehicleState]: { numPartitions: 3 },
  [Topics.OutboxRelayState]: { numPartitions: 1, config: { "cleanup.policy": "compact" } },
};
