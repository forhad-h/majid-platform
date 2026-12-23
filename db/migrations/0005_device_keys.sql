-- Plan 11: a device's Ed25519 public key (raw 32 bytes, base64). When set, the
-- gateway accepts only fixes signed with the matching private key.
ALTER TABLE devices ADD COLUMN public_key TEXT;
