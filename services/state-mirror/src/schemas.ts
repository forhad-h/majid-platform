import { copySchemas, type SchemaRegistryClient } from "@majid/kafka";

export interface SchemaCopierStats {
  runs: number;
  copied: number;
  conflicts: number;
  /** Subjects rewritten to the history every region agrees on (versions registered apart). */
  settled: number;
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
 *
 * Two regions cut off from each other may each have registered a new version of
 * one subject. The copy then settles it (`settle` in bayt-al-hikma 0.24.0): every
 * region rewrites the subject to the same history, the shared versions and then
 * each region's additions in the regions' order, every schema keeping its id, so
 * records already written decode the same everywhere.
 */
export class SchemaCopier {
  readonly stats: SchemaCopierStats = { runs: 0, copied: 0, conflicts: 0, settled: 0, failures: 0, lastCopyAt: null };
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
        const result = await copySchemas(source.client, this.local, { settle: true });
        this.stats.lastCopyAt = Date.now();
        if (this.down.delete(source.region)) this.log.info({ region: source.region }, "region's schema registry answers again");
        if (result.copied.length > 0) {
          this.stats.copied += result.copied.length;
          this.log.info({ copied: result.copied, from: source.region }, "schemas copied from another region's registry");
        }
        for (const s of result.settled ?? []) {
          this.stats.settled += 1;
          this.log.warn(
            { subject: s.subject, before: s.before, after: s.after, from: source.region },
            "settled a subject two regions registered apart: versions moved, every schema kept its id",
          );
        }
        for (const c of result.conflicts) {
          const key = `${source.region}:${c.subject}/${c.version}`;
          if (this.reported.has(key)) continue;
          this.reported.add(key);
          this.stats.conflicts += 1;
          // What settling couldn't fix (an id the target gave another schema):
          // left alone and reported.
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
