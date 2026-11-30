-- FutureChange Stage 2: one-time offline recovery codes for the Master Owner.
-- Only SHA-256 digests are persisted; raw recovery codes are shown once.
CREATE TABLE owner_password_recovery_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  code_hash text NOT NULL UNIQUE CHECK (code_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at timestamptz
);

CREATE INDEX idx_owner_recovery_codes_user_unused
  ON owner_password_recovery_codes(user_id, created_at DESC)
  WHERE used_at IS NULL;

COMMENT ON TABLE owner_password_recovery_codes IS
  'One-time offline Master Owner recovery codes. Persist SHA-256 digests only; raw codes are shown once and must never be logged.';
