import { request } from "node:https";
import type { SyncRequest, SyncResponse } from "@majid/edge-sync";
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

type PostJson = (url: string, body: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: unknown }>;

/** POSTs JSON over mTLS. Network errors throw; HTTP statuses are returned. */
export function httpsPoster(opts: Omit<HttpsSenderOptions, "url">): PostJson {
  return (url, payload, headers = {}) =>
    new Promise((resolve, reject) => {
      const u = new URL(url);
      const req = request(
        {
          host: u.hostname,
          port: u.port || 443,
          path: u.pathname,
          method: "POST",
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
      req.end(JSON.stringify(payload));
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
