# FutureChange production container and database recovery runbook

This runbook prepares portable deployment operations. It does not provision hosting or authorize a production deployment.

## Production environment preflight

After setting the production environment variables in the host's secret manager, run the preflight script before starting the API:

```sh
bash scripts/check-production-env.sh
```

It checks that production mode, PostgreSQL TLS, exact HTTPS origins, an explicit proxy hop count, an owner setup token, and HTTPS email/SMS delivery endpoints are configured. It does not print secret values and does not connect to the database or contact the delivery providers; perform separate live connection and delivery tests.

## API container

Build from the repository root:

```sh
docker build -t futurechange-api:local .
```

The image runs the compiled Fastify API on port 4000 as the unprivileged `node` user. It does not contain PostgreSQL, a reverse proxy, frontend assets, secrets, or database migrations. Supply the required environment variables using the host's secret manager. Do not bake an `.env` file into the image.

The working branch now includes a committed npm v3 workspace lockfile. CI verifies clean `npm ci` installs, and the API image uses `npm ci` for reproducible dependency installation.

## Database and migrations

The migrations create a restricted non-login role named `futurechange_app`; the API must not connect as the schema owner or a superuser. After applying migrations, create the dedicated login role by setting `FUTURECHANGE_RUNTIME_PASSWORD` in the secure administrator shell and running:

```sh
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f database/ops/create-runtime-role.sql
```

Set the API's `DATABASE_URL` to use `futurechange_runtime`. Rotate this password through the same administrator-controlled procedure. Never use the disposable CI superuser as the production API login.

The production API also requires real HTTPS email and SMS delivery webhook endpoints for account verification and Master Owner identity challenges. Configure `EMAIL_DELIVERY_WEBHOOK_URL` and `SMS_DELIVERY_WEBHOOK_URL` (and their API keys if required by the gateway) in the hosting provider's secret store, then test delivery end-to-end before opening registration. The webhook contract is documented in `apps/api/src/contact-delivery.ts`.


- Keep PostgreSQL on a persistent data volume or a managed database service.
- Do not expose port 5432 to the public internet.
- Use separate least-privilege runtime and migration credentials. The API must not run as a database superuser.
- The API does not auto-run migrations at startup.
- Before applying migrations to a persistent database: take an encrypted backup, verify the backup can be decrypted, review the migration set, and obtain owner approval.
- Apply the ordered SQL files from `database/` with a migration-only credential and `psql -v ON_ERROR_STOP=1`. Run the schema assertions and PostgreSQL integration tests against a staging database first.

Example staging command (replace the URL with a private staging connection):

```sh
for migration in database/*.sql; do
  psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$migration"
done
psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f database/tests/security-schema-assertions.sql
```

Do not run this example against production without a reviewed migration list, a verified backup, and explicit owner approval.

## Encrypted backup

Requirements on the backup host: PostgreSQL client tools, GnuPG, a protected passphrase file, and independent off-server storage.

```sh
export DATABASE_URL='...'
export BACKUP_PASSPHRASE_FILE='/secure/path/futurechange-backup-passphrase'
export BACKUP_DIR='/secure/local-backups'
bash scripts/backup-postgres.sh
```

Copy the resulting `.dump.gpg` file to a separate storage account/location. Keep the passphrase separately from the backup. Never commit either item to Git.

## Restore drill

Use a newly created, empty staging database—not the live database. Restore is deliberately guarded by an exact database-name confirmation and does not drop the target database.

```sh
export DATABASE_URL='...staging database URL...'
export BACKUP_PASSPHRASE_FILE='/secure/path/futurechange-backup-passphrase'
export BACKUP_FILE='/secure/local-backups/futurechange-YYYYMMDDTHHMMSSZ.dump.gpg'
export CONFIRM_RESTORE='the_exact_staging_database_name'
bash scripts/restore-postgres.sh
```

After restore, verify schema assertions, PostgreSQL integration tests, authentication, tenant isolation/RLS, owner security, and critical API flows. Record the restore duration and any data-loss window.

## Release gates still required

- Keep the committed npm lockfile current and verify dependency updates through CI using `npm ci`.
- Decide and test the least-privilege PostgreSQL runtime/migration role grants against the actual RLS policies.
- Add a production reverse-proxy/TLS configuration and exact allowed-origin settings.
- Test the container build in CI and run it against disposable PostgreSQL 16.
- Add scheduled off-server backup execution, retention, alerting, and a successful restore drill.
- Configure and test real email/SMS provider endpoints; CI validates the webhook contract but cannot prove provider account delivery.
- Connect reviewed job-data providers and implement ingestion/synchronization before claiming live vacancy discovery. Applicant search preferences are separate from the Job Application Agent's advance consent.
- Perform security review, realistic load testing, and privacy/incident-response checks.

No cloud account, payment method, DNS, public deployment, or persistent database is changed by these files.
