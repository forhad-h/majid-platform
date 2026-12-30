import { copySchemas, type SchemaRegistryClient } from "@majid/kafka";

export interface SchemaCopierStats {
  runs: number;
  copied: number;
  conflicts: number;
  failures: number;
  lastCopyAt: number | null;
}

interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
}

/**
 * Keeps this region's schema registry a copy of the leader region's (ADR 0016):
 * every subject and version with the leader's ids, checked every `intervalMs`.
 * While the leader is unreachable it keeps the copy it has and tries again.
 */
export class SchemaCopier {
  readonly stats: SchemaCopierStats = { runs: 0, copied: 0, conflicts: 0, failures: 0, lastCopyAt: null };
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private reported = new Set<string>();

  constructor(
    private readonly leader: SchemaRegistryClient,
    private readonly local: SchemaRegistryClient,
    private readonly log: Logger,
    private readonly intervalMs = 10_000,
  ) {}

  /** Copies once now, then on the timer. */
  async start(): Promise<void> {
    await this.runOnce();
    this.timer = setInterval(() => {
      this.running ??= this.runOnce().finally(() => (this.running = undefined));
    }, this.intervalMs);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.running;
  }

  async runOnce(): Promise<void> {
    this.stats.runs += 1;
    try {
      const result = await copySchemas(this.leader, this.local);
      this.stats.lastCopyAt = Date.now();
      if (result.copied.length > 0) {
        this.stats.copied += result.copied.length;
        this.log.info({ copied: result.copied, from: this.leader.url }, "schemas copied from the leader registry");
      }
      for (const c of result.conflicts) {
        const key = `${c.subject}/${c.version}`;
        if (this.reported.has(key)) continue;
        this.reported.add(key);
        this.stats.conflicts += 1;
        // Left alone: records already carry this region's id for it. Fixing it means
        // deleting the subject here once nothing still needs that id.
        this.log.warn({ ...c, from: this.leader.url }, "this region's registry holds a schema version differently from the leader");
      }
    } catch (error) {
      this.stats.failures += 1;
      this.log.warn({ err: (error as Error).message, from: this.leader.url }, "could not copy schemas from the leader registry; keeping this region's copy");
    }
  }
}
