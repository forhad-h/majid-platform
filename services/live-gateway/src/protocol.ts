import { z } from "zod";
import type { PositionFix } from "@majid/positions";

/**
 * The live map protocol, JSON text frames over `GET /v1/live`.
 *
 * Client → server
 *   auth       { type, token }   an OIDC access token: first when the feed asks for
 *              sign-in (hello.auth is "required"), and again whenever the client
 *              renews it, before it expires
 *   subscribe  { type, id?, bbox: [minLon,minLat,maxLon,maxLat] | null, max_age?, sources?, limit? }
 *              Sent after connecting and again whenever the view changes. A bbox with
 *              minLon > maxLon crosses the antimeridian, as in the query API.
 *
 * Server → client
 *   hello      { type, server_time, flush_ms, heartbeat_ms, auth: off | optional | required }
 *   signed_in  { type, username, expires_at }                answer to a good auth
 *              With auth required, a connection that hasn't signed in within 10 s, or
 *              whose token expired without a renewal, is closed with 4401; a caller
 *              without a needed role with 4403.
 *   snapshot   { type, id, server_time, truncated, assets }   answer to each subscribe
 *   delta      { type, server_time, assets, left }            changes since the last frame;
 *              `left` lists assets that moved out of the subscribed box
 *   heartbeat  { type, server_time }                          every heartbeat_ms
 *   error      { type, error, detail }                        a bad message; the socket stays open
 */
const SOURCE = /^[A-Za-z0-9._:-]{1,64}$/;
const lon = z.number().min(-180).max(180);
const lat = z.number().min(-90).max(90);

export const SubscribeSchema = z
  .object({
    type: z.literal("subscribe"),
    id: z.number().int().min(0).optional(),
    bbox: z
      .tuple([lon, lat, lon, lat])
      .refine(([, minLat, , maxLat]) => minLat <= maxLat, "minLat must not be greater than maxLat")
      .nullable(),
    max_age: z.number().int().min(1).max(3600).default(900),
    sources: z.array(z.string().regex(SOURCE)).min(1).max(20).optional(),
    limit: z.number().int().min(1).optional(),
  })
  .strict();

export type SubscribeMessage = z.infer<typeof SubscribeSchema>;

export const AuthSchema = z
  .object({
    type: z.literal("auth"),
    token: z.string().min(1).max(16_384),
  })
  .strict();

export type ServerMessage =
  | { type: "hello"; server_time: string; flush_ms: number; heartbeat_ms: number; auth: "off" | "optional" | "required" }
  | { type: "signed_in"; username: string; expires_at: string }
  | { type: "snapshot"; id: number | null; server_time: string; truncated: boolean; assets: PositionFix[] }
  | { type: "delta"; server_time: string; assets: PositionFix[]; left: string[] }
  | { type: "heartbeat"; server_time: string }
  | { type: "error"; error: string; detail: string };
