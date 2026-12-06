# Neon PostgreSQL Production Setup Guide (FutureChange Version 0.2)

This guide covers connecting FutureChange Version 0.2 safely to a Neon PostgreSQL production database without altering existing custom authentication, migrations `001`–`014`, RLS isolation, or financial security invariants.

## 1. Two-Role Connection Strategy

Never configure the API runtime `DATABASE_URL` with the Neon owner/admin role (`neondb_owner`), because table owners bypass Row-Level Security unless `FORCE ROW LEVEL SECURITY` is set on every table and also hold DDL (`DROP`, `ALTER`, `TRUNCATE`) permissions.

Instead, separate connections into two roles:

| Purpose | Role | Neon Endpoint | Where Configured |
| --- | --- | --- | --- |
| Schema migrations (`001`–`014`) & assertions | Neon owner role (`neondb_owner`) | **Direct** (non-pooler) endpoint | Local operator shell / protected release step only — **never** in runtime app env |
| Runtime Fastify API server (`@futurechange/api`) | Restricted `futurechange_runtime` (inherits `futurechange_app`) | **`-pooler`** endpoint | Server-side secret `DATABASE_URL` (or `DATABASEURL` in Google AI Studio if underscores are restricted) |

## 2. Step-by-Step Neon Provisioning (When Approved)

### Step A: Apply migrations `001`–`014` over the Direct Owner URL
Using your Neon **Direct** connection string (`NEON_DIRECT_ADMIN_URL`, with `neondb_owner` and `?sslmode=verify-full`), run migrations in strict numerical order (`001` through `014`), then run the schema assertions check:

```bash
for migration in \
  database/001_initial_foundation.sql \
  database/002_security_foundation.sql \
  database/003_owner_security_pin.sql \
  database/004_owner_action_grants.sql \
  database/005_workspace_invitations.sql \
  database/006_job_application_foundation.sql \
  database/007_job_matching_catalog.sql \
  database/008_owner_password_recovery.sql \
  database/009_database_security_and_rls.sql \
  database/010_private_resources_and_cleanup.sql \
  database/011_owner_identity_management.sql \
  database/012_rls_policy_fixes.sql \
  database/013_financial_system.sql \
  database/014_ai_chatbot.sql; do
  psql "$NEON_DIRECT_ADMIN_URL" -v ON_ERROR_STOP=1 -f "$migration"
done

psql "$NEON_DIRECT_ADMIN_URL" -v ON_ERROR_STOP=1 -f database/tests/security-schema-assertions.sql
```

### Step B: Create the Restricted Runtime Role (`futurechange_runtime`)
Generate a strong random password (`openssl rand -base64 36`) in a private shell without committing it to Git:

```bash
NEON_RUNTIME_ROLE_PASSWORD="$(openssl rand -hex 24)"
psql "$NEON_DIRECT_ADMIN_URL" \
  -v runtime_password="$NEON_RUNTIME_ROLE_PASSWORD" \
  -v ON_ERROR_STOP=1 \
  -f database/ops/prepare_neon_runtime_role.sql
```

Verify the final query output confirms:
- `futurechange_runtime`: `rolcanlogin = t`, `rolsuper = f`, `rolcreatedb = f`, `rolcreaterole = f`, `rolbypassrls = f`, `owned_public_tables = 0`.
- `futurechange_app`: `rolcanlogin = f`, `rolsuper = f`, `rolbypassrls = f`, `owned_public_tables = 0`.

### Step C: Construct the Runtime `DATABASE_URL`
Copy your Neon **`-pooler`** hostname and database name, and replace the username and password with `futurechange_runtime` and the generated password:

```text
postgresql://futurechange_runtime:<GENERATED_PASSWORD>@<NEON_POOLER_HOST>/<NEON_DB_NAME>?sslmode=verify-full&channel_binding=require
```

Set that connection string ONLY in your server-side Secrets / environment configuration:
- Prefer `DATABASE_URL` (standard).
- If your secret manager strips underscores (e.g., Google AI Studio), saving `DATABASEURL` is supported and automatically normalized to `DATABASE_URL` on the API server without ever exposing it to the client bundle.

Note on Transaction Pooling (`-pooler`): FutureChange's `withUserTransaction()` sets `SET LOCAL app.current_user_id` inside `BEGIN ... COMMIT` transaction blocks, which works cleanly with Neon's PgBouncer transaction pooler (`max: 10`, `idleTimeoutMillis: 30000`, `connectionTimeoutMillis: 15000`, TLS `rejectUnauthorized: true`).

## 3. Additional Required Production Secrets & Env Vars

Before deploying or serving production traffic (`NODE_ENV=production`), ensure all required server-side environment variables are configured in Secrets:
- `NODE_ENV=production`
- `DATABASE_URL` (or `DATABASEURL`) using the restricted `futurechange_runtime` role
- `FINANCE_DATA_ENCRYPTION_KEY` (required when `NODE_ENV=production` to encrypt Indian bank account numbers with AES-256-GCM)
- `ALLOWED_ORIGINS` (comma-separated explicit production frontend origins for CORS/CSRF)
- `TRUST_PROXY` (`1` or exact reverse-proxy setting)
- `OWNER_SETUP_TOKEN` (minimum 32-character secret for initial Master Owner enrollment, then remove or rotate after enrollment)
- Payment & notification secrets as applicable (`PAYMENT_GATEWAY_MODE`, `RAZORPAY_*`, `EMAIL_DELIVERY_*`, `SMS_DELIVERY_*`)
- `GEMINI_API_KEY` (or `GEMINIAPIKEY`) strictly server-side if AI features are enabled

## 4. Neon Chatbot Verification

The chatbot's persistent conversation schema is migration `014_ai_chatbot.sql`. It creates `ai_conversations` and `ai_messages`, enforces owner isolation with forced Row-Level Security, and grants access to the restricted application role. Apply migration 014 with the direct owner connection only after migrations 001–013, then run `database/tests/security-schema-assertions.sql`.

For the safe destructive integration test procedure, use the separate guide [`NEON-DATABASE-TEST.md`](./NEON-DATABASE-TEST.md). Never point the destructive integration test at the existing production/main Neon branch or its `neondb` database.
