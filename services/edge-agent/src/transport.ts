import { request } from "node:https";
import type { SyncRequest, SyncResponse } from "@majid/edge-sync";
import { EndpointPool, parseEndpoints, withFailover, type Endpoint, type SwitchEvent } from "bayt-al-hikma/failover";
import type { SendBatch } from "./uploader.ts";

export interface HttpsSenderOptions {
  /** The gateway's telemetry endpoint, e.g. https://localhost:8080/v1/telemetry. */
  url: string;
  /** The CA that signed the gateway's certificate. */
  ca: Buffer;
  /** The device's certificate and key (mTLS). */
  cert: Buffer;
  key: Buffer;
  timeoutMs?: number;
}

type HttpResult = { status: number; body: unknown };
type PostJson = (url: string, body: unknown, headers?: Record<string, string>) => Promise<HttpResult>;
type TlsOptions = Omit<HttpsSenderOptions, "url">;

/** POSTs JSON over mTLS. Network errors throw; HTTP statuses are returned. */
export function httpsPoster(opts: TlsOptions): PostJson {
  return (url, payload, headers = {}) => httpsRequest(opts, "POST", url, payload, headers);
}

function httpsRequest(
  opts: TlsOptions,
  method: "GET" | "POST",
  url: string,
  payload?: unknown,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = request(
      {
        host: u.hostname,
        port: u.port || 443,
        path: u.pathname,
        method,
        signal,
        ca: opts.ca,
        cert: opts.cert,
        key: opts.key,
        timeout: opts.timeoutMs ?? 15_000,
        headers: { "content-type": "application/json", ...headers },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let body: unknown = text;
          try {
            body = text ? JSON.parse(text) : undefined;
          } catch {
            // not JSON; keep the text
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("gateway timed out")));
    req.on("error", reject);
    req.end(payload === undefined ? undefined : JSON.stringify(payload));
  });
}

/** Posts `{ events }` to the gateway over mTLS. Network errors throw; HTTP statuses are returned. */
export function httpsSender(opts: HttpsSenderOptions): SendBatch {
  const post = httpsPoster(opts);
  return (events, idempotencyKey) => post(opts.url, { events }, { "idempotency-key": idempotencyKey });
}

export type SyncSender = (req: SyncRequest) => Promise<SyncResponse>;

/** Sends an asset-state sync to the gateway (`/v1/edge/sync`); throws unless it answers 200. */
export function httpsSyncSender(opts: HttpsSenderOptions): SyncSender {
  const post = httpsPoster(opts);
  return async (req) => {
    const r = await post(opts.url, req);
    if (r.status !== 200) throw new Error(`sync refused: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body as SyncResponse;
  };
}

// ---------------------------------------------------------------------------
// Several regional gateways (plan 16)

/** A region's gateway answered but can't take the request now (5xx), so the next region gets it. */
export class RegionUnavailable extends Error {
  constructor(
    readonly region: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(`${region} answered ${status}`);
    this.name = "RegionUnavailable";
  }
}

export interface GatewayPoolOptions {
  /** `name=url,name=url`, telemetry endpoints in order of preference. */
  urls: string;
  tls: TlsOptions;
  /** Health-check interval; default 2,000 ms. */
  intervalMs?: number;
  onSwitch?: (event: SwitchEvent<Endpoint>) => void;
}

/**
 * The regional gateways, health-checked on `/readyz` over the device's mTLS
 * identity. A gateway that refuses connections, times out or answers 5xx is marked
 * down at once and the next region takes over; the preferred region gets the
 * traffic back after three passing checks.
 */
export function gatewayPool(opts: GatewayPoolOptions): EndpointPool<Endpoint> {
  const tls = {
    ...opts.tls,
    timeoutMs: Math.min(opts.tls.timeoutMs ?? 5_000, 5_000),
  };
  return new EndpointPool(parseEndpoints(opts.urls), {
    check: async (e, signal) => (await httpsRequest(tls, "GET", new URL("/readyz", e.url).toString(), undefined, {}, signal)).status === 200,
    intervalMs: opts.intervalMs ?? 2_000,
    timeoutMs: 1_500,
    failAfter: 2,
    recoverAfter: 3,
    onSwitch: opts.onSwitch,
  });
}

/**
 * Sends a batch to the active region and moves down the list when a region is
 * down or answers 5xx. The batch keeps its Idempotency-Key, but each region keeps
 * its own key store: a batch whose answer was lost in one region can be published
 * again in the next. The writer stores a fix once per (asset, time), so the copy
 * is dropped there.
 */
export function failoverSender(pool: EndpointPool<Endpoint>, tls: TlsOptions): SendBatch {
  const post = httpsPoster({ ...tls, timeoutMs: tls.timeoutMs ?? 5_000 });
  return async (events, idempotencyKey) => {
    const { endpoint, result } = await withFailover(pool, async (e) => {
      const r = await post(e.url, { events }, { "idempotency-key": idempotencyKey });
      if (r.status >= 500) throw new RegionUnavailable(e.name, r.status, r.body);
      return r;
    });
    return { ...result, region: endpoint.name };
  };
}

/** The state sync, sent to whichever region is active. */
export function failoverSyncSender(pool: EndpointPool<Endpoint>, tls: TlsOptions): SyncSender {
  const post = httpsPoster(tls);
  return async (req) => {
    const { result } = await withFailover(pool, async (e) => {
      const r = await post(new URL("/v1/edge/sync", e.url).toString(), req);
      if (r.status >= 500) throw new RegionUnavailable(e.name, r.status, r.body);
      return r;
    });
    if (result.status !== 200) throw new Error(`sync refused: ${result.status} ${JSON.stringify(result.body)}`);
    return result.body as SyncResponse;
  };
}
