import { request } from "node:https";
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

/** Posts `{ events }` to the gateway over mTLS. Network errors throw; HTTP statuses are returned. */
export function httpsSender(opts: HttpsSenderOptions): SendBatch {
  const u = new URL(opts.url);
  return (events, idempotencyKey) =>
    new Promise((resolve, reject) => {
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
          headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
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
      req.end(JSON.stringify({ events }));
    });
}
