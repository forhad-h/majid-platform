/**
 * Kafka topic names. These mirror the topics named in README section 7.
 * Keep this the single source of truth; services import from here.
 */
export const Topics = {
  /** Validated telemetry events, keyed by asset key (`source:external_id`). */
  TelemetryRaw: "telemetry.raw",
  /** Messages that failed validation or could not be written, with an error header. */
  TelemetryDlq: "telemetry.dlq",
  /** Rule firings (geofence, anomaly). Produced by later plans. */
  Alerts: "alerts",
} as const;

export type TopicName = (typeof Topics)[keyof typeof Topics];

/** Dev-stack topic layout. Production sizing lives with the load-test plan. */
export const DevTopicConfig: Record<TopicName, { numPartitions: number }> = {
  [Topics.TelemetryRaw]: { numPartitions: 12 },
  [Topics.TelemetryDlq]: { numPartitions: 3 },
  [Topics.Alerts]: { numPartitions: 3 },
};
