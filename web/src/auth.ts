/**
 * Sign-in on the map: OIDC code flow with PKCE against the provider in
 * VITE_OIDC_ISSUER (the dev stack's Keycloak by default in `make auth-up`). The
 * session logic is bayt-al-hikma's shared browser sign-in (from Nizam al-Mulk);
 * this file only wires it to oidc-client-ts and React.
 */
import { useSyncExternalStore } from "react";
import { UserManager, WebStorageStateStore } from "oidc-client-ts";
import { createBrowserAuth, oidcClientSettings, type BrowserAuth, type SessionState } from "bayt-al-hikma/auth-browser";
import { config } from "./config.ts";

/** The map's session, or null when sign-in is off (no VITE_OIDC_ISSUER). */
export const auth: BrowserAuth | null = config.oidcIssuer
  ? createBrowserAuth(
      new UserManager({
        ...oidcClientSettings({ issuer: config.oidcIssuer, clientId: config.oidcClientId, origin: window.location.origin }),
        userStore: new WebStorageStateStore({ store: window.sessionStorage }),
      }),
    )
  : null;

const off: SessionState = { status: "signed-out", user: null };

/** The session, re-rendering on every change. */
export function useSession(): SessionState & { enabled: boolean } {
  const state = useSyncExternalStore(
    (onChange) => auth?.subscribe(onChange) ?? (() => undefined),
    () => auth?.state ?? off,
  );
  return { ...state, enabled: auth !== null };
}

/** `Authorization` for the query API when signed in; nothing otherwise. */
export async function authHeaders(): Promise<Record<string, string>> {
  if (!auth || auth.state.status !== "signed-in") return {};
  try {
    return { authorization: `Bearer ${await auth.getAccessToken()}` };
  } catch {
    return {};
  }
}

/** The access token for the live feed, renewed when under two minutes are left; null when signed out. */
export async function accessToken(): Promise<string | null> {
  if (!auth || auth.state.status !== "signed-in") return null;
  try {
    return await auth.getAccessToken(120);
  } catch {
    return null;
  }
}

export const currentPath = () => `${window.location.pathname}${window.location.search}`;
