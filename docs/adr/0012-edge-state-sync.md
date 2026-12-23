# ADR 0012: Edge asset state as Automerge documents

Date: 2026-12-23 · Status: accepted

## Context

Plan 12: a vehicle's agent keeps working offline (ADR 0010), and so may a dispatcher.
Both change what the platform knows about a vehicle beyond its position: whether it
is moving, who drives it, what it carries, notes. When they reconnect, their changes
must merge to one state, the same whichever side syncs first, and the merge must be
explainable afterwards.

## Decisions

1. **Automerge documents.** Each asset has one Automerge document (`asset_state`):
   `status`, `driver`, `odometer_km`, `cargo` and `notes` lists, and room for more.
   Automerge merges are commutative, so order never changes the result. Concurrent
   writes to one field keep a single deterministic winner and the other values as a
   conflict, which the server reports (`conflicts` in the sync answer and the state
   endpoint); list items from both sides are kept.
2. **A shared first change.** Every new document starts from the same skeleton change
   (fixed actor and time), so two edges that start offline, before ever reaching the
   server, share their `cargo` and `notes` lists instead of creating two competing
   ones. Each device then writes with its own actor (from its device id).
3. **Exchange by heads, in the shared package.** The edge sends its Lamport time, its
   heads and the changes since the server heads it last saw; the server merges them
   and answers with the changes the edge lacks and its own Lamport time. The helpers
   (`changesSince`, `mergeChanges`, `LamportClock`, `replayOrders`) are general, so
   they live in `bayt-al-hikma/crdt` (0.10.0) with Automerge as an optional peer.
4. **Lamport times label the log.** Each edge ticks its clock on a local change and
   jumps past the server's time on every answer; the server keeps the highest time
   per asset. `edge_sync_log` (from the core schema, extended in migration 0007)
   records every sync that brought new changes, with the edge's time, the changes,
   heads before and after, and conflicts, in arrival order (`seq`). Automerge, not
   the Lamport time, decides conflicts; the time orders and explains the log.
5. **Who may change what.** The vehicle's agent syncs through the mTLS gateway
   (`POST /v1/edge/sync`) and can only change the asset its device is registered
   for. The dispatch console syncs through the query API
   (`POST /v1/assets/:key/state/sync`), which, like the rest of the query API, has
   no authentication yet. `GET /v1/assets/:key/state` shows the merged state.
6. **Replay tool.** `npm run edge-replay` merges two divergent edges in both orders
   and prints the same state; `--asset KEY` replays every stored sync for an asset in
   every order (up to 120) and checks the result against the stored state.

## Consequences

- Demo (`tests/integration/edge-sync.test.ts`): the van's agent and a console both
  change the van offline (the agent restarts in between), then sync in turn; both
  end with the server's state, `status` is reported as a conflict, and the replay of
  the log matches the stored state.
- One device per asset stays the rule from plan 10, so a second device on the same
  vehicle (a driver's tablet) needs that rule changed first.
- Documents only grow; compaction (Automerge `save` already compresses) and a cap on
  notes come later if they get large.
