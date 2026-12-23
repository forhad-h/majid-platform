# ADR 0010: Edge agent with store-and-forward and signed fixes

Date: 2026-12-23 · Status: accepted

## Context

Plan 11: vehicles lose coverage. An edge agent has to keep every fix while offline
(up to 72 hours), upload the backlog in order on reconnect, and sign each fix so the
platform can tell a device's own data from anything altered on the way or sent by
someone else.

## Decisions

1. **Signatures in the shared package.** Signing position events is useful to every
   platform that takes fixes from devices, so it lives in `bayt-al-hikma/signing`
   (0.7.0): Ed25519 over canonical bytes (fields except `signature` and
   `schema_version`, `ts` as UTC milliseconds, nulls dropped, keys sorted). That form
   survives v1 JSON and v2 Protobuf, so a fix verifies anywhere downstream, not only
   at the gateway. Web Crypto only, no dependency.
2. **Verify at the gateway, all or nothing.** A device registered with a public key
   must sign every fix; the gateway verifies after filing the fix under the device's
   registered identity (ADR 0009), so a signature only verifies for the asset the
   device is. If any fix in a request fails, the whole request is refused (422) and
   nothing is published. The signature travels on and is stored in
   `telemetry.signature`. Devices without a key are unchanged.
3. **Record first, upload later.** The agent writes each signed fix to an SQLite
   buffer (WAL, `synchronous = FULL`) before it tries any network, so a fix exists on
   disk even if the agent crashes the next moment. The uploader reads oldest first,
   sends batches (500 by default) one at a time and deletes a batch only when the
   gateway answered 2xx. A batch's Idempotency-Key is its sequence range, so a batch
   resent after a lost response is answered from the gateway's store (plan 10) and
   not published twice; the event id (`device:seq`) and the writer's unique
   `(asset_id, ts)` catch anything else.
4. **What the uploader does with errors.** A network error, 408, 409, 429 or 5xx
   stops the round and keeps the backlog; any other 4xx (bad data, revoked device,
   bad signature) drops that batch, logged, so one bad batch can't block 72 hours of
   good ones. Fixes older than 72 hours are dropped from the buffer and counted.
5. **Node first.** The agent is a Node service sharing the simulator's street-grid
   vehicle (plan 06). `node:sqlite` (Node 22) keeps it dependency-free; it prints an
   experimental-feature warning. A Rust agent for small devices can follow with the
   same buffer schema, wire format and signing.

## Consequences

- Keys: the private key stays on the device; the registry holds the public key. Key
  rotation is a registry update (and a new key on the device); fixes signed with the
  old key and still in the buffer are refused after it, so rotate after a flush.
- Clock: the agent stamps fixes with its own clock. A device with a bad clock signs
  bad times faithfully; plan 12's Lamport clocks address ordering between devices.
