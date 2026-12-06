# Neon Database Test — FutureChange Version 0.2

This runbook is specifically for testing the FutureChange PostgreSQL schema and AI chatbot (migration 014) on Neon. It is deliberately separate from the production setup guide.

## Safety: do not run the destructive integration suite on production

`apps/api/tests/pg-integration.test.ts` is a destructive integration suite. It applies missing migrations and executes `TRUNCATE ... RESTART IDENTITY CASCADE` against its target database before seeding test data. The safety guard in `apps/api/tests/pg-safety.ts` rejects protected names such as `neondb`, `production`, and `main`, and rejects remote execution unless the explicit disposable-target confirmation is set.

**Never point `PG_INTEGRATION_URL` at the existing production/main Neon database, the app's live `DATABASE_URL`, or any database containing user data.**

## 1. Prepare an isolated Neon target

1. In the Neon Console, create a separate test branch for this test. Do not change the existing production/main branch.
2. On that test branch, create a brand-new empty database named `futurechange_test`. Do not use the default `neondb` database, and do not use a database copied with existing user records.
3. Use the Neon owner/migration role's **direct (non-pooler)** connection string for this one-time schema test. Keep it private; do not paste it into chat or commit it.
4. Confirm the URL's database path is exactly `/futurechange_test` and its host is the isolated test branch endpoint.

The test harness must use the owner/migration connection because it applies migrations and creates a restricted test login role. This is a test-only exception; the deployed API must use the restricted `futurechange_runtime` role over the Neon `-pooler` endpoint.

## 2. Run the full PostgreSQL integration suite

**Phone-friendly GitHub Actions method (recommended):**

1. In GitHub repository Settings → Secrets and variables → Actions, create a repository secret named `NEON_TEST_DIRECT_URL`.
2. Set its value to the direct owner/migration connection string for the isolated Neon branch's empty `futurechange_test` database. Never paste this value into chat, an issue, a commit, or a screenshot.
3. Open the repository's Actions tab and select **FutureChange Neon chatbot integration test**.
4. Choose **Run workflow** and select branch `fix/neon-chatbot-end-to-end` (or the approved branch containing this workflow).
5. Open the run and check that the job succeeds.

The workflow validates the database name and Neon hostname without printing the connection string, then runs the PostgreSQL integration suite. It intentionally uses a separate secret and never falls back to the app's production `DATABASE_URL`.

**Shell method (alternative):**

Run from the repository root in a trusted development/CI shell with dependencies installed:

```bash
PG_INTEGRATION_REQUIRED=1 \
ALLOW_DESTRUCTIVE_REMOTE_TEST_DB=I_CONFIRM_DISPOSABLE_TEST_BRANCH \
PG_INTEGRATION_URL="$NEON_TEST_DIRECT_URL" \
npm run test:pg --workspace @futurechange/api
```

Set `NEON_TEST_DIRECT_URL` only in the shell/session running the test. Do not put the URL in source files, GitHub commits, frontend variables, or screenshots. Do not use the production runtime `DATABASE_URL` as a shortcut.

The suite applies migrations 001–014 to a fresh test database and checks:
- restricted runtime role and forced Row-Level Security;
- authentication/session and tenant isolation foundations;
- migration 013 financial ledger invariants (test data only);
- migration 014 chatbot persistence, multi-turn history, user-to-user isolation, private resume attachment ownership, archive protection, failure persistence, and retry;
- audit and schema assertions.

The suite truncates seeded application tables inside this disposable database. That is why the isolated branch and empty database are mandatory.

## 3. Verify chatbot provider separately

The PostgreSQL integration suite injects a deterministic fake AI response. This is intentional: it tests the complete API-to-Neon persistence path without depending on an external model provider, billing, quota, or live API secret.

After the database suite passes, configure the real AI provider secret only in the API server's private secret store (`GEMINI_API_KEY`, or `GEMINIAPIKEY` where the secret manager removes underscores). The current API implementation uses Google Gemini; Neon stores the conversations and messages but does not generate AI responses.

Then:
1. Sign in to the app with an authorized Master Owner account.
2. Call the owner-only `POST /ai/verify` endpoint through the app's authenticated session. A successful response confirms the configured Gemini credential/model can generate a response.
3. Sign in as a normal test user and send a new chatbot message from the UI.
4. Confirm the assistant reply appears, reload the page, reopen the same conversation, and verify both user and assistant messages remain.
5. Send a second message to confirm multi-turn context, then test retry after a controlled provider failure if a safe test environment is available.

Do not create a new Master Owner or change Master Owner credentials for this test. Do not deploy production as part of verification.

## 4. Runtime configuration after verification

The deployed API should use the restricted `futurechange_runtime` login, inherit `futurechange_app` privileges, and connect through the Neon `-pooler` endpoint with verified TLS (`sslmode=verify-full`). Never use `neondb_owner` as the application runtime account.

See [NEON-SETUP.md](./NEON-SETUP.md) for the production connection-role model. Production migration execution and deployment remain separate approval-gated operations.
