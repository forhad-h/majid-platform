import { createTokenVerifier } from "bayt-al-hikma/auth";
import type { LiveAuth } from "./app.ts";

const MODES = ["off", "optional", "required"] as const;

/**
 * LIVE_GATEWAY_AUTH (off, optional or required; default optional when OIDC_ISSUER is
 * set, else off), OIDC_ISSUER, LIVE_GATEWAY_AUDIENCE (default majid-api, the token
 * the map already sends the query API) and LIVE_GATEWAY_ROLES (default: any user).
 */
export function liveAuthFromEnv(env: NodeJS.ProcessEnv = process.env): LiveAuth {
  const issuer = env.OIDC_ISSUER?.trim().replace(/\/$/, "");
  const mode = (env.LIVE_GATEWAY_AUTH?.trim() || (issuer ? "optional" : "off")) as LiveAuth["mode"];
  if (!MODES.includes(mode)) throw new Error(`LIVE_GATEWAY_AUTH must be one of ${MODES.join(", ")}, got ${mode}`);
  if (mode === "off") return { mode };
  if (!issuer) throw new Error(`LIVE_GATEWAY_AUTH=${mode} needs OIDC_ISSUER`);
  const list = (v: string | undefined) =>
    (v ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  const audience = list(env.LIVE_GATEWAY_AUDIENCE);
  const roles = list(env.LIVE_GATEWAY_ROLES);
  return {
    mode,
    verifier: createTokenVerifier({ issuer, audience: audience.length ? audience : ["majid-api"] }),
    ...(roles.length ? { roles } : {}),
  };
}
