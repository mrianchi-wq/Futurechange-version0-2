-- FutureChange Stage 2: correct creator bootstrap visibility under forced RLS.
-- This additive migration keeps organization creation and initial owner membership
-- possible without granting the runtime role BYPASSRLS or weakening tenant isolation.

DROP POLICY IF EXISTS workspace_select_owner_or_member ON workspaces;
CREATE POLICY workspace_select_owner_or_member ON workspaces
  FOR SELECT
  USING (
    (workspace_type = 'personal' AND owner_user_id = public.current_app_user_id())
    OR public.is_active_workspace_member(id)
    OR (
      workspace_type <> 'personal'
      AND organization_id IS NOT NULL
      AND EXISTS (
        SELECT 1
          FROM public.organizations o
         WHERE o.id = organization_id
           AND o.created_by_user_id = public.current_app_user_id()
      )
    )
  );

DROP POLICY IF EXISTS workspace_insert_owner_or_creator ON workspaces;
CREATE POLICY workspace_insert_owner_or_creator ON workspaces
  FOR INSERT
  WITH CHECK (
    (workspace_type = 'personal' AND owner_user_id = public.current_app_user_id() AND organization_id IS NULL)
    OR (
      workspace_type <> 'personal'
      AND organization_id IS NOT NULL
      AND EXISTS (
        SELECT 1
          FROM public.organizations o
         WHERE o.id = organization_id
           AND o.created_by_user_id = public.current_app_user_id()
      )
    )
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
    OR public.is_workspace_manager(workspace_id)
  );

INSERT INTO schema_migrations (version)
VALUES ('012_workspace_rls_creator_bootstrap')
ON CONFLICT (version) DO NOTHING;
