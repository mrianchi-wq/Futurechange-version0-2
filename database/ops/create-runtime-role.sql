-- Run as the database administrator after migrations 001-016.
-- Supply the password via FUTURECHANGE_RUNTIME_PASSWORD in the process environment.
-- This creates a login role that inherits only the privileges granted to futurechange_app.
\set ON_ERROR_STOP on
\getenv runtime_password FUTURECHANGE_RUNTIME_PASSWORD

SELECT format(
  'CREATE ROLE futurechange_runtime LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L',
  :'runtime_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'futurechange_runtime')
\gexec

ALTER ROLE futurechange_runtime
  LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION
  PASSWORD :'runtime_password';

GRANT futurechange_app TO futurechange_runtime;

DO $$
BEGIN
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
    RAISE EXCEPTION 'futurechange_runtime is not correctly restricted or does not inherit futurechange_app';
  END IF;
END;
$$;

\unset runtime_password
