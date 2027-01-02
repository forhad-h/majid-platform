# ADR 0009: Gateway hardening: device certificates, shared idempotency, rate limits

Date: 2026-12-23 · Status: accepted

## Context

Plan 10: the HTTP gateway accepted anyone's telemetry for any asset, its idempotency
cache lived in one process, and nothing limited a noisy client. The plan asks for
mTLS with per-device certificates, a device registry, Redis-backed idempotency so any
replica answers a retry, and rate limits.

## Decisions

1. **mTLS at the gateway itself.** With `GATEWAY_TLS=mtls` the gateway serves HTTPS,
   requires a client certificate and rejects any not signed by the device CA during
   the handshake, before a request exists. Terminating TLS in the gateway (not a
   proxy in front) keeps the certificate's identity in the request without trusting
   a forwarded header. Plain HTTP stays the default for development and load tests.
2. **A device registry in Postgres.** `devices` maps a certificate's common name to
   the source, external id and asset type it reports as. The gateway files every fix
   under that identity and refuses a fix that names another asset (403), the same
   rule the MQTT bridge applies to topics (ADR 0006). A device can be revoked, can
   be pinned to one certificate by its SHA-256 fingerprint, and can have its own rate.
   Lookups are cached for 30 s, so a revoke takes effect within 30 s.
3. **Idempotency in Redis with an atomic claim.** `SET key NX PX` claims an
   Idempotency-Key for one request; others with the same key and body wait for its
   answer (up to 10 s, then 409) or replay it, on any replica. A claim expires after
   30 s, so a replica that dies mid-request doesn't block the key; a 5xx answer
   releases the key, so the client's retry runs again; answers are kept 24 h. With
   devices, keys are per device, so two devices can't collide or read each other's
   answers.
4. **Rate limits per device, shared.** A fixed one-second window per device in Redis
   (`INCR` with a short expiry), 50 requests a second by default and per device from
   the registry, answering 429 with `Retry-After`. Without mTLS there is no device to
   count, and all load-test clients share one address, so limits are off unless
   `GATEWAY_RATE_LIMIT_RPS` is set.
5. **A dev PKI script.** `scripts/dev-pki.sh` makes a P-256 device CA, a gateway
   certificate for localhost and device certificates with OpenSSL. Production would
   issue device certificates from a real CA (and short-lived ones from a device
   enrolment service); the gateway only needs the CA certificate.

## Consequences

- MQTT devices are not covered yet: EMQX needs the same CA, `peer_cert_as_username`
  and topic ACLs (`fleet/${username}/telemetry`), a follow-up to this plan.
- Revocation is by registry status, not CRLs or OCSP; a stolen certificate is
  stopped by revoking the device (or by the pin, once the device gets a new one).

## Update 2027-01-01: requests that arrive during a send go together

The CI load test (16 users, 100 fixes a request) twice reached the 500 ms limit
for its slowest 1% (517 ms and 601 ms). The cause was the producer, not the
runner: the idempotent producer allows one request to a broker at a time, so
every HTTP request's send queued behind the others. With 16 users, a request
waited for up to 15 other sends, and one slow acknowledgement (Redpanda writes each batch to disk before it
acknowledges) held up all of them.

The gateway now publishes through `CoalescingSender` from bayt-al-hikma 0.25.0
(`bayt-al-hikma/produce`): the first request goes at once, and every request
that arrives while it is in flight goes in the next send, as one batch. A
request now waits for at most the send in flight and its own, and each still
gets its answer only once its fixes are acknowledged. On the 4-CPU sandbox the
load test went from about 32,000 to about 41,000 fixes a second, with the
median from 47 to 35 ms and the slowest 1% from about 72 to about 60 ms. The
500 ms limit is unchanged.

A CPU profile under load puts about 45% of the gateway's time in kafkajs's
record encoding and key hashing, 25% in the gateway's own checks and 14% in
the Protobuf encoding; those are the next places to look if more throughput
is needed.

## Update 2027-01-02: mTLS on in the production settings

The gateway's mTLS listener existed, but the prod overlay never turned it on or
mounted its certificates, and with it on the probes could not have passed (they
can't present a device certificate). The chart now has
`services.ingest-gateway.mtls` (the certificates from a Secret: tls.crt, tls.key,
ca.crt), which needs `healthPort` so the probes ask the plain health port, and
`servicePort`; the prod overlay turns it on behind an internet-facing NLB that
passes TLS through (8443 for devices, 9080 for the health checks).
`scripts/gateway-mtls-kind.sh` runs it that way in CI, on kind, calling from
outside the cluster: a registered, pinned device's fix is accepted and reaches the
query API, a certificate from the CA whose device isn't registered gets 403, a
client without a certificate doesn't get past the handshake, and the health port
answers `/readyz` in plain HTTP.

## Update 2027-01-02: certificates rotated without a restart

The gateway read its certificate, key and device CA once, at start, so rotating
them meant restarting every gateway and dropping its connections. It now reads the
three files again every 10 s (`GATEWAY_TLS_RELOAD_SECONDS`), with bayt-al-hikma's
`/tls-reload` (0.28.1). A set counts as usable when the key matches the
certificate, every CA parses, and Node builds a context from them. A usable
changed set goes on the running server with `setSecureContext`: the next
connections get it, and open ones finish on the old one. The server also gets new
session ticket keys, so no client resumes a session made before the change. A set
caught half written (a new certificate beside the old key) is logged and skipped
until it is whole.

To rotate in production, put the new files in the same Secret
(`majid-gateway-tls`). The kubelet updates the mount within about a minute, with no
rollout and no restart. To move devices to a new device CA, put both CAs in
`ca.crt` until every device has a certificate from the new one, then drop the old
CA.

Checks:
- The integration test swaps the files on a running gateway: the next connection
  gets the new certificate, and device certificates are still checked.
- `scripts/gateway-mtls-kind.sh` replaces the Secret on kind while a device posts
  every half second on new connections. The device moves to the new certificate
  with no failed request, and the gateway pod doesn't restart.
