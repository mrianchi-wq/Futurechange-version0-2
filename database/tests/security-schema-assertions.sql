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
         'organizations', 'workspaces', 'workspace_memberships',
         'workspace_invitations', 'data_access_grants',
         'applicant_automation_permissions', 'job_application_records',
         'job_application_events', 'individual_private_resources'
       )
       AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)
  ) THEN
    RAISE EXCEPTION 'Row-Level Security must be enabled and forced on all tenant/applicant tables';
  END IF;
END;
$$;
