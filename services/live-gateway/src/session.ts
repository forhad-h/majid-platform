import { bboxContains, type BBox } from "bayt-al-hikma/geo";
import type { PositionFix, SearchQuery } from "@majid/positions";
import type { SocketAuth } from "bayt-al-hikma/auth";
import { AuthSchema, SubscribeSchema, type ServerMessage } from "./protocol.ts";

export interface SessionOptions {
  send(msg: ServerMessage): void;
  /** Bytes queued on the socket; flushes wait while it is above maxBufferedBytes. */
  bufferedAmount(): number;
  search(q: SearchQuery): Promise<PositionFix[]>;
  /** Close the connection, for example when the snapshot can't be read. */
  close(code: number, reason: string): void;
  /** The connection's sign-in (bayt-al-hikma's SocketAuth); none means the feed takes no tokens. */
  auth?: Pick<SocketAuth, "mode" | "allowed" | "signIn">;
  now?: () => Date;
  maxLimit?: number;
  defaultLimit?: number;
  maxBufferedBytes?: number;
}

interface Subscription {
  bbox: BBox | null;
  sources: Set<string> | null;
  maxAgeSeconds: number;
  limit: number;
}

/**
 * One browser's view. Holds what it subscribed to, which assets it has been sent,
 * and the changes waiting for the next flush. Changes are coalesced per asset
 * (newest wins), so a slow client gets fewer, fresher frames instead of a backlog.
 */
export class LiveSession {
  private sub: Subscription | null = null;
  private authCheck: Promise<void> | null = null;
  private seq = 0;
  private awaitingSnapshot = false;
  /** Assets the client holds inside its box. */
  private readonly known = new Set<string>();
  private readonly pending = new Map<string, PositionFix>();
  readonly stats = { snapshots: 0, deltas: 0, fixesSent: 0, skippedFlushes: 0 };
  private readonly now: () => Date;
  private readonly maxLimit: number;
  private readonly defaultLimit: number;
  private readonly maxBuffered: number;

  constructor(private readonly opts: SessionOptions) {
    this.now = opts.now ?? (() => new Date());
    this.maxLimit = opts.maxLimit ?? 5000;
    this.defaultLimit = Math.min(opts.defaultLimit ?? 2000, this.maxLimit);
    this.maxBuffered = opts.maxBufferedBytes ?? 1_000_000;
  }

  async onMessage(raw: string): Promise<void> {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return this.opts.send({ type: "error", error: "invalid_message", detail: "not JSON" });
    }
    if ((json as { type?: unknown } | null)?.type === "auth") {
      // A subscribe sent right after the token waits for its check.
      const check = this.onAuth(json).finally(() => {
        if (this.authCheck === check) this.authCheck = null;
      });
      this.authCheck = check;
      return check;
    }
    if (this.authCheck) await this.authCheck.catch(() => undefined);
    if (this.opts.auth && !this.opts.auth.allowed) {
      return this.opts.send({ type: "error", error: "unauthorized", detail: "sign in first: send { type: \"auth\", token }" });
    }
    const parsed = SubscribeSchema.safeParse(json);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "message"}: ${i.message}`).join("; ");
      return this.opts.send({ type: "error", error: "invalid_message", detail });
    }
    const m = parsed.data;
    const [minLon, minLat, maxLon, maxLat] = m.bbox ?? [];
    const sub: Subscription = {
      bbox: m.bbox ? { minLon: minLon!, minLat: minLat!, maxLon: maxLon!, maxLat: maxLat! } : null,
      sources: m.sources ? new Set(m.sources) : null,
      maxAgeSeconds: m.max_age,
      limit: Math.min(m.limit ?? this.defaultLimit, this.maxLimit),
    };
    const seq = ++this.seq;
    // Changes from now on are judged against the new view; they are held until the
    // snapshot is out, and the client keeps whichever of the two is newer.
    this.sub = sub;
    this.awaitingSnapshot = true;
    let assets: PositionFix[];
    try {
      assets = await this.opts.search({ bbox: sub.bbox, maxAgeSeconds: sub.maxAgeSeconds, sources: sub.sources ? [...sub.sources] : null, limit: sub.limit + 1 });
    } catch {
      if (seq === this.seq) this.opts.close(1011, "position cache unavailable");
      return;
    }
    if (seq !== this.seq) return; // a newer subscribe overtook this one
    const truncated = assets.length > sub.limit;
    if (truncated) assets = assets.slice(0, sub.limit);
    this.known.clear();
    for (const a of assets) this.known.add(a.asset_key);
    this.awaitingSnapshot = false;
    this.stats.snapshots += 1;
    this.opts.send({ type: "snapshot", id: m.id ?? null, server_time: this.now().toISOString(), truncated, assets });
  }

  private async onAuth(json: unknown): Promise<void> {
    const parsed = AuthSchema.safeParse(json);
    if (!parsed.success) return this.opts.send({ type: "error", error: "invalid_message", detail: "auth needs a token" });
    if (!this.opts.auth || this.opts.auth.mode === "off") return this.opts.send({ type: "error", error: "auth_off", detail: "this feed takes no sign-in" });
    const r = await this.opts.auth.signIn(parsed.data.token);
    if (!r.ok) {
      const error = r.error === "forbidden" ? "forbidden" : r.error === "unavailable" ? "auth_unavailable" : "unauthorized";
      return this.opts.send({ type: "error", error, detail: r.detail });
    }
    this.opts.send({ type: "signed_in", username: r.identity.username, expires_at: new Date(r.identity.expiresAt).toISOString() });
  }

  private inside(f: PositionFix): boolean {
    const s = this.sub!;
    if (s.sources && !s.sources.has(f.source)) return false;
    return s.bbox === null || bboxContains(s.bbox, f);
  }

  /** Changes from the cache. Keeps those this client should hear about. */
  onUpdate(fixes: PositionFix[]): void {
    if (!this.sub) return;
    for (const f of fixes) {
      if (this.inside(f) || this.known.has(f.asset_key) || this.pending.has(f.asset_key)) this.pending.set(f.asset_key, f);
    }
  }

  /** Sends what is pending as one delta frame. Called on the gateway's flush timer. */
  flush(): void {
    if (!this.sub || this.awaitingSnapshot || this.pending.size === 0) return;
    if (this.opts.bufferedAmount() > this.maxBuffered) {
      this.stats.skippedFlushes += 1;
      return;
    }
    const assets: PositionFix[] = [];
    const left: string[] = [];
    for (const [key, f] of this.pending) {
      if (this.inside(f)) {
        // Keep to the subscribed limit, as the snapshot does.
        if (!this.known.has(key) && this.known.size >= this.sub.limit) continue;
        this.known.add(key);
        assets.push(f);
      } else if (this.known.delete(key)) {
        left.push(key);
      }
    }
    this.pending.clear();
    if (assets.length === 0 && left.length === 0) return;
    this.stats.deltas += 1;
    this.stats.fixesSent += assets.length;
    this.opts.send({ type: "delta", server_time: this.now().toISOString(), assets, left });
  }

  heartbeat(): void {
    this.opts.send({ type: "heartbeat", server_time: this.now().toISOString() });
  }
}
