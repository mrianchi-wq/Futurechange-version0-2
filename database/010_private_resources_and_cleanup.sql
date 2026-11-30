-- FutureChange Stage 2: Individual private resources (for data_access_grants enforcement),
-- migration tracking, and safe expired-artifact cleanup.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO schema_migrations (version)
VALUES
  ('001_initial_foundation'),
  ('002_security_foundation'),
  ('003_owner_security_pin'),
  ('004_owner_action_grants'),
  ('005_workspace_invitations'),
  ('006_job_application_foundation'),
  ('007_job_matching_catalog'),
  ('008_owner_password_recovery'),
  ('009_database_security_and_rls'),
  ('010_private_resources_and_cleanup')
ON CONFLICT (version) DO NOTHING;

CREATE TABLE IF NOT EXISTS individual_private_resources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  resource_type text NOT NULL CHECK (resource_type IN ('career_profile','resume','cover_letter','private_document')),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  content_summary text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, owner_user_id, resource_type)
);

CREATE INDEX IF NOT EXISTS idx_private_resources_owner
  ON individual_private_resources(owner_user_id, created_at DESC);

ALTER TABLE individual_private_resources ENABLE ROW LEVEL SECURITY;
ALTER TABLE individual_private_resources FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS private_resource_owner_all ON individual_private_resources;
CREATE POLICY private_resource_owner_all ON individual_private_resources
  FOR ALL
  USING (owner_user_id = public.current_app_user_id())
  WITH CHECK (owner_user_id = public.current_app_user_id());

DROP POLICY IF EXISTS private_resource_org_grant_select ON individual_private_resources;
CREATE POLICY private_resource_org_grant_select ON individual_private_resources
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1
        FROM public.data_access_grants g
       WHERE g.individual_user_id = owner_user_id
         AND g.resource_id = id
         AND g.resource_type = resource_type
         AND g.revoked_at IS NULL
         AND (g.expires_at IS NULL OR g.expires_at > now())
         AND public.is_active_org_member(g.organization_id)
    )
  );

GRANT SELECT ON schema_migrations TO futurechange_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON individual_private_resources TO futurechange_app;

-- Safe maintenance cleanup for expired ephemeral auth tokens only (never deletes audit logs).
CREATE OR REPLACE FUNCTION public.cleanup_expired_security_artifacts()
RETURNS TABLE(deleted_grants bigint, deleted_sessions bigint, deleted_recovery_codes bigint)
LANGUAGE plpgsql
AS $$
DECLARE
  v_grants bigint;
  v_sessions bigint;
  v_codes bigint;
BEGIN
  DELETE FROM owner_action_grants
   WHERE expires_at <= now() - interval '1 day'
      OR (consumed_at IS NOT NULL AND consumed_at <= now() - interval '1 day');
  GET DIAGNOSTICS v_grants = ROW_COUNT;

  DELETE FROM auth_sessions
   WHERE expires_at <= now() - interval '30 days'
      OR (revoked_at IS NOT NULL AND revoked_at <= now() - interval '30 days');
  GET DIAGNOSTICS v_sessions = ROW_COUNT;

  DELETE FROM owner_password_recovery_codes
   WHERE used_at IS NOT NULL AND used_at <= now() - interval '30 days';
  GET DIAGNOSTICS v_codes = ROW_COUNT;

  RETURN QUERY SELECT v_grants, v_sessions, v_codes;
END;
$$;

COMMENT ON TABLE individual_private_resources IS
  'Individual-owned career artifacts. Organization access requires an active, unrevoked, purpose-bound data_access_grants row.';
