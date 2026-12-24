import type { FixBuffer } from "./buffer.ts";

/** What sending one batch to the gateway came to. */
export interface SendResult {
  status: number;
  body?: unknown;
  /** The region that took the batch, with several regional gateways. */
  region?: string;
}

/** Sends a batch of fixes (`{ events }`) with an Idempotency-Key; throws when the network is down. */
export type SendBatch = (events: readonly object[], idempotencyKey: string) => Promise<SendResult>;

export interface UploadStats {
  batches: number;
  sent: number;
  /** Fixes the gateway refused for good (4xx other than 408/409/429), dropped so the queue moves on. */
  rejected: number;
  failures: number;
}

/**
 * Uploads the buffer's backlog oldest first, one batch at a time, so fixes land in
 * the order they were recorded. A batch's Idempotency-Key is its sequence range, so
 * a batch retried after a lost response is answered from the gateway's store and
 * not published twice. The buffer forgets a batch only once the gateway accepted it.
 */
export class Uploader {
  readonly stats: UploadStats = { batches: 0, sent: 0, rejected: 0, failures: 0 };

  constructor(
    private readonly buffer: FixBuffer,
    private readonly send: SendBatch,
    private readonly deviceId: string,
    private readonly batchSize = 500,
    private readonly log?: { warn(o: object, m?: string): void },
  ) {}

  /** Uploads until the buffer is empty or a send fails. Returns whether it emptied. */
  async flush(): Promise<boolean> {
    for (;;) {
      const batch = this.buffer.oldest(this.batchSize);
      if (batch.length === 0) return true;
      const first = batch[0]!.seq;
      const last = batch[batch.length - 1]!.seq;
      let r: SendResult;
      try {
        r = await this.send(
          batch.map((b) => b.event),
          `${this.deviceId}:${first}-${last}`,
        );
      } catch (err) {
        this.stats.failures += 1;
        this.log?.warn({ err: String(err), pending: this.buffer.pending() }, "upload failed, keeping the backlog");
        return false;
      }
      if (r.status >= 200 && r.status < 300) {
        this.buffer.ack(last);
        this.stats.batches += 1;
        this.stats.sent += batch.length;
        continue;
      }
      if (r.status >= 400 && r.status < 500 && ![408, 409, 429].includes(r.status)) {
        // A batch the gateway will never take (bad data, revoked device): don't block the rest behind it.
        this.log?.warn({ status: r.status, body: r.body, first, last }, "gateway refused a batch, dropping it");
        this.buffer.ack(last);
        this.stats.rejected += batch.length;
        continue;
      }
      this.stats.failures += 1;
      this.log?.warn({ status: r.status }, "gateway busy or failing, retrying later");
      return false;
    }
  }
}
