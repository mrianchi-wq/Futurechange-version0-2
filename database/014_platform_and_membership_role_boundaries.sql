-- FutureChange Stage 2: enforce platform-owner and workspace role boundaries in PostgreSQL.
-- This migration narrows the runtime role's writable columns and makes the database
-- enforce the same owner/admin separation as the API.

-- 1. Platform roles: runtime may read role metadata and perform only the one-time
-- self-bootstrap of the first Master Owner. No runtime role changes or revocations.
ALTER TABLE public.platform_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_roles FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS platform_roles_read ON public.platform_roles;
CREATE POLICY platform_roles_read ON public.platform_roles
  FOR SELECT
  USING (true);

DROP POLICY IF EXISTS platform_roles_first_owner_bootstrap ON public.platform_roles;
CREATE POLICY platform_roles_first_owner_bootstrap ON public.platform_roles
  FOR INSERT
  WITH CHECK (
    user_id = public.current_app_user_id()
    AND role = 'master_owner'
    AND granted_by_user_id IS NULL
    AND revoked_at IS NULL
    AND NOT EXISTS (
      SELECT 1
        FROM public.platform_roles existing_owner
       WHERE existing_owner.role = 'master_owner'
         AND existing_owner.revoked_at IS NULL
    )
  );

REVOKE UPDATE, DELETE ON public.platform_roles FROM futurechange_app;
GRANT SELECT, INSERT ON public.platform_roles TO futurechange_app;

-- 2. Explicit workspace owner/admin predicates. SECURITY DEFINER is required
-- because membership rows are themselves protected by RLS.
CREATE OR REPLACE FUNCTION public.is_workspace_owner(target_workspace_id uuid)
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
       AND m.role = 'owner'
       AND w.workspace_type <> 'personal'
  );
$$;

CREATE OR REPLACE FUNCTION public.is_workspace_admin(target_workspace_id uuid)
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
       AND m.role = 'admin'
       AND w.workspace_type <> 'personal'
  );
$$;

CREATE OR REPLACE FUNCTION public.workspace_has_other_active_owner(
  target_workspace_id uuid,
  excluded_user_id uuid
)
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
       AND m.user_id <> excluded_user_id
       AND m.role = 'owner'
       AND m.status = 'active'
  );
$$;

REVOKE ALL ON FUNCTION public.is_workspace_owner(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_workspace_admin(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.workspace_has_other_active_owner(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  public.is_workspace_owner(uuid),
  public.is_workspace_admin(uuid),
  public.workspace_has_other_active_owner(uuid, uuid)
TO futurechange_app;

-- 3. Membership creation: admins may add only ordinary members/viewers.
-- Only an owner may create/promote another owner or administrator.
DROP POLICY IF EXISTS membership_insert_controlled ON public.workspace_memberships;
CREATE POLICY membership_insert_controlled ON public.workspace_memberships
  FOR INSERT
  WITH CHECK (
    (
      user_id = public.current_app_user_id()
      AND role = 'owner'
      AND status = 'active'
      AND EXISTS (
        SELECT 1
          FROM public.workspaces w
          JOIN public.organizations o ON o.id = w.organization_id
         WHERE w.id = workspace_id
           AND w.organization_id IS NOT NULL
           AND o.created_by_user_id = public.current_app_user_id()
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
    OR public.is_workspace_owner(workspace_id)
    OR (
      public.is_workspace_admin(workspace_id)
      AND role IN ('member', 'viewer')
    )
  );

-- 4. Membership updates: admins cannot touch owner/admin rows or grant elevated
-- roles. A member can revoke their own membership, but cannot change their role.
-- An active workspace owner cannot be demoted/revoked unless another active owner
-- remains. DELETE is separately revoked from the runtime role below.
DROP POLICY IF EXISTS membership_update_manager ON public.workspace_memberships;
CREATE POLICY membership_update_manager ON public.workspace_memberships
  FOR UPDATE
  USING (
    public.is_workspace_owner(workspace_id)
    OR (
      public.is_workspace_admin(workspace_id)
      AND role NOT IN ('owner', 'admin')
    )
    OR (
      user_id = public.current_app_user_id()
      AND status IN ('active', 'suspended')
    )
  )
  WITH CHECK (
    (
      public.is_workspace_owner(workspace_id)
      OR (
        public.is_workspace_admin(workspace_id)
        AND role NOT IN ('owner', 'admin')
      )
      OR (
        user_id = public.current_app_user_id()
        AND status = 'revoked'
      )
    )
    AND (
      (role = 'owner' AND status = 'active')
      OR public.workspace_has_other_active_owner(workspace_id, user_id)
    )
  );

-- 5. Invitation creation follows the same owner/admin boundary.
DROP POLICY IF EXISTS invitation_insert_manager ON public.workspace_invitations;
CREATE POLICY invitation_insert_manager ON public.workspace_invitations
  FOR INSERT
  WITH CHECK (
    invited_by_user_id = public.current_app_user_id()
    AND (
      public.is_workspace_owner(workspace_id)
      OR (
        public.is_workspace_admin(workspace_id)
        AND invited_role IN ('member', 'viewer')
      )
    )
  );

-- 6. Least-privilege column grants. The API changes only membership role/status
-- and invitation accepted/revoked timestamps. It must not rewrite ownership keys,
-- invitation roles, token hashes, workspace tenancy, or organization ownership.
REVOKE UPDATE ON public.workspace_memberships FROM futurechange_app;
GRANT UPDATE (role, status) ON public.workspace_memberships TO futurechange_app;
REVOKE DELETE ON public.workspace_memberships FROM futurechange_app;

REVOKE UPDATE ON public.workspace_invitations FROM futurechange_app;
GRANT UPDATE (accepted_at, revoked_at) ON public.workspace_invitations TO futurechange_app;

-- No workspace or organization update route is implemented yet. Keep these
-- tenant-boundary columns immutable to the runtime role until a reviewed route
-- and matching database policy are introduced.
REVOKE UPDATE ON public.workspaces, public.organizations FROM futurechange_app;

INSERT INTO public.schema_migrations (version)
VALUES ('014_platform_and_membership_role_boundaries')
ON CONFLICT (version) DO NOTHING;
