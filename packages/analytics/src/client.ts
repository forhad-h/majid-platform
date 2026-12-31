/**
 * A small ClickHouse client over the HTTP interface (port 8123): queries with typed
 * parameters, JSONEachRow inserts and commands. Uses `fetch`; no dependencies.
 */
export interface ClickHouseOptions {
  url: string;
  user?: string;
  password?: string;
  database?: string;
  timeoutMs?: number;
}

export class ClickHouseError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ClickHouseError";
  }
}

/**
 * Worth waiting out: ClickHouse unreachable, timed out or failing on its side (a
 * replica going away, Keeper briefly lost). A 4xx answer is the request's fault.
 */
export function isTransientClickHouseError(e: unknown): boolean {
  if (e instanceof ClickHouseError) return e.status >= 500;
  return true;
}

export interface QueryResult<T> {
  rows: T[];
  /** Server-side time, from the response's statistics. */
  elapsedMs: number;
  rowsRead: number;
}

export function clickHouseFromEnv(env: NodeJS.ProcessEnv = process.env): ClickHouse {
  return new ClickHouse({
    url: env.CLICKHOUSE_URL ?? "http://localhost:8123",
    user: env.CLICKHOUSE_USER ?? "majid",
    password: env.CLICKHOUSE_PASSWORD ?? "majid",
    database: env.CLICKHOUSE_DB ?? "majid",
    timeoutMs: env.CLICKHOUSE_TIMEOUT_MS ? Number(env.CLICKHOUSE_TIMEOUT_MS) : undefined,
  });
}

export class ClickHouse {
  private readonly headers: Record<string, string>;

  constructor(private readonly opts: ClickHouseOptions) {
    this.headers = {};
    if (opts.user !== undefined) {
      this.headers["X-ClickHouse-User"] = opts.user;
      this.headers["X-ClickHouse-Key"] = opts.password ?? "";
    }
  }

  private url(params: Record<string, string | number> = {}, settings: Record<string, string | number> = {}): string {
    const u = new URL(this.opts.url);
    if (this.opts.database) u.searchParams.set("database", this.opts.database);
    for (const [k, v] of Object.entries(settings)) u.searchParams.set(k, String(v));
    for (const [k, v] of Object.entries(params)) u.searchParams.set(`param_${k}`, String(v));
    return u.toString();
  }

  private async send(url: string, body: string): Promise<string> {
    const res = await fetch(url, {
      method: "POST",
      headers: this.headers,
      body,
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
    });
    const text = await res.text();
    if (!res.ok) throw new ClickHouseError(text.trim().slice(0, 500), res.status);
    return text;
  }

  /** Runs a SELECT; parameters are bound as `{name:Type}` in the SQL. */
  async query<T>(sql: string, params: Record<string, string | number> = {}): Promise<QueryResult<T>> {
    const text = await this.send(this.url(params, { output_format_json_quote_64bit_integers: 0 }), `${sql}\nFORMAT JSON`);
    const body = JSON.parse(text) as { data: T[]; statistics?: { elapsed: number; rows_read: number } };
    return { rows: body.data, elapsedMs: (body.statistics?.elapsed ?? 0) * 1000, rowsRead: body.statistics?.rows_read ?? 0 };
  }

  /** Runs a statement that returns nothing (DDL, INSERT ... SELECT). */
  async command(sql: string, params: Record<string, string | number> = {}, settings: Record<string, string | number> = {}): Promise<void> {
    await this.send(this.url(params, settings), sql);
  }

  /** Inserts rows as JSONEachRow. Timestamps may be ISO strings. */
  async insert(table: string, rows: readonly object[]): Promise<void> {
    if (rows.length === 0) return;
    const body = rows.map((r) => JSON.stringify(r)).join("\n");
    await this.send(
      this.url({}, { date_time_input_format: "best_effort", async_insert: 0 }),
      `INSERT INTO ${table} FORMAT JSONEachRow\n${body}`,
    );
  }

  async ping(): Promise<boolean> {
    try {
      const res = await fetch(new URL("/ping", this.opts.url), { signal: AbortSignal.timeout(2000) });
      return res.ok;
    } catch {
      return false;
    }
  }
}
