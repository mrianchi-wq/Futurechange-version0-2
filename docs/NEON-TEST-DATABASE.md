# Neon disposable integration-test database

The Neon integration workflow uses two separate credentials for the same isolated database:

- `NEON_TEST_DIRECT_URL`: administrative connection used only by the destructive integration-test harness to apply migrations and reset test fixtures.
- `NEON_TEST_RUNTIME_URL`: restricted application connection used by the API while exercising authentication, tenant isolation, finance, and AI routes.

Never point either secret at production. The workflow refuses database names other than `futurechange_test`, and the runtime URL must use a different login on the same Neon endpoint and database.

## Provision the restricted runtime login

1. In Neon, open the disposable test branch and select the `futurechange_test` database.
2. Open the SQL Editor using the database owner/admin connection.
3. Run the following SQL, replacing the password placeholder with a new, unique password. Do not reuse the admin password.

```sql
CREATE ROLE futurechange_test_runtime
  LOGIN
  PASSWORD 'REPLACE_WITH_A_NEW_RANDOM_PASSWORD'
  NOSUPERUSER
  NOCREATEDB
  NOCREATEROLE
  NOBYPASSRLS
  INHERIT;

GRANT futurechange_app TO futurechange_test_runtime;
```

The `futurechange_app` role is created by migration `009_database_security_and_rls.sql`. Apply the repository migrations first if it does not exist. The runtime login inherits only the application role's grants; it must not own application tables, bypass row-level security, create roles, or create databases.

## Add the GitHub Actions secret

In the repository, open **Settings → Secrets and variables → Actions → New repository secret**:

- Name: `NEON_TEST_RUNTIME_URL`
- Value: the Neon connection string for role `futurechange_test_runtime`, database `futurechange_test`, on the exact same disposable endpoint as `NEON_TEST_DIRECT_URL`.

Keep the existing `NEON_TEST_DIRECT_URL` secret unchanged. Never paste either connection string into issues, pull requests, chat, or committed files.

## Run the test

Open **Actions → FutureChange Neon chatbot integration test → Run workflow**, select the intended branch, and run it. The workflow validates both URLs without printing credentials, then runs the destructive integration suite against the disposable test database.

The runtime test role is intentionally provisioned outside the test run. The test harness does not attempt to create, alter, or drop PostgreSQL roles, which is compatible with managed Neon role permissions.
