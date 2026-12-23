import { decodeTelemetryMessage, type TelemetryEvent } from "@majid/contracts";
import type { KafkaMessage } from "@majid/kafka";

export interface InvalidMessage {
  message: KafkaMessage;
  error: string;
}

export interface DecodedBatch {
  valid: TelemetryEvent[];
  /** The message each valid event came from, in the same order. */
  validMessages: KafkaMessage[];
  invalid: InvalidMessage[];
}

/** Split a Kafka batch into valid telemetry events and messages bound for the DLQ. */
export function decodeBatch(messages: KafkaMessage[]): DecodedBatch {
  const out: DecodedBatch = { valid: [], validMessages: [], invalid: [] };
  for (const message of messages) {
    const r = decodeTelemetryMessage(message.value);
    if (r.ok) {
      out.valid.push(r.event);
      out.validMessages.push(message);
    }
    else out.invalid.push({ message, error: r.error });
  }
  return out;
}
