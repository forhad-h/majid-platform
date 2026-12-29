# ADR 0015: A tamper-evident audit log of device changes

Date: 2026-12-24 · Status: accepted

## Context

Since plan 10 the device registry decides which certificates may send telemetry,
and since plan 11 which keys sign it. Registering, changing, revoking or
re-activating a device is the most sensitive change an operator makes, and nothing
recorded who made it. bayt-al-hikma 0.9.0 has a hash-chained audit log, which
al-Idrisi already uses.

## Decisions

1. **One `audit_log` table, append-only** (migration 0008): who (`actor`), what
   (`action`), on what (`resource_type`, `resource_id`), `details`, and each row's
   `prev_hash` and `hash`. Triggers refuse UPDATE, DELETE and TRUNCATE for every
   role, and PUBLIC loses those privileges.
2. **The shared chain.** Each row's hash is `bayt-al-hikma/audit`'s
   `sha256(prev_hash + "\n" + canonical JSON)` of the stored fields, the same scheme
   as al-Idrisi's log. `appendAudit` in `@majid/db` serialises appends with a
   transaction-scoped advisory lock; `verifyAuditLog` recomputes every hash and link.
3. **In the change's transaction.** `PgDeviceRegistry` writes `device.registered`,
   `device.updated`, `device.revoked` or `device.reactivated` in the same transaction
   as the change and its outbox event, so a change without its audit row cannot
   commit. Details keep the device's identity and policy, and a SHA-256 of its public
   key rather than the key.
4. **Who.** The registry is built with an actor; the devices CLI passes
   `cli:<user name>` (or `--actor`). `npm run devices -- audit [id]` lists the newest
   rows and says whether the whole chain still verifies.

## Consequences

- `tests/integration/device-audit.test.ts` checks the four actions and their actor,
  that UPDATE and DELETE are refused, and that a row changed with the trigger
  switched off is caught as a hash mismatch.
- The table is general: geofence changes and console edits can log to it next. Who
  the actor is still rests on the operator's word until there is a sign-in.

## Update, 2026-12-24: geofences, alerts and the dispatch console

The same log now records geofence changes (`geofence.created`, `.updated` with each
changed field before and after, `.deleted`), the first acknowledgement of an alert
(`alert.acknowledged`) and edits from the dispatch console
(`asset_state.edited`, with the console's id and the number of changes), each in the
transaction that makes the change. Vehicles' own state syncs are not logged; their
history is already in `edge_sync_log`. The query API has no sign-in yet, so the
actor is the name the caller sends in `x-majid-actor` (`api:<name>`, or
`api:anonymous`), recorded with `actor_verified: false` and the caller's address;
the map does not send a name yet. `npm run audit -- [type] [id]` lists any kind and
checks the chain.

## Update, 2026-12-25: signed-in callers

The query API now checks OIDC access tokens (Keycloak, Auth0, Entra ID, Cognito)
with the verifier shared in bayt-al-hikma 0.15.0 (`/auth`, moved there from
Nizam al-Mulk's operator sign-in). A change from a signed-in caller is recorded as
`user:<username>` with `actor_verified: true`, their subject (`sub`), display name
(`actor_name`) and address. `QUERY_API_AUTH` sets how strict it is:

- `off` (the default without `OIDC_ISSUER`): as before, `x-majid-actor`, unverified.
- `optional` (the default with `OIDC_ISSUER`): a token, when sent, must be valid;
  without one, as `off`.
- `writes` (production): every change (geofences, alert acknowledgements, console
  edits) needs a valid token with a write role (`QUERY_API_WRITE_ROLES`, default
  `dispatcher,admin`; Keycloak realm or client roles, or a `roles`/`groups` claim);
  reads stay open. 401 without a valid token, 403 without the role.
- `all`: reads need a token too.

Gaps: cross-origin browsers can't send the token (no CORS preflight; the map goes
through its own proxy); devices and the edge sync still identify themselves by
certificate, not by a person.

## Update, 2026-12-29: sign-in on the map

The map signs dispatchers in (OIDC code flow with PKCE) when it is built with
`VITE_OIDC_ISSUER`: a Sign in button and the signed-in name in the panel, and
"Sign in to draw geofences" in place of the draw tool until then. Its requests
carry the access token, renewed in the background. The session logic is shared in
bayt-al-hikma 0.16.0 (`/auth-browser`, moved there from Nizam al-Mulk's React
`AuthProvider`); the map only wires it to oidc-client-ts and React. `make auth-up`
starts a dev Keycloak on :8180 with the realm in `infra/keycloak` (dana and omar
may draw, vera only watches; password `majid-demo`; a password-grant client
`majid-dev-cli` for scripts, development only). CI runs the query API with
`QUERY_API_AUTH=writes`, signs in as dana on the map, draws a geofence, waits for
its alert, and checks that the audit log names `user:dana`, verified.

Still open: the map's issuer is fixed at build time (a runtime setting would let
one image serve several environments); the live WebSocket feed does not check
tokens (it only reads).

## Update, 2026-12-29: acknowledging and dispatching from the map

The alerts panel has an Acknowledge button on each open alert, and each alert
opens its vehicle. The vehicle panel shows its dispatch state (status, driver,
cargo, the last notes, and any field edited in two places at once) and, for a
signed-in user, a form to change the status and driver and add a note. The form
sends plain fields (`PATCH /v1/assets/:key/state`); the server turns them into an
Automerge change by the console's own actor (`console:map`) and merges it like any
edge's sync (`PgEdgeSync.edit`), so the van picks the edit up on its next sync and
the replay tool still rebuilds the same state. Each edit is audited as
`asset_state.edited` with the fields it changed. CI signs in as dana, acknowledges
the alert her geofence raised, sets that van to loading with a note, and checks all
three audit rows name `user:dana`, verified. A console that must work offline still
syncs Automerge changes itself (`POST .../state/sync`).

one image serve several environments); the dispatch console's edits and alert
acknowledgements have no buttons on the map yet, so only the API exercises them
signed in; the live WebSocket feed does not check tokens (it only reads).

## Update, 2026-12-29: the map's issuer at start

The map reads its sign-in settings when it starts, from `/config.js`
(`window.__MAJID_CONFIG__`), loaded before the app. The map image's nginx writes
that file from its environment (`OIDC_ISSUER`, `OIDC_CLIENT_ID`, never cached), and
the chart sets them from `web.oidc.issuer` and `web.oidc.clientId`, so one image
serves every environment; the build argument is gone. A runtime value wins over
`VITE_OIDC_ISSUER`, which still serves development (`public/config.js` is empty
there). The kind demo installs with an issuer and checks `/config.js` carries it.
