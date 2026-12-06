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
     OR to_regclass('public.workspace_invitations') IS NULL
     OR to_regclass('public.applicant_automation_permissions') IS NULL
     OR to_regclass('public.job_application_records') IS NULL
     OR to_regclass('public.job_application_events') IS NULL
     OR to_regclass('public.job_source_registry') IS NULL
     OR to_regclass('public.job_vacancies') IS NULL
     OR to_regclass('public.individual_private_resources') IS NULL
     OR to_regclass('public.owner_identity_challenges') IS NULL
     OR to_regclass('public.subscription_plans') IS NULL
     OR to_regclass('public.financial_accounts') IS NULL
     OR to_regclass('public.financial_ledger_transactions') IS NULL
     OR to_regclass('public.financial_ledger_entries') IS NULL
     OR to_regclass('public.user_bank_accounts') IS NULL
     OR to_regclass('public.user_upi_accounts') IS NULL
     OR to_regclass('public.payment_orders') IS NULL
     OR to_regclass('public.user_subscriptions') IS NULL
     OR to_regclass('public.referral_codes') IS NULL
     OR to_regclass('public.referral_attributions') IS NULL
     OR to_regclass('public.withdrawal_requests') IS NULL
     OR to_regclass('public.financial_fraud_alerts') IS NULL
     OR to_regclass('public.payment_webhook_events') IS NULL
     OR to_regclass('public.ai_conversations') IS NULL
     OR to_regclass('public.ai_messages') IS NULL
     OR to_regclass('public.schema_migrations') IS NULL THEN
    RAISE EXCEPTION 'One or more FutureChange security/application/financial/chatbot tables are missing';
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
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname = 'idx_app_users_phone_unique'
  ) THEN
    RAISE EXCEPTION 'Unique app_users phone index is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'futurechange_app'
      AND rolsuper = false
      AND rolbypassrls = false
  ) THEN
    RAISE EXCEPTION 'Restricted runtime role futurechange_app is missing or overly privileged';
  END IF;

  IF has_column_privilege('futurechange_app', 'public.payment_webhook_events', 'provider_event_id', 'UPDATE')
     OR NOT has_column_privilege('futurechange_app', 'public.payment_webhook_events', 'processing_status', 'UPDATE') THEN
    RAISE EXCEPTION 'Webhook runtime permissions must allow only processing-state updates, not event identity changes';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'workspace_has_any_membership'
  ) OR NOT EXISTS (
    SELECT 1
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'is_platform_billing_operator'
  ) THEN
    RAISE EXCEPTION 'Required RLS helper functions are missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.schema_migrations WHERE version = '011_owner_identity_management'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.schema_migrations WHERE version = '012_rls_policy_fixes'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.schema_migrations WHERE version = '013_financial_system'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.schema_migrations WHERE version = '014_ai_chatbot'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.schema_migrations WHERE version = '015_payment_webhook_idempotency'
  ) THEN
    RAISE EXCEPTION 'Migrations 011 through 015 must be recorded in schema_migrations';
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
         'job_application_events', 'individual_private_resources',
         'financial_accounts', 'financial_ledger_transactions', 'financial_ledger_entries',
         'user_bank_accounts', 'user_upi_accounts', 'payment_orders',
         'user_subscriptions', 'referral_codes', 'referral_attributions',
         'withdrawal_requests', 'financial_fraud_alerts', 'payment_webhook_events',
         'ai_conversations', 'ai_messages'
       )
       AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)
  ) THEN
    RAISE EXCEPTION 'Row-Level Security must be enabled and forced on all tenant/applicant/financial/chatbot tables';
  END IF;
END;
$$;

