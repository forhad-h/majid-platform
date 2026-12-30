/**
 * Disconnects devices that were revoked while connected. The broker asks the
 * bridge at sign-in (and the topic check is cached for 10 s), so a revoked device
 * can't connect again or keep publishing for long, but its open connection stayed.
 * This watch reads the registry for devices that stopped being active, finds their
 * connections through EMQX's REST API and closes them, and records each in the
 * audit log.
 */
import { appendAudit, withTransaction, type Pool } from "@majid/db";

/** EMQX's REST API (v5), with an API key that may manage clients. */
export interface BrokerAdmin {
  /** Client ids connected with this MQTT username. */
  clientsOf(username: string): Promise<string[]>;
  /** Closes the connection; false if it was already gone. */
  kick(clientId: string): Promise<boolean>;
}

export class EmqxAdmin implements BrokerAdmin {
  private readonly auth: string;

  constructor(
    private readonly baseUrl: string,
    key: string,
    secret: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.auth = `Basic ${Buffer.from(`${key}:${secret}`).toString("base64")}`;
  }

  private async call(method: string, path: string): Promise<Response> {
    const res = await this.fetchImpl(new URL(path, this.baseUrl), {
      method,
      headers: { authorization: this.auth, accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok && res.status !== 404) throw new Error(`EMQX ${method} ${path}: HTTP ${res.status}`);
    return res;
  }

  async clientsOf(username: string): Promise<string[]> {
    const res = await this.call("GET", `/api/v5/clients?username=${encodeURIComponent(username)}&limit=100`);
    if (res.status === 404) return [];
    const body = (await res.json()) as { data?: { clientid?: string; username?: string }[] };
    return (body.data ?? []).filter((c) => c.username === username && typeof c.clientid === "string").map((c) => c.clientid!);
  }

  async kick(clientId: string): Promise<boolean> {
    const res = await this.call("DELETE", `/api/v5/clients/${encodeURIComponent(clientId)}`);
    return res.status !== 404;
  }
}

export interface RevokedSource {
  notActiveSince(since: Date, limit?: number): Promise<{ device_id: string; status: string; updated_at: Date }[]>;
}

export interface RevocationLog {
  info(o: object, m?: string): void;
  warn(o: object, m?: string): void;
}

export interface RevocationWatchOptions {
  devices: RevokedSource;
  broker: BrokerAdmin;
  /** For the audit log; none skips it. */
  pool?: Pool;
  /** How often to look (default 5 s). */
  everyMs?: number;
  /** On start, also look this far back, for revocations while the bridge was down (default 1 day). */
  lookBackMs?: number;
  log?: RevocationLog;
  now?: () => number;
}

export class RevocationWatch {
  readonly stats = { checks: 0, disconnected: 0, errors: 0 };
  private since: Date;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly opts: RevocationWatchOptions) {
    const now = opts.now ?? Date.now;
    this.since = new Date(now() - (opts.lookBackMs ?? 86_400_000));
  }

  start(): void {
    if (this.timer) return;
    void this.check();
    this.timer = setInterval(() => void this.check(), this.opts.everyMs ?? 5000);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  /** One pass; overlapping calls share it. */
  check(): Promise<void> {
    this.running ??= this.pass().finally(() => (this.running = null));
    return this.running;
  }

  private async pass(): Promise<void> {
    this.stats.checks += 1;
    try {
      // Pages of 1,000; the cursor moves only past devices that were handled.
      for (;;) {
        const rows = await this.opts.devices.notActiveSince(this.since, 1000);
        for (const d of rows) {
          const clients = await this.opts.broker.clientsOf(d.device_id);
          const closed: string[] = [];
          for (const c of clients) if (await this.opts.broker.kick(c)) closed.push(c);
          if (closed.length > 0) {
            this.stats.disconnected += closed.length;
            this.opts.log?.info({ device: d.device_id, status: d.status, clients: closed }, "disconnected a device that is no longer active");
            if (this.opts.pool) {
              // In a transaction: the audit log's lock chains each row to the one before.
              await withTransaction(this.opts.pool, (client) =>
                appendAudit(client, {
                  actor: "service:mqtt-bridge",
                  action: "device.disconnected",
                  resourceType: "device",
                  resourceId: d.device_id,
                  details: { status: d.status, clients: closed },
                }),
              );
            }
          }
          if (d.updated_at > this.since) this.since = d.updated_at;
        }
        if (rows.length < 1000) break;
      }
    } catch (err) {
      this.stats.errors += 1;
      this.opts.log?.warn({ err: String(err) }, "could not check for revoked devices; trying again");
    }
  }
}
