-- FutureChange Stage 2: secure, email-bound workspace invitations.
-- Raw invitation tokens are returned once to the authorized inviter for secure sharing.
-- Only SHA-256 digests are persisted; acceptance requires a logged-in matching email.

CREATE TABLE workspace_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  invited_email text NOT NULL,
  invited_role text NOT NULL CHECK (invited_role IN ('admin','member','viewer')),
  invited_by_user_id uuid NOT NULL REFERENCES app_users(id),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  revoked_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK (accepted_at IS NULL OR revoked_at IS NULL)
);

CREATE UNIQUE INDEX idx_workspace_invites_one_pending_email
  ON workspace_invitations(workspace_id, lower(invited_email))
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE INDEX idx_workspace_invites_workspace_pending
  ON workspace_invitations(workspace_id, expires_at)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

COMMENT ON TABLE workspace_invitations IS
  'Email-bound, expiring, revocable workspace invitations. Only SHA-256 token digests are stored.';
