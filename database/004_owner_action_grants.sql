-- FutureChange Stage 2: short-lived, action-scoped Master Owner PIN grants.
-- Store only a digest of the random bearer token; the raw token is HttpOnly-cookie only.
-- Apply after 003_owner_security_pin.sql in a reviewed disposable development database.

CREATE TABLE owner_action_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  session_token_hash text NOT NULL CHECK (session_token_hash ~ '^[a-f0-9]{64}$'),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  scope text NOT NULL CHECK (scope IN (
    'owner.security.manage',
    'platform.settings.manage',
    'accounts.manage',
    'organizations.manage',
    'monitoring.manage',
    'billing.manage',
    'data_access.manage'
  )),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CHECK (expires_at > created_at)
);

CREATE INDEX idx_owner_action_grants_user_expiry
  ON owner_action_grants(user_id, expires_at);

COMMENT ON TABLE owner_action_grants IS
  'Short-lived, single-use Master Owner authorizations bound to one action scope. Store only SHA-256 token digests.';
