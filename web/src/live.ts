import { fetchLatest, type AssetPosition, type ViewBox } from "./api.ts";
import { clockSkewMs } from "./motion.ts";
import { viewBoxContains, viewBoxKey } from "./viewport.ts";

/**
 * Keeps the map's assets current. It subscribes to the live gateway over WebSocket
 * for the visible box (a snapshot, then deltas as fixes arrive). While the socket is
 * down it polls the query API instead, and keeps trying to reconnect with backoff.
 */
export type FeedMode = "connecting" | "live" | "polling";

export interface FeedState {
  mode: FeedMode;
  /** True when push is configured; false when the map polls by choice. */
  pushEnabled: boolean;
  assets: AssetPosition[];
  truncated: boolean;
  /** Why the last poll failed, if it did. */
  error: string | null;
  /** When the browser last heard anything about positions (ms, browser clock). */
  updatedAt: number | null;
  /** Server clock minus browser clock. */
  skewMs: number;
}

export interface LiveFeedOptions {
  /** ws:// or wss:// URL of the gateway's /v1/live, or null to poll only. */
  liveUrl: string | null;
  apiBase: string;
  pollMs: number;
  maxAgeSeconds: number;
  WebSocketImpl?: { new (url: string): WebSocket };
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Backoff for reconnects: first delay and cap (ms). */
  reconnectMs?: [first: number, max: number];
  connectTimeoutMs?: number;
  /**
   * The signed-in user's access token, or null when signed out. Sent to the gateway
   * on connect and again before it expires, and with each poll of the query API.
   */
  token?: () => Promise<string | null>;
}

type ServerMessage =
  | { type: "hello"; server_time: string; heartbeat_ms: number; auth?: "off" | "optional" | "required" }
  | { type: "signed_in"; username: string; expires_at: string }
  | { type: "snapshot"; id: number | null; server_time: string; truncated: boolean; assets: AssetPosition[] }
  | { type: "delta"; server_time: string; assets: AssetPosition[]; left: string[] }
  | { type: "heartbeat"; server_time: string }
  | { type: "error"; error: string; detail: string };

export class LiveFeed {
  private readonly assets = new Map<string, AssetPosition>();
  private view: ViewBox | null | undefined = undefined;
  private mode: FeedMode;
  private truncated = false;
  private error: string | null = null;
  private updatedAt: number | null = null;
  private skewMs = 0;
  private state: FeedState;
  private readonly listeners = new Set<() => void>();

  private ws: WebSocket | null = null;
  private subId = 0;
  private attempts = 0;
  private heartbeatMs = 10_000;
  private lastMessageAt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private renewTimer: ReturnType<typeof setTimeout> | null = null;
  private feedAuth: "off" | "optional" | "required" = "off";
  /** Who the gateway knows this connection as, or null. */
  signedInAs: string | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollAbort: AbortController | null = null;
  private housekeepingTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = true;
  private readonly now: () => number;

  constructor(private readonly opts: LiveFeedOptions) {
    this.now = opts.now ?? Date.now;
    this.mode = opts.liveUrl ? "connecting" : "polling";
    this.state = this.buildState();
  }

  getState = (): FeedState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    // Drop assets that went stale or out of view, and notice a silent socket.
    this.housekeepingTimer = setInterval(() => this.housekeeping(), 1000);
    if (this.opts.liveUrl) this.connect();
    else this.startPolling();
  }

  stop(): void {
    this.stopped = true;
    for (const t of [this.reconnectTimer, this.connectTimer, this.renewTimer]) if (t) clearTimeout(t);
    if (this.housekeepingTimer) clearInterval(this.housekeepingTimer);
    this.reconnectTimer = this.connectTimer = this.housekeepingTimer = this.renewTimer = null;
    this.stopPolling();
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  /** The padded box the map shows, or null for the whole world. */
  setView(view: ViewBox | null): void {
    if (this.view !== undefined && viewBoxKey(this.view) === viewBoxKey(view)) return;
    this.view = view;
    this.pruneOutside();
    if (this.ws && this.ws.readyState === 1) this.sendSubscribe();
    if (this.pollTimer) void this.poll();
    this.emit();
  }

  /**
   * The user signed in, out or got a new token: send it to the gateway now, or
   * reconnect at once when the gateway closed a connection that had none.
   */
  renewSignIn(): void {
    if (this.stopped) return;
    if (this.ws && this.ws.readyState === 1) {
      void this.sendAuth(this.ws).then(() => {
        if (this.view !== undefined && this.mode !== "live") this.sendSubscribe();
      });
    } else if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.attempts = 0;
      this.connect();
    }
    if (this.pollTimer) void this.poll();
  }

  /** Sends the current token, if any; resolves once it is on the wire. */
  private async sendAuth(ws: WebSocket): Promise<boolean> {
    const token = await this.opts.token?.().catch(() => null);
    if (!token || this.ws !== ws || ws.readyState !== 1) return false;
    ws.send(JSON.stringify({ type: "auth", token }));
    return true;
  }

  private connect(): void {
    if (this.stopped || !this.opts.liveUrl) return;
    const Impl = this.opts.WebSocketImpl ?? WebSocket;
    let ws: WebSocket;
    try {
      ws = new Impl(this.opts.liveUrl);
    } catch {
      this.onSocketGone();
      return;
    }
    this.ws = ws;
    this.connectTimer = setTimeout(() => ws.close(), this.opts.connectTimeoutMs ?? 5000);
    ws.onopen = () => {
      if (this.connectTimer) clearTimeout(this.connectTimer);
      this.connectTimer = null;
      this.lastMessageAt = this.now();
      // The token goes first; the gateway holds a subscribe sent behind it until it is checked.
      if (!this.opts.token) {
        if (this.view !== undefined) this.sendSubscribe();
        return;
      }
      void this.sendAuth(ws).then(() => {
        if (this.ws === ws && this.view !== undefined) this.sendSubscribe();
      });
    };
    ws.onmessage = (e: MessageEvent) => {
      if (this.ws !== ws) return;
      try {
        this.handle(JSON.parse(String(e.data)) as ServerMessage);
      } catch {
        // A frame we can't read; the next snapshot or delta puts things right.
      }
    };
    ws.onclose = (e?: CloseEvent) => {
      if (this.ws !== ws) return;
      this.signedInAs = null;
      if (e?.code === 4401 || e?.code === 4403) {
        this.error = e.code === 4403 ? "Your account may not watch live positions" : "Sign in to see live positions";
      }
      this.ws = null;
      this.onSocketGone();
    };
    ws.onerror = () => ws.close();
  }

  private onSocketGone(): void {
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
    if (this.stopped) return;
    this.startPolling();
    const [first, max] = this.opts.reconnectMs ?? [1000, 30_000];
    const delay = Math.min(max, first * 2 ** this.attempts) * (0.75 + Math.random() * 0.5);
    this.attempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private sendSubscribe(): void {
    this.subId += 1;
    const v = this.view ?? null;
    this.ws?.send(
      JSON.stringify({
        type: "subscribe",
        id: this.subId,
        bbox: v ? [v.minLon, v.minLat, v.maxLon, v.maxLat] : null,
        max_age: this.opts.maxAgeSeconds,
      }),
    );
  }

  private handle(m: ServerMessage): void {
    const received = this.now();
    this.lastMessageAt = received;
    if ("server_time" in m) this.skewMs = clockSkewMs(m.server_time, received);
    switch (m.type) {
      case "hello":
        if (m.heartbeat_ms > 0) this.heartbeatMs = m.heartbeat_ms;
        this.feedAuth = m.auth ?? "off";
        return;
      case "signed_in": {
        this.signedInAs = m.username;
        // Renew a minute before the token runs out (getAccessToken renews it when it is close).
        if (this.renewTimer) clearTimeout(this.renewTimer);
        const inMs = Math.max(5_000, Date.parse(m.expires_at) - (received + this.skewMs) - 60_000);
        this.renewTimer = setTimeout(() => {
          this.renewTimer = null;
          this.renewSignIn();
        }, Math.min(inMs, 2 ** 31 - 1));
        return;
      }
      case "snapshot":
        if (m.id !== this.subId) return; // answer to an older view
        this.replace(m.assets, m.truncated);
        this.attempts = 0;
        this.mode = "live";
        this.error = null;
        this.stopPolling();
        this.updatedAt = received;
        this.emit();
        return;
      case "delta": {
        for (const a of m.assets) {
          const prev = this.assets.get(a.asset_key);
          if (!prev || Date.parse(prev.ts) <= Date.parse(a.ts)) this.assets.set(a.asset_key, a);
        }
        for (const key of m.left) this.assets.delete(key);
        this.updatedAt = received;
        this.emit();
        return;
      }
      case "heartbeat":
        // Nothing moved, but the feed is alive and current.
        if (this.mode === "live") {
          this.updatedAt = received;
          this.emit();
        }
        return;
      case "error":
        if (m.error === "unauthorized" && this.feedAuth === "required") {
          this.error = "Sign in to see live positions";
          this.emit();
        }
        console.warn(`live gateway: ${m.error}: ${m.detail}`);
        return;
    }
  }

  private replace(assets: AssetPosition[], truncated: boolean): void {
    this.assets.clear();
    for (const a of assets) this.assets.set(a.asset_key, a);
    this.truncated = truncated;
  }

  private startPolling(): void {
    if (this.pollTimer || this.stopped) return;
    this.mode = "polling";
    this.pollTimer = setInterval(() => void this.poll(), this.opts.pollMs);
    void this.poll();
    this.emit();
  }

  private stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.pollAbort?.abort();
    this.pollAbort = null;
  }

  private async poll(): Promise<void> {
    if (this.view === undefined || !this.pollTimer) return;
    this.pollAbort?.abort();
    const abort = new AbortController();
    this.pollAbort = abort;
    try {
      const r = await fetchLatest(
        this.opts.apiBase,
        { bbox: this.view, maxAgeSeconds: this.opts.maxAgeSeconds },
        abort.signal,
        this.opts.fetchImpl,
        await this.authHeader(),
      );
      if (abort.signal.aborted || this.mode !== "polling") return;
      const received = this.now();
      this.skewMs = clockSkewMs(r.server_time, received);
      this.replace(r.assets, r.truncated);
      this.error = null;
      this.updatedAt = received;
    } catch (e) {
      if (abort.signal.aborted) return;
      this.error = (e as Error).message;
    }
    this.emit();
  }

  private async authHeader(): Promise<Record<string, string>> {
    const token = await this.opts.token?.().catch(() => null);
    return token ? { authorization: `Bearer ${token}` } : {};
  }

  private housekeeping(): void {
    // No frame for three heartbeats: the connection is dead even if the socket says open.
    if (this.ws && this.ws.readyState === 1 && this.now() - this.lastMessageAt > 3 * this.heartbeatMs) this.ws.close();
    const cutoff = this.now() + this.skewMs - this.opts.maxAgeSeconds * 1000;
    let changed = false;
    for (const [key, a] of this.assets) {
      if (Date.parse(a.ts) < cutoff) changed = this.assets.delete(key) || changed;
    }
    if (changed) this.emit();
  }

  private pruneOutside(): void {
    if (!this.view) return;
    for (const [key, a] of this.assets) if (!viewBoxContains(this.view, a.lon, a.lat)) this.assets.delete(key);
  }

  private buildState(): FeedState {
    return {
      mode: this.mode,
      pushEnabled: this.opts.liveUrl !== null,
      assets: [...this.assets.values()],
      truncated: this.truncated,
      error: this.error,
      updatedAt: this.updatedAt,
      skewMs: this.skewMs,
    };
  }

  private emit(): void {
    this.state = this.buildState();
    for (const l of this.listeners) l();
  }

  /** For tests and the browser smoke test. */
  has(key: string): boolean {
    return this.assets.has(key);
  }
}

/** Turns "/live" or a full URL into a ws(s):// URL for this page. */
export function resolveLiveUrl(path: string, pageHref: string): string {
  const u = new URL(path, pageHref);
  if (u.protocol === "http:") u.protocol = "ws:";
  else if (u.protocol === "https:") u.protocol = "wss:";
  return u.toString();
}
