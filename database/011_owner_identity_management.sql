-- FutureChange Stage 2: Master Owner identity management (verified email & phone,
-- OTP verification challenges for contact changes and lost-contact recovery).
-- Apply as the migration/owner role after 010_private_resources_and_cleanup.sql.

-- 1. Verified phone storage on app_users (email_verified_at already exists from 009).
ALTER TABLE app_users
  ADD COLUMN IF NOT EXISTS phone_number text,
  ADD COLUMN IF NOT EXISTS phone_verified_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS idx_app_users_phone_unique
  ON app_users (phone_number)
  WHERE phone_number IS NOT NULL;

-- 2. Single-use, short-lived, SHA-256 hashed verification challenges for Owner identity operations.
CREATE TABLE IF NOT EXISTS owner_identity_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES app_users(id) ON DELETE CASCADE,
  challenge_type text NOT NULL CHECK (
    challenge_type IN (
      'owner_enrollment_email',
      'owner_login_step_up',
      'email_change',
      'phone_change',
      'lost_contact_recovery'
    )
  ),
  target_channel text NOT NULL CHECK (target_channel IN ('email', 'phone')),
  target_value text NOT NULL CHECK (length(trim(target_value)) BETWEEN 3 AND 254),
  code_hash text NOT NULL CHECK (code_hash ~ '^[a-f0-9]{64}$'),
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  expires_at timestamptz NOT NULL,
  verified_at timestamptz,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_owner_identity_challenges_active
  ON owner_identity_challenges (user_id, challenge_type, expires_at)
  WHERE consumed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_owner_identity_challenges_target
  ON owner_identity_challenges (target_value, challenge_type, expires_at)
  WHERE consumed_at IS NULL;

-- 3. Grant least-privilege runtime permissions to futurechange_app.
GRANT SELECT, INSERT, UPDATE, DELETE ON owner_identity_challenges TO futurechange_app;

-- 4. Ephemeral challenge cleanup helper (audit_events remain strictly append-only).
CREATE OR REPLACE FUNCTION public.cleanup_expired_owner_identity_challenges()
RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
  v_deleted bigint;
BEGIN
  DELETE FROM owner_identity_challenges
   WHERE expires_at <= now() - interval '1 day'
      OR (consumed_at IS NOT NULL AND consumed_at <= now() - interval '1 day');
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

INSERT INTO schema_migrations (version)
VALUES ('011_owner_identity_management')
ON CONFLICT (version) DO NOTHING;

COMMENT ON TABLE owner_identity_challenges IS
  'Single-use SHA-256 hashed OTP verification challenges for Master Owner enrollment, login step-up, contact changes, and lost-contact recovery.';
