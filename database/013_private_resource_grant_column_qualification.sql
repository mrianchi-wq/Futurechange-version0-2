-- FutureChange Stage 2: qualify outer private-resource columns in the grant policy.
-- Migration 010 used unqualified id/resource_type references inside a subquery
-- where data_access_grants has columns with the same names. Those references
-- could resolve to the inner grant row and prevent valid resource grants matching.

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
VALUES ('013_private_resource_grant_column_qualification')
ON CONFLICT (version) DO NOTHING;
