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

/** Another region's registry to copy from. */
export interface SchemaSource {
  region: string;
  client: SchemaRegistryClient;
}

/**
 * Keeps this region's schema registry holding every other region's schemas with
 * their ids (ADR 0016): whichever region registered a schema (the first one in
 * the agreed order that was up, each with ids from its own block), every region
 * ends up with it. Checked every `intervalMs`. A region that doesn't answer is
 * noted once, and again once it answers, and its schemas held here stay.
 */
export class SchemaCopier {
  readonly stats: SchemaCopierStats = { runs: 0, copied: 0, conflicts: 0, failures: 0, lastCopyAt: null };
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private reported = new Set<string>();
  private down = new Set<string>();

  constructor(
    private readonly sources: readonly SchemaSource[],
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
    for (const source of this.sources) {
      try {
        const result = await copySchemas(source.client, this.local);
        this.stats.lastCopyAt = Date.now();
        if (this.down.delete(source.region)) this.log.info({ region: source.region }, "region's schema registry answers again");
        if (result.copied.length > 0) {
          this.stats.copied += result.copied.length;
          this.log.info({ copied: result.copied, from: source.region }, "schemas copied from another region's registry");
        }
        for (const c of result.conflicts) {
          const key = `${source.region}:${c.subject}/${c.version}`;
          if (this.reported.has(key)) continue;
          this.reported.add(key);
          this.stats.conflicts += 1;
          // Left alone: records may already carry this region's id for it (two
          // regions registered a new version of one subject while cut off from
          // each other). Fixing it means deciding which version stays.
          this.log.warn({ ...c, from: source.region }, "this region's registry holds a schema version differently from another region's");
        }
      } catch (error) {
        this.stats.failures += 1;
        if (!this.down.has(source.region)) {
          this.down.add(source.region);
          this.log.warn(
            { err: (error as Error).message, region: source.region },
            "could not copy schemas from another region's registry; keeping what this region holds",
          );
        }
      }
    }
  }
}
