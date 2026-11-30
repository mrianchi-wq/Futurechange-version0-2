-- FutureChange Stage 2: Master Owner Security PIN.
-- Stores only an Argon2id hash; never store or log the submitted PIN.
-- Apply after 002_security_foundation.sql in a reviewed development database.

CREATE TABLE owner_security_credentials (
  user_id uuid PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
  pin_hash text NOT NULL,
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (length(pin_hash) >= 50)
);

COMMENT ON TABLE owner_security_credentials IS
  'Master Owner PIN hashes only. Plaintext PINs must never be stored, logged, or committed.';
