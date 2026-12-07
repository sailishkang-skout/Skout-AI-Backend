-- Public API security review F-6: live keys sign each request (HMAC) instead of sending the key, so a request
-- sent over plain HTTP carries nothing an eavesdropper can reuse. To check a signature the API needs the key
-- itself, so new keys keep it encrypted (AES-256-GCM with API_KEY_ENCRYPTION_KEY, its own secret; the copy starts
-- with its key version, e.g. "k1:"). Keys created before this have no copy and can't sign; they must be rotated.
-- migration-safety: additive. Adds one nullable column; no rewrite, no lock beyond a brief ACCESS EXCLUSIVE.
ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "signing_key_enc" text;
