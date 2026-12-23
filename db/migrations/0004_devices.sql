-- Plan 10: devices allowed to send telemetry through the gateway with a client
-- certificate. `device_id` is the certificate's common name; the gateway reports
-- every fix a device sends under the source and external id registered here.
CREATE TABLE devices (
  device_id        TEXT PRIMARY KEY,
  source           TEXT NOT NULL,
  external_id      TEXT NOT NULL,
  asset_type       TEXT NOT NULL DEFAULT 'vehicle',
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  -- Optional pin: SHA-256 fingerprint of the one certificate this device may use.
  cert_fingerprint TEXT,
  -- Requests per second; NULL means the gateway default.
  rate_limit_rps   INTEGER CHECK (rate_limit_rps > 0),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (source, external_id)
);
