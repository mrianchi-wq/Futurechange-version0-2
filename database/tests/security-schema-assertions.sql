DO $$
BEGIN
  IF to_regclass('public.app_users') IS NULL
     OR to_regclass('public.user_credentials') IS NULL
     OR to_regclass('public.auth_sessions') IS NULL
     OR to_regclass('public.platform_roles') IS NULL
     OR to_regclass('public.audit_events') IS NULL
     OR to_regclass('public.owner_security_credentials') IS NULL
     OR to_regclass('public.owner_action_grants') IS NULL
     OR to_regclass('public.owner_password_recovery_codes') IS NULL
     OR to_regclass('public.owner_identity_challenges') IS NULL
     OR to_regclass('public.workspace_invitations') IS NULL
     OR to_regclass('public.applicant_automation_permissions') IS NULL
     OR to_regclass('public.applicant_job_search_preferences') IS NULL
     OR to_regclass('public.job_application_records') IS NULL
     OR to_regclass('public.job_application_events') IS NULL
     OR to_regclass('public.job_source_registry') IS NULL
     OR to_regclass('public.job_vacancies') IS NULL
     OR to_regclass('public.individual_private_resources') IS NULL
     OR to_regclass('public.schema_migrations') IS NULL THEN
    RAISE EXCEPTION 'One or more FutureChange security/application tables are missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.schema_migrations
    WHERE version = '011_owner_identity_management'
  ) THEN
    RAISE EXCEPTION 'Owner identity management migration 011 is not recorded';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.schema_migrations
    WHERE version = '012_workspace_rls_creator_bootstrap'
  ) THEN
    RAISE EXCEPTION 'Workspace RLS creator bootstrap migration 012 is not recorded';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.schema_migrations
    WHERE version = '013_private_resource_grant_column_qualification'
  ) THEN
    RAISE EXCEPTION 'Private-resource grant policy migration 013 is not recorded';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.schema_migrations
    WHERE version = '014_platform_and_membership_role_boundaries'
  ) THEN
    RAISE EXCEPTION 'Platform and membership role boundary migration 014 is not recorded';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'platform_roles'
      AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'Platform roles must have forced Row-Level Security';
  END IF;

  IF has_table_privilege('futurechange_app', 'public.platform_roles', 'UPDATE')
     OR has_table_privilege('futurechange_app', 'public.platform_roles', 'DELETE')
     OR has_table_privilege('futurechange_app', 'public.workspace_memberships', 'DELETE')
     OR has_table_privilege('futurechange_app', 'public.workspace_invitations', 'UPDATE')
     OR has_table_privilege('futurechange_app', 'public.workspaces', 'UPDATE')
     OR has_table_privilege('futurechange_app', 'public.organizations', 'UPDATE') THEN
    RAISE EXCEPTION 'Runtime role retains an unrestricted platform, membership, invitation, workspace, or organization mutation privilege';
  END IF;

  IF NOT has_column_privilege('futurechange_app', 'public.workspace_memberships', 'role', 'UPDATE')
     OR NOT has_column_privilege('futurechange_app', 'public.workspace_memberships', 'status', 'UPDATE')
     OR NOT has_column_privilege('futurechange_app', 'public.workspace_invitations', 'accepted_at', 'UPDATE')
     OR NOT has_column_privilege('futurechange_app', 'public.workspace_invitations', 'revoked_at', 'UPDATE') THEN
    RAISE EXCEPTION 'Runtime role is missing required narrow membership/invitation update privileges';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.schema_migrations
    WHERE version = '015_workspace_invitation_actor_enforcement'
  ) THEN
    RAISE EXCEPTION 'Workspace invitation actor enforcement migration 015 is not recorded';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.schema_migrations
    WHERE version = '016_verified_email_required_for_invitations'
  ) THEN
    RAISE EXCEPTION 'Verified email invitation enforcement migration 016 is not recorded';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.schema_migrations
    WHERE version = '017_independent_job_search_preferences'
  ) THEN
    RAISE EXCEPTION 'Independent job-search preferences migration 017 is not recorded';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname = 'applicant_job_search_preferences'
       AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'Applicant job-search preferences must have forced Row-Level Security';
  END IF;

  IF NOT has_table_privilege('futurechange_app', 'public.applicant_job_search_preferences', 'SELECT')
     OR NOT has_table_privilege('futurechange_app', 'public.applicant_job_search_preferences', 'INSERT')
     OR NOT has_table_privilege('futurechange_app', 'public.applicant_job_search_preferences', 'UPDATE')
     OR NOT has_table_privilege('futurechange_app', 'public.applicant_job_search_preferences', 'DELETE') THEN
    RAISE EXCEPTION 'Restricted runtime role is missing required applicant job-search preference privileges';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conrelid = 'public.owner_identity_challenges'::regclass
       AND conname = 'owner_identity_challenges_challenge_type_check'
       AND pg_get_constraintdef(oid) LIKE '%account_email_verification%'
  ) THEN
    RAISE EXCEPTION 'Account email verification challenge type is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'app_users'
       AND column_name = 'phone_number'
  ) OR NOT EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'app_users'
       AND column_name = 'phone_verified_at'
  ) THEN
    RAISE EXCEPTION 'Master Owner verified phone identity columns are missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname = 'idx_single_active_master_owner'
  ) THEN
    RAISE EXCEPTION 'Single active Master Owner unique index is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname = 'idx_applicant_one_active_automation_permission'
  ) THEN
    RAISE EXCEPTION 'Single active applicant automation permission index is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname = 'idx_app_users_email_lower'
  ) THEN
    RAISE EXCEPTION 'Case-insensitive app_users email unique index is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_roles login_role
      JOIN pg_auth_members membership ON membership.member = login_role.oid
      JOIN pg_roles inherited_role ON inherited_role.oid = membership.roleid
     WHERE login_role.rolname = 'futurechange_runtime'
       AND inherited_role.rolname = 'futurechange_app'
       AND login_role.rolsuper = false
       AND login_role.rolbypassrls = false
       AND login_role.rolcreatedb = false
       AND login_role.rolcreaterole = false
  ) THEN
    RAISE EXCEPTION 'Production runtime login must inherit only the restricted futurechange_app role';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'futurechange_app'
      AND rolsuper = false
      AND rolbypassrls = false
      AND rolcreaterole = false
      AND rolcreatedb = false
      AND rolcanlogin = false
  ) THEN
    RAISE EXCEPTION 'Restricted non-login runtime role futurechange_app is missing or overly privileged';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname IN (
         'organizations', 'workspaces', 'workspace_memberships', 'platform_roles',
         'workspace_invitations', 'data_access_grants',
         'applicant_automation_permissions', 'applicant_job_search_preferences', 'job_application_records',
         'job_application_events', 'individual_private_resources'
       )
       AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)
  ) THEN
    RAISE EXCEPTION 'Row-Level Security must be enabled and forced on all tenant/applicant tables';
  END IF;
END;
$$;
