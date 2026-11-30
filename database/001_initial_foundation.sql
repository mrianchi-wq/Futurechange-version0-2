-- FutureChange initial schema foundation (PostgreSQL).
-- Apply only to a disposable local development database until reviewed.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE app_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  display_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  organization_type text NOT NULL CHECK (organization_type IN ('agency','business','enterprise')),
  created_by_user_id uuid NOT NULL REFERENCES app_users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_type text NOT NULL CHECK (workspace_type IN ('personal','agency','business','enterprise')),
  name text NOT NULL,
  owner_user_id uuid REFERENCES app_users(id),
  organization_id uuid REFERENCES organizations(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (workspace_type = 'personal' AND owner_user_id IS NOT NULL AND organization_id IS NULL)
    OR
    (workspace_type <> 'personal' AND organization_id IS NOT NULL)
  )
);

CREATE TABLE workspace_memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner','admin','member','viewer')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('invited','active','suspended','revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, user_id)
);

-- Explicit, revocable access grants. This does not transfer ownership of personal originals.
CREATE TABLE data_access_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  individual_user_id uuid NOT NULL REFERENCES app_users(id),
  organization_id uuid NOT NULL REFERENCES organizations(id),
  resource_type text NOT NULL,
  resource_id uuid NOT NULL,
  purpose text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  CHECK (expires_at IS NULL OR expires_at > granted_at)
);

CREATE INDEX idx_memberships_user ON workspace_memberships(user_id, status);
CREATE INDEX idx_workspaces_org ON workspaces(organization_id);
CREATE INDEX idx_grants_individual ON data_access_grants(individual_user_id, revoked_at);
