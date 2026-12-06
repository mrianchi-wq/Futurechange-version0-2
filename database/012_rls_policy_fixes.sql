-- FutureChange Stage 3: Fix RLS policy qualification and creator-bootstrap RETURNING visibility.
-- Apply as the migration/owner role after 011_owner_identity_management.sql.

-- 1. Helper to detect whether a newly created organization workspace is still in its initial
-- pre-membership bootstrap step so creator visibility expires as soon as memberships exist.
CREATE OR REPLACE FUNCTION public.workspace_has_any_membership(target_workspace_id uuid)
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
  );
$$;

GRANT EXECUTE ON FUNCTION public.workspace_has_any_membership(uuid) TO futurechange_app;

-- 2. Allow organization creator to SELECT the workspace during initial INSERT ... RETURNING
-- before the initial owner membership row is inserted in the same transaction.
DROP POLICY IF EXISTS workspace_select_owner_or_member ON workspaces;
CREATE POLICY workspace_select_owner_or_member ON workspaces
  FOR SELECT
  USING (
    (workspace_type = 'personal' AND owner_user_id = public.current_app_user_id())
    OR public.is_active_workspace_member(id)
    OR (
      workspace_type <> 'personal'
      AND organization_id IS NOT NULL
      AND public.workspace_created_by_current_user(organization_id)
      AND NOT public.workspace_has_any_membership(id)
    )
  );

-- 3. Qualify workspace_memberships columns in membership_insert_controlled so subquery
-- references cannot shadow workspace_memberships.workspace_id or workspace_memberships.role.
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
         WHERE w.id = workspace_memberships.workspace_id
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
         WHERE i.workspace_id = workspace_memberships.workspace_id
           AND public.current_user_email_matches(i.invited_email)
           AND i.invited_role = workspace_memberships.role
           AND i.accepted_at IS NULL
           AND i.revoked_at IS NULL
           AND i.expires_at > now()
      )
    )
    OR public.is_workspace_manager(workspace_memberships.workspace_id)
  );

-- 4. Qualify individual_private_resources columns in private_resource_org_grant_select so
-- g.resource_id and g.resource_type match individual_private_resources, not g.id / g.resource_type.
DROP POLICY IF EXISTS private_resource_org_grant_select ON individual_private_resources;
CREATE POLICY private_resource_org_grant_select ON individual_private_resources
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1
        FROM public.data_access_grants g
       WHERE g.individual_user_id = individual_private_resources.owner_user_id
         AND g.resource_id = individual_private_resources.id
         AND g.resource_type = individual_private_resources.resource_type
         AND g.revoked_at IS NULL
         AND (g.expires_at IS NULL OR g.expires_at > now())
         AND public.is_active_org_member(g.organization_id)
    )
  );

INSERT INTO schema_migrations (version)
VALUES ('012_rls_policy_fixes')
ON CONFLICT (version) DO NOTHING;
