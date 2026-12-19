-- Master Owner email OTP password recovery.
-- Short-lived, single-use hashed OTPs. This table is separate from enrollment and offline recovery.
CREATE TABLE IF NOT EXISTS owner_password_reset_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  code_hash text NOT NULL CHECK (code_hash ~ '^[a-f0-9]{64}$'),
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 5),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts = 5),
  expires_at timestamptz NOT NULL,
  verified_at timestamptz,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_owner_password_reset_active
  ON owner_password_reset_challenges(user_id, created_at DESC)
  WHERE consumed_at IS NULL;
GRANT SELECT, INSERT, UPDATE, DELETE ON owner_password_reset_challenges TO futurechange_app;
INSERT INTO schema_migrations(version)
VALUES ('018_owner_password_email_otp')
ON CONFLICT (version) DO NOTHING;
COMMENT ON TABLE owner_password_reset_challenges IS
  'Hashed, short-lived, single-use email OTP challenges for resetting the existing Master Owner password.';
