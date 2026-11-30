-- FutureChange Stage 2 security foundation.
-- Adds password-hash storage, revocable sessions, platform roles and audit events.
-- This migration stores no plaintext passwords, password reset secrets or session tokens.
-- Apply only after review to a disposable development database first.

CREATE TABLE user_credentials (
  user_id uuid PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
  password_hash text NOT NULL,
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  password_version integer NOT NULL DEFAULT 1 CHECK (password_version > 0),
  failed_login_count integer NOT NULL DEFAULT 0 CHECK (failed_login_count >= 0),
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (length(password_hash) >= 50)
);

CREATE TABLE auth_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  user_agent text,
  CHECK (expires_at > created_at),
  CHECK (token_hash ~ '^[a-f0-9]{64}$')
);

CREATE INDEX idx_auth_sessions_user_active
  ON auth_sessions(user_id, expires_at)
  WHERE revoked_at IS NULL;

CREATE INDEX idx_auth_sessions_expiry
  ON auth_sessions(expires_at);

-- Platform roles are separate from workspace roles. Workspace membership
-- must never grant platform-owner privileges.
CREATE TABLE platform_roles (
  user_id uuid PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('master_owner', 'platform_admin', 'support_admin')),
  granted_at timestamptz NOT NULL DEFAULT now(),
  granted_by_user_id uuid REFERENCES app_users(id),
  revoked_at timestamptz,
  CHECK (role <> 'master_owner' OR granted_by_user_id IS NULL OR granted_by_user_id <> user_id)
);

-- A partial unique index guarantees at most one active Master Owner.
CREATE UNIQUE INDEX idx_single_active_master_owner
  ON platform_roles(role)
  WHERE role = 'master_owner' AND revoked_at IS NULL;

CREATE TABLE audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id uuid REFERENCES app_users(id) ON DELETE SET NULL,
  action text NOT NULL,
  target_type text,
  target_id uuid,
  outcome text NOT NULL CHECK (outcome IN ('success', 'denied', 'failure')),
  request_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (length(action) BETWEEN 1 AND 120),
  CHECK (jsonb_typeof(metadata) = 'object')
);

CREATE INDEX idx_audit_events_actor_time
  ON audit_events(actor_user_id, created_at DESC);

CREATE INDEX idx_audit_events_target_time
  ON audit_events(target_type, target_id, created_at DESC);

CREATE INDEX idx_audit_events_action_time
  ON audit_events(action, created_at DESC);

-- The application must never put passwords, raw session tokens, reset tokens,
-- authentication headers or document contents into audit metadata.
