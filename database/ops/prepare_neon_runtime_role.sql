-- FutureChange Version 0.2 — Restricted PostgreSQL Runtime Role Preparation (Neon / Production)
--
-- IMPORTANT SAFETY RULES:
--   1. DO NOT commit any real passwords into GitHub or source control.
--   2. Execute this script ONLY as the Neon migration/table-owner role (for example `neondb_owner`)
--      over Neon's direct (unpooled) connection endpoint AFTER applying migrations 001 through 014.
--   3. Keep `DATABASE_URL` (runtime API secret) pointed to the `-pooler` endpoint using `futurechange_runtime`,
--      NOT `neondb_owner`.
--   4. Before running in psql, replace the psql variable or set a strong unique random password outside source control:
--        \set runtime_password 'REPLACE_WITH_MIN_32_CHAR_RANDOM_PASSWORD'
--      or run:
--        psql "$NEON_DIRECT_ADMIN_URL" -v runtime_password="$NEON_RUNTIME_ROLE_PASSWORD" -v ON_ERROR_STOP=1 -f database/ops/prepare_neon_runtime_role.sql

\if :{?runtime_password}
\else
  \echo 'ERROR: runtime_password psql variable is not set. Pass -v runtime_password="$NEON_RUNTIME_ROLE_PASSWORD" and never commit passwords.'
  \quit 1
\endif

-- 1. Verify prerequisite migrations (009 and 013) are already applied.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'futurechange_app') THEN
    RAISE EXCEPTION 'Base role futurechange_app is missing. Apply migrations 001..014 before preparing futurechange_runtime.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '013_financial_system') THEN
    RAISE EXCEPTION 'Migration 013_financial_system must be applied before preparing futurechange_runtime.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '014_ai_chatbot') THEN
    RAISE EXCEPTION 'Migration 014_ai_chatbot must be applied before preparing futurechange_runtime.';
  END IF;
END;
$$;

-- 2. Create or harden the non-owner restricted login role `futurechange_runtime`.
--    In Neon, this role inherits least-privilege table/function grants from `futurechange_app`
--    while NEVER owning production tables and NEVER bypassing RLS.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'futurechange_runtime') THEN
    CREATE ROLE futurechange_runtime
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION
      NOBYPASSRLS
      INHERIT;
  ELSE
    ALTER ROLE futurechange_runtime
      LOGIN
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION
      NOBYPASSRLS
      INHERIT;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_roles
     WHERE rolname = 'futurechange_runtime'
       AND rolcanlogin = true
       AND rolsuper = false
       AND rolcreatedb = false
       AND rolcreaterole = false
       AND rolbypassrls = false
       AND rolreplication = false
  ) THEN
    RAISE EXCEPTION 'Restricted runtime role futurechange_runtime failed security attribute verification.';
  END IF;
END;
$$;

SELECT format('ALTER ROLE futurechange_runtime WITH PASSWORD %L', :'runtime_password');
\gexec

-- 3. Grant the least-privilege application role `futurechange_app` to `futurechange_runtime`.
GRANT futurechange_app TO futurechange_runtime;

-- 4. Lock down schema creation so runtime connections cannot create tables, views, or functions in public.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM futurechange_app;
REVOKE CREATE ON SCHEMA public FROM futurechange_runtime;
GRANT USAGE ON SCHEMA public TO futurechange_app;
GRANT USAGE ON SCHEMA public TO futurechange_runtime;

-- 5. Confirm zero table ownership and zero dangerous privileges for both roles.
SELECT
  r.rolname,
  r.rolcanlogin,
  r.rolsuper,
  r.rolcreatedb,
  r.rolcreaterole,
  r.rolbypassrls,
  r.rolreplication,
  (
    SELECT count(*)
      FROM pg_tables t
     WHERE t.schemaname = 'public'
       AND t.tableowner IN ('futurechange_app', 'futurechange_runtime')
  ) AS owned_public_tables
FROM pg_roles r
WHERE r.rolname IN ('futurechange_app', 'futurechange_runtime')
ORDER BY r.rolname;
