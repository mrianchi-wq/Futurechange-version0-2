-- FutureChange Stage 2: Database security, restricted runtime role, RLS, and append-only audit protections.
-- Apply as the migration/owner role after 008_owner_password_recovery.sql.

-- 1. Case-insensitive email uniqueness and verification readiness.
ALTER TABLE app_users
  ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS idx_app_users_email_lower
  ON app_users (lower(email));

-- 2. Restricted runtime database role (non-owner, non-superuser, NOBYPASSRLS).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'futurechange_app') THEN
    CREATE ROLE futurechange_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT;
  ELSE
    ALTER ROLE futurechange_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT;
  END IF;
END;
$$;

-- 3. Session context and non-recursive authorization helpers.
CREATE OR REPLACE FUNCTION public.current_app_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_user_id', true), '')::uuid;
$$;

CREATE OR REPLACE FUNCTION public.is_active_workspace_member(target_workspace_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.workspace_memberships m
     WHERE m.workspace_id = target_workspace_id
       AND m.user_id = public.current_app_user_id()
       AND m.status = 'active'
  );
$$;

CREATE OR REPLACE FUNCTION public.is_workspace_manager(target_workspace_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.workspace_memberships m
      JOIN public.workspaces w ON w.id = m.workspace_id
     WHERE m.workspace_id = target_workspace_id
       AND m.user_id = public.current_app_user_id()
       AND m.status = 'active'
       AND m.role IN ('owner', 'admin')
       AND w.workspace_type <> 'personal'
  );
$$;

CREATE OR REPLACE FUNCTION public.is_active_org_member(target_org_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.workspaces w
      JOIN public.workspace_memberships m ON m.workspace_id = w.id
     WHERE w.organization_id = target_org_id
       AND m.user_id = public.current_app_user_id()
       AND m.status = 'active'
  );
$$;

CREATE OR REPLACE FUNCTION public.organization_exists(target_org_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.organizations o WHERE o.id = target_org_id
  );
$$;

CREATE OR REPLACE FUNCTION public.current_user_email_matches(target_email text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.app_users u
     WHERE u.id = public.current_app_user_id()
       AND lower(u.email) = lower(target_email)
  );
$$;

CREATE OR REPLACE FUNCTION public.workspace_created_by_current_user(target_org_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.organizations o
     WHERE o.id = target_org_id
       AND o.created_by_user_id = public.current_app_user_id()
  );
$$;

-- 4. Append-only protection for audit_events and job_application_events.
CREATE OR REPLACE FUNCTION public.prevent_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only; % operations are prohibited.', TG_TABLE_NAME, TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_events_append_only ON audit_events;
CREATE TRIGGER trg_audit_events_append_only
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION public.prevent_append_only_mutation();

DROP TRIGGER IF EXISTS trg_job_application_events_append_only ON job_application_events;
CREATE TRIGGER trg_job_application_events_append_only
  BEFORE UPDATE OR DELETE ON job_application_events
  FOR EACH ROW EXECUTE FUNCTION public.prevent_append_only_mutation();

-- 5. Enable and force Row-Level Security on tenant and applicant-owned tables.
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;

ALTER TABLE workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspaces FORCE ROW LEVEL SECURITY;

ALTER TABLE workspace_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_memberships FORCE ROW LEVEL SECURITY;

ALTER TABLE workspace_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_invitations FORCE ROW LEVEL SECURITY;

ALTER TABLE data_access_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE data_access_grants FORCE ROW LEVEL SECURITY;

ALTER TABLE applicant_automation_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE applicant_automation_permissions FORCE ROW LEVEL SECURITY;

ALTER TABLE job_application_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE job_application_records FORCE ROW LEVEL SECURITY;

ALTER TABLE job_application_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE job_application_events FORCE ROW LEVEL SECURITY;

-- organizations policies
DROP POLICY IF EXISTS org_select_member_or_creator ON organizations;
CREATE POLICY org_select_member_or_creator ON organizations
  FOR SELECT
  USING (
    created_by_user_id = public.current_app_user_id()
    OR public.is_active_org_member(id)
  );

DROP POLICY IF EXISTS org_insert_creator ON organizations;
CREATE POLICY org_insert_creator ON organizations
  FOR INSERT
  WITH CHECK (created_by_user_id = public.current_app_user_id());

DROP POLICY IF EXISTS org_update_member ON organizations;
CREATE POLICY org_update_member ON organizations
  FOR UPDATE
  USING (public.is_active_org_member(id))
  WITH CHECK (public.is_active_org_member(id));

-- workspaces policies
DROP POLICY IF EXISTS workspace_select_owner_or_member ON workspaces;
CREATE POLICY workspace_select_owner_or_member ON workspaces
  FOR SELECT
  USING (
    (workspace_type = 'personal' AND owner_user_id = public.current_app_user_id())
    OR public.is_active_workspace_member(id)
  );

DROP POLICY IF EXISTS workspace_insert_owner_or_creator ON workspaces;
CREATE POLICY workspace_insert_owner_or_creator ON workspaces
  FOR INSERT
  WITH CHECK (
    (workspace_type = 'personal' AND owner_user_id = public.current_app_user_id() AND organization_id IS NULL)
    OR (
      workspace_type <> 'personal'
      AND organization_id IS NOT NULL
      AND public.workspace_created_by_current_user(organization_id)
    )
  );

DROP POLICY IF EXISTS workspace_update_owner_or_manager ON workspaces;
CREATE POLICY workspace_update_owner_or_manager ON workspaces
  FOR UPDATE
  USING (
    (workspace_type = 'personal' AND owner_user_id = public.current_app_user_id())
    OR public.is_workspace_manager(id)
  )
  WITH CHECK (
    (workspace_type = 'personal' AND owner_user_id = public.current_app_user_id())
    OR public.is_workspace_manager(id)
  );

-- workspace_memberships policies
DROP POLICY IF EXISTS membership_select_self_or_workspace_member ON workspace_memberships;
CREATE POLICY membership_select_self_or_workspace_member ON workspace_memberships
  FOR SELECT
  USING (
    user_id = public.current_app_user_id()
    OR public.is_active_workspace_member(workspace_id)
  );

DROP POLICY IF EXISTS membership_insert_controlled ON workspace_memberships;
CREATE POLICY membership_insert_controlled ON workspace_memberships
  FOR INSERT
  WITH CHECK (
    (
      user_id = public.current_app_user_id()
      AND role = 'owner'
      AND status = 'active'
      AND EXISTS (
        SELECT 1
          FROM public.workspaces w
         WHERE w.id = workspace_id
           AND w.organization_id IS NOT NULL
           AND public.workspace_created_by_current_user(w.organization_id)
      )
    )
    OR (
      user_id = public.current_app_user_id()
      AND status = 'active'
      AND EXISTS (
        SELECT 1
          FROM public.workspace_invitations i
         WHERE i.workspace_id = workspace_id
           AND public.current_user_email_matches(i.invited_email)
           AND i.invited_role = role
           AND i.accepted_at IS NULL
           AND i.revoked_at IS NULL
           AND i.expires_at > now()
      )
    )
    OR public.is_workspace_manager(workspace_id)
  );

DROP POLICY IF EXISTS membership_update_manager ON workspace_memberships;
CREATE POLICY membership_update_manager ON workspace_memberships
  FOR UPDATE
  USING (
    public.is_workspace_manager(workspace_id)
    OR (user_id = public.current_app_user_id() AND status IN ('active', 'suspended'))
  )
  WITH CHECK (
    public.is_workspace_manager(workspace_id)
    OR (user_id = public.current_app_user_id() AND status = 'revoked')
  );

DROP POLICY IF EXISTS membership_delete_manager_or_self ON workspace_memberships;
CREATE POLICY membership_delete_manager_or_self ON workspace_memberships
  FOR DELETE
  USING (
    public.is_workspace_manager(workspace_id)
    OR user_id = public.current_app_user_id()
  );

-- workspace_invitations policies
DROP POLICY IF EXISTS invitation_select_manager_or_invitee ON workspace_invitations;
CREATE POLICY invitation_select_manager_or_invitee ON workspace_invitations
  FOR SELECT
  USING (
    public.is_workspace_manager(workspace_id)
    OR public.current_user_email_matches(invited_email)
  );

DROP POLICY IF EXISTS invitation_insert_manager ON workspace_invitations;
CREATE POLICY invitation_insert_manager ON workspace_invitations
  FOR INSERT
  WITH CHECK (
    invited_by_user_id = public.current_app_user_id()
    AND public.is_workspace_manager(workspace_id)
  );

DROP POLICY IF EXISTS invitation_update_manager_or_invitee ON workspace_invitations;
CREATE POLICY invitation_update_manager_or_invitee ON workspace_invitations
  FOR UPDATE
  USING (
    public.is_workspace_manager(workspace_id)
    OR public.current_user_email_matches(invited_email)
  )
  WITH CHECK (
    public.is_workspace_manager(workspace_id)
    OR public.current_user_email_matches(invited_email)
  );

-- data_access_grants policies
DROP POLICY IF EXISTS data_grant_select_owner_or_active_org ON data_access_grants;
CREATE POLICY data_grant_select_owner_or_active_org ON data_access_grants
  FOR SELECT
  USING (
    individual_user_id = public.current_app_user_id()
    OR (
      public.is_active_org_member(organization_id)
      AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > now())
    )
  );

DROP POLICY IF EXISTS data_grant_insert_owner ON data_access_grants;
CREATE POLICY data_grant_insert_owner ON data_access_grants
  FOR INSERT
  WITH CHECK (individual_user_id = public.current_app_user_id());

DROP POLICY IF EXISTS data_grant_update_owner ON data_access_grants;
CREATE POLICY data_grant_update_owner ON data_access_grants
  FOR UPDATE
  USING (individual_user_id = public.current_app_user_id())
  WITH CHECK (individual_user_id = public.current_app_user_id());

DROP POLICY IF EXISTS data_grant_delete_owner ON data_access_grants;
CREATE POLICY data_grant_delete_owner ON data_access_grants
  FOR DELETE
  USING (individual_user_id = public.current_app_user_id());

-- applicant_automation_permissions policies
DROP POLICY IF EXISTS automation_permission_owner_all ON applicant_automation_permissions;
CREATE POLICY automation_permission_owner_all ON applicant_automation_permissions
  FOR ALL
  USING (applicant_user_id = public.current_app_user_id())
  WITH CHECK (applicant_user_id = public.current_app_user_id());

-- job_application_records policies
DROP POLICY IF EXISTS job_applications_owner_all ON job_application_records;
CREATE POLICY job_applications_owner_all ON job_application_records
  FOR ALL
  USING (applicant_user_id = public.current_app_user_id())
  WITH CHECK (applicant_user_id = public.current_app_user_id());

-- job_application_events policies (append-only for owner)
DROP POLICY IF EXISTS job_application_events_owner_select ON job_application_events;
CREATE POLICY job_application_events_owner_select ON job_application_events
  FOR SELECT
  USING (applicant_user_id = public.current_app_user_id());

DROP POLICY IF EXISTS job_application_events_owner_insert ON job_application_events;
CREATE POLICY job_application_events_owner_insert ON job_application_events
  FOR INSERT
  WITH CHECK (applicant_user_id = public.current_app_user_id());

-- 6. Grant minimal least-privilege permissions to futurechange_app.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO futurechange_app;

GRANT SELECT, INSERT ON audit_events, job_application_events TO futurechange_app;
GRANT SELECT ON job_source_registry, job_vacancies TO futurechange_app;

GRANT SELECT, INSERT, UPDATE ON
  app_users,
  user_credentials,
  auth_sessions,
  platform_roles,
  owner_security_credentials,
  organizations,
  workspaces,
  workspace_memberships,
  workspace_invitations,
  data_access_grants,
  applicant_automation_permissions,
  job_application_records
TO futurechange_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON owner_action_grants TO futurechange_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON owner_password_recovery_codes TO futurechange_app;
GRANT DELETE ON data_access_grants, workspace_memberships TO futurechange_app;

GRANT EXECUTE ON FUNCTION
  public.current_app_user_id(),
  public.is_active_workspace_member(uuid),
  public.is_workspace_manager(uuid),
  public.is_active_org_member(uuid),
  public.organization_exists(uuid),
  public.current_user_email_matches(text),
  public.workspace_created_by_current_user(uuid)
TO futurechange_app;
