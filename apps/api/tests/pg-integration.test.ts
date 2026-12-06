import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import { Pool } from "pg";
import { registerAiRoutes, type AiRoutesOptions } from "../src/ai-routes.js";
import { registerAuthRoutes } from "../src/auth.js";
import { buildPoolConfig, resolveDatabaseUrlWithSource } from "../src/db-config.js";
import { registerFinanceRoutes } from "../src/finance.js";
import { GeminiEmptyResponseError } from "../src/gemini.js";
import { registerHttpSecurity } from "../src/http-security.js";
import { registerJobApplicationRoutes } from "../src/job-applications.js";
import { registerTenantRoutes } from "../src/tenancy.js";
import { withUserTransaction } from "../src/tenant-context.js";
import type { ContactDeliveryProvider } from "../src/contact-delivery.js";
import { assertDisposableTestDatabase } from "./pg-safety.js";

const DB_URL =
  process.env.PG_INTEGRATION_URL?.trim() || resolveDatabaseUrlWithSource(process.env).databaseUrl;
const REQUIRED = process.env.PG_INTEGRATION_REQUIRED === "1";

if (!DB_URL && REQUIRED) {
  throw new Error(
    "PG_INTEGRATION_REQUIRED=1 is set, but PG_INTEGRATION_URL, DATABASE_URL, or DATABASEURL is missing."
  );
}

const MIGRATIONS = [
  "001_initial_foundation.sql",
  "002_security_foundation.sql",
  "003_owner_security_pin.sql",
  "004_owner_action_grants.sql",
  "005_workspace_invitations.sql",
  "006_job_application_foundation.sql",
  "007_job_matching_catalog.sql",
  "008_owner_password_recovery.sql",
  "009_database_security_and_rls.sql",
  "010_private_resources_and_cleanup.sql",
  "011_owner_identity_management.sql",
  "012_rls_policy_fixes.sql",
  "013_financial_system.sql",
  "014_ai_chatbot.sql"
] as const;

function parseCookies(setCookieHeader: string | string[] | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  for (const raw of list) {
    const first = raw.split(";")[0];
    const eq = first.indexOf("=");
    if (eq > 0) {
      cookies[first.slice(0, eq).trim()] = decodeURIComponent(first.slice(eq + 1).trim());
    }
  }
  return cookies;
}

function cookieHeader(jar: Record<string, string>): string {
  return Object.entries(jar)
    .filter(([, value]) => value.length > 0)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join("; ");
}

function mergeCookies(jar: Record<string, string>, setCookieHeader: string | string[] | undefined): void {
  const updated = parseCookies(setCookieHeader);
  for (const [name, value] of Object.entries(updated)) {
    if (!value) delete jar[name];
    else jar[name] = value;
  }
}

async function createRuntimeUserUrl(adminPool: Pool, adminUrl: string): Promise<string> {
  const runtimePassword = randomBytes(18).toString("hex");
  await adminPool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'futurechange_runtime_test') THEN
        CREATE ROLE futurechange_runtime_test LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT;
      ELSE
        ALTER ROLE futurechange_runtime_test LOGIN NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT;
      END IF;

      IF NOT EXISTS (
        SELECT 1
          FROM pg_roles
         WHERE rolname = 'futurechange_runtime_test'
           AND rolcanlogin = true
           AND rolsuper = false
           AND rolbypassrls = false
           AND rolcreatedb = false
           AND rolcreaterole = false
      ) THEN
        RAISE EXCEPTION 'Runtime test role futurechange_runtime_test failed restricted attribute verification.';
      END IF;
    END;
    $$;
  `);
  await adminPool.query(`ALTER ROLE futurechange_runtime_test WITH PASSWORD '${runtimePassword}'`);
  await adminPool.query("GRANT futurechange_app TO futurechange_runtime_test");

  const parsed = new URL(adminUrl);
  parsed.username = "futurechange_runtime_test";
  parsed.password = runtimePassword;
  return parsed.toString();
}

async function ensureSchema(adminPool: Pool): Promise<void> {
  const migrationsTbl = await adminPool.query<{ tbl: string | null }>(
    "SELECT to_regclass('public.schema_migrations')::text AS tbl"
  );
  if (migrationsTbl.rows[0]?.tbl) {
    const latest = await adminPool.query(
      "SELECT 1 FROM schema_migrations WHERE version = '014_ai_chatbot' LIMIT 1"
    );
    if (latest.rowCount) return;
  }

  const dbDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../database");
  if (!migrationsTbl.rows[0]?.tbl) {
    for (const filename of MIGRATIONS) {
      const sql = await readFile(path.join(dbDir, filename), "utf8");
      await adminPool.query(sql);
    }
    return;
  }

  const applied = new Set(
    (await adminPool.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map(r => r.version)
  );
  for (const filename of MIGRATIONS) {
    const version = filename.replace(/\.sql$/, "");
    if (applied.has(version)) continue;
    const sql = await readFile(path.join(dbDir, filename), "utf8");
    await adminPool.query(sql);
  }
}

function createSpyDelivery() {
  const emailVerifications: Array<{ to: string; code: string; purpose: string }> = [];
  const phoneOtps: Array<{ to: string; code: string; purpose: string }> = [];
  const provider: ContactDeliveryProvider = {
    isEmailConfigured: () => true,
    isSmsConfigured: () => true,
    async sendEmailVerification(payload) { emailVerifications.push(payload); },
    async sendEmailSecurityNotice() {},
    async sendPhoneOtp(payload) { phoneOtps.push(payload); },
    async sendPhoneSecurityNotice() {}
  };
  return { provider, emailVerifications, phoneOtps };
}

async function buildApiApp(
  pool: Pool,
  contactDelivery?: ContactDeliveryProvider,
  aiOptions?: AiRoutesOptions
) {
  const app = Fastify({ logger: false, trustProxy: true });
  registerHttpSecurity(app);
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, pool, contactDelivery ? { contactDelivery } : {});
  await registerTenantRoutes(app, pool);
  await registerJobApplicationRoutes(app, pool);
  await registerFinanceRoutes(app, pool);
  await registerAiRoutes(app, pool, aiOptions);
  return app;
}

test("PostgreSQL real integration tests: concurrency, recovery replay, RLS tenant isolation, migration 013 financial ledger, and append-only audit", { skip: !DB_URL }, async t => {
  assertDisposableTestDatabase(DB_URL!, process.env);

  const adminPool = new Pool(buildPoolConfig(DB_URL!, process.env));
  await ensureSchema(adminPool);
  const runtimeUrl = await createRuntimeUserUrl(adminPool, DB_URL!);
  const appPool = new Pool(buildPoolConfig(runtimeUrl, process.env));

  // Protect against accidental execution on non-disposable databases before truncating.
  assertDisposableTestDatabase(DB_URL!, process.env);
  await adminPool.query("TRUNCATE app_users, organizations, audit_events, owner_identity_challenges, job_source_registry RESTART IDENTITY CASCADE");

  // Re-ensure system financial chart-of-accounts rows if CASCADE reset financial_accounts.
  await adminPool.query(`
    INSERT INTO financial_accounts (account_code, owner_user_id, account_category, sub_type) VALUES
      ('SYS_GATEWAY_CLEARING', NULL, 'asset', 'gateway_clearing'),
      ('SYS_SUBSCRIPTION_REVENUE', NULL, 'revenue', 'platform_subscription_revenue'),
      ('SYS_SERVICE_REVENUE', NULL, 'revenue', 'platform_service_revenue'),
      ('SYS_REFERRAL_EXPENSE', NULL, 'expense', 'referral_reward_expense'),
      ('SYS_EARNING_EXPENSE', NULL, 'expense', 'earning_payout_expense'),
      ('SYS_WITHDRAWAL_CLEARING', NULL, 'clearing', 'withdrawal_clearing'),
      ('SYS_REFUND_CONTRA', NULL, 'revenue', 'refund_contra_revenue'),
      ('SYS_PLATFORM_ADJUSTMENT', NULL, 'clearing', 'platform_adjustment')
    ON CONFLICT (account_code) DO NOTHING
  `);

  t.after(async () => {
    await appPool.end();
    await adminPool.end();
  });

  await t.test("restricted runtime role does not own tables or possess BYPASSRLS", async () => {
    const roleCheck = await appPool.query<{
      current_user: string;
      rolcanlogin: boolean;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      owned_tables: string;
    }>(
      `SELECT
         current_user,
         rolcanlogin,
         rolsuper,
         rolbypassrls,
         rolcreatedb,
         rolcreaterole,
         (
           SELECT count(*)::text
             FROM pg_tables t
            WHERE t.schemaname = 'public'
              AND t.tableowner IN ('futurechange_app', 'futurechange_runtime_test')
         ) AS owned_tables
       FROM pg_roles
       WHERE rolname = current_user`
    );
    assert.equal(roleCheck.rows[0]?.current_user, "futurechange_runtime_test");
    assert.equal(roleCheck.rows[0]?.rolcanlogin, true);
    assert.equal(roleCheck.rows[0]?.rolsuper, false);
    assert.equal(roleCheck.rows[0]?.rolbypassrls, false);
    assert.equal(roleCheck.rows[0]?.rolcreatedb, false);
    assert.equal(roleCheck.rows[0]?.rolcreaterole, false);
    assert.equal(Number(roleCheck.rows[0]?.owned_tables ?? -1), 0);
  });

  const ownerJar: Record<string, string> = {};
  const ownerPassword = "OwnerTestPassword!2026";
  const ownerPin = "246810";

  await t.test("Master Owner enrollment OTP, identity/lost-contact recovery, concurrent PIN lockout, and recovery replay", async () => {
    const prevSetupToken = process.env.OWNER_SETUP_TOKEN;
    process.env.OWNER_SETUP_TOKEN = "integration-setup-token-minimum-32-chars";
    const spy = createSpyDelivery();
    const app = await buildApiApp(appPool, spy.provider);

    try {
      const statusBefore = await app.inject({
        method: "GET",
        url: "/auth/owner/enrollment/status"
      });
      assert.equal(statusBefore.statusCode, 200);
      assert.equal(statusBefore.json().ownerEnrolled, false);
      assert.equal(statusBefore.json().enrollmentAvailable, true);

      const reqCode = await app.inject({
        method: "POST",
        url: "/auth/owner/enrollment/request-code",
        headers: { "x-requested-with": "FutureChangeWeb" },
        payload: { email: "Owner.Integration@Example.com", setupToken: process.env.OWNER_SETUP_TOKEN }
      });
      assert.equal(reqCode.statusCode, 200);
      const enrollmentCode = spy.emailVerifications.at(-1)?.code;
      assert.ok(enrollmentCode);

      const setup = await app.inject({
        method: "POST",
        url: "/auth/owner/setup",
        headers: { "x-requested-with": "FutureChangeWeb" },
        payload: {
          email: "Owner.Integration@Example.com",
          password: ownerPassword,
          displayName: "Master Owner",
          setupToken: process.env.OWNER_SETUP_TOKEN,
          initialPin: ownerPin,
          confirmInitialPin: ownerPin,
          emailVerificationCode: enrollmentCode
        }
      });
      assert.equal(setup.statusCode, 201);
      assert.equal(setup.json().emailVerified, true);
      assert.equal(setup.json().pinConfigured, true);
      assert.equal(setup.json().recoveryCodes.length, 10);
      mergeCookies(ownerJar, setup.headers["set-cookie"]);

      const statusAfter = await app.inject({
        method: "GET",
        url: "/auth/owner/enrollment/status"
      });
      assert.equal(statusAfter.statusCode, 200);
      assert.equal(statusAfter.json().ownerEnrolled, true);
      assert.equal(statusAfter.json().enrollmentAvailable, false);

      // Duplicate Master Owner enrollment must be rejected
      const duplicateSetup = await app.inject({
        method: "POST",
        url: "/auth/owner/setup",
        headers: { "x-requested-with": "FutureChangeWeb" },
        payload: {
          email: "second.owner@example.com",
          password: ownerPassword,
          displayName: "Second Owner",
          setupToken: process.env.OWNER_SETUP_TOKEN,
          emailVerificationCode: enrollmentCode
        }
      });
      assert.equal(duplicateSetup.statusCode, 409);

      // Ordinary login must refuse Master Owner accounts
      const ordinaryLoginRes = await app.inject({
        method: "POST",
        url: "/auth/login",
        headers: { "x-requested-with": "FutureChangeWeb" },
        payload: { email: "owner.integration@example.com", password: ownerPassword }
      });
      assert.equal(ordinaryLoginRes.statusCode, 401);

      // Private Master Owner login challenge + step-up OTP verification (case-insensitive)
      const challengeRes = await app.inject({
        method: "POST",
        url: "/auth/owner/login/challenge",
        headers: { "x-requested-with": "FutureChangeWeb" },
        payload: { email: "OWNER.INTEGRATION@EXAMPLE.COM", password: ownerPassword }
      });
      assert.equal(challengeRes.statusCode, 200);
      const stepUpCode = spy.emailVerifications.at(-1)?.code;
      const loginRes = await app.inject({
        method: "POST",
        url: "/auth/owner/login",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: cookieHeader(ownerJar) },
        payload: {
          email: "owner.integration@example.com",
          password: ownerPassword,
          challengeId: challengeRes.json().challengeId,
          stepUpCode
        }
      });
      assert.equal(loginRes.statusCode, 200);
      mergeCookies(ownerJar, loginRes.headers["set-cookie"]);

      // Concurrent PIN lockout: 6 parallel wrong attempts should lock at 5
      const wrongAttempts = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          app.inject({
            method: "POST",
            url: "/auth/owner/security-pin/verify",
            headers: {
              "x-requested-with": "FutureChangeWeb",
              "x-forwarded-for": `198.51.100.${10 + i}`,
              cookie: cookieHeader(ownerJar)
            },
            payload: { pin: "999999", scope: "owner.security.manage" }
          })
        )
      );
      assert.equal(wrongAttempts.some(r => r.statusCode === 429 || r.statusCode === 401), true);

      const postLockVerify = await app.inject({
        method: "POST",
        url: "/auth/owner/security-pin/verify",
        headers: {
          "x-requested-with": "FutureChangeWeb",
          "x-forwarded-for": "198.51.100.99",
          cookie: cookieHeader(ownerJar)
        },
        payload: { pin: ownerPin, scope: "owner.security.manage" }
      });
      assert.equal(postLockVerify.statusCode, 429);

      const activeGrants = await adminPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM owner_action_grants WHERE consumed_at IS NULL AND expires_at > now()"
      );
      assert.equal(Number(activeGrants.rows[0]?.count ?? 0), 0);

      // Clear PIN lockout via admin DB only to proceed to identity and recovery tests cleanly
      await adminPool.query("UPDATE owner_security_credentials SET failed_attempts = 0, locked_until = NULL");

      const pinOk = await app.inject({
        method: "POST",
        url: "/auth/owner/security-pin/verify",
        headers: {
          "x-requested-with": "FutureChangeWeb",
          "x-forwarded-for": "198.51.100.100",
          cookie: cookieHeader(ownerJar)
        },
        payload: { pin: ownerPin, scope: "owner.security.manage" }
      });
      assert.equal(pinOk.statusCode, 200);
      mergeCookies(ownerJar, pinOk.headers["set-cookie"]);

      const regen = await app.inject({
        method: "POST",
        url: "/auth/owner/recovery-codes/regenerate",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: cookieHeader(ownerJar) },
        payload: { currentPassword: ownerPassword }
      });
      assert.equal(regen.statusCode, 200);
      const codes = regen.json().recoveryCodes as string[];
      assert.equal(codes.length, 10);

      // Lost-contact email recovery via real PostgreSQL (exercises JSONB audit logging + challenge table 011)
      const pinForLost = await app.inject({
        method: "POST",
        url: "/auth/owner/security-pin/verify",
        headers: {
          "x-requested-with": "FutureChangeWeb",
          "x-forwarded-for": "198.51.100.101",
          cookie: cookieHeader(ownerJar)
        },
        payload: { pin: ownerPin, scope: "owner.security.manage" }
      });
      assert.equal(pinForLost.statusCode, 200);
      mergeCookies(ownerJar, pinForLost.headers["set-cookie"]);

      const lostReq = await app.inject({
        method: "POST",
        url: "/auth/owner/identity/lost-contact/request",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: cookieHeader(ownerJar) },
        payload: {
          currentPassword: ownerPassword,
          recoveryCode: codes[1],
          targetChannel: "email",
          newContact: "owner.recovered.pg@example.com"
        }
      });
      assert.equal(lostReq.statusCode, 200);
      const lostOtp = spy.emailVerifications.at(-1)?.code;
      const lostConfirm = await app.inject({
        method: "POST",
        url: "/auth/owner/identity/lost-contact/confirm",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: cookieHeader(ownerJar) },
        payload: { challengeId: lostReq.json().challengeId, code: lostOtp }
      });
      assert.equal(lostConfirm.statusCode, 200);
      assert.equal(lostConfirm.json().targetValue, "owner.recovered.pg@example.com");

      const oldSessionCookie = cookieHeader({ fc_session: ownerJar.fc_session });
      const recoveredPassword = "RecoveredOwnerPassword!2026";

      // Simultaneous recovery-code replay: only 1 of 4 parallel attempts can succeed
      const recoverAttempts = await Promise.all(
        Array.from({ length: 4 }, (_, i) =>
          app.inject({
            method: "POST",
            url: "/auth/owner/password/recover",
            headers: {
              "x-requested-with": "FutureChangeWeb",
              "x-forwarded-for": `203.0.113.${20 + i}`
            },
            payload: {
              email: "OWNER.RECOVERED.PG@EXAMPLE.COM",
              recoveryCode: codes[0],
              newPassword: recoveredPassword,
              confirmPassword: recoveredPassword
            }
          })
        )
      );
      const succeeded = recoverAttempts.filter(r => r.statusCode === 200);
      const rejected = recoverAttempts.filter(r => r.statusCode === 400);
      assert.equal(succeeded.length, 1);
      assert.equal(rejected.length, 3);

      // Old session is revoked and fails /auth/me
      const oldSessionCheck = await app.inject({
        method: "GET",
        url: "/auth/me",
        headers: { cookie: oldSessionCookie }
      });
      assert.equal(oldSessionCheck.statusCode, 401);

      // All recovery codes invalidated
      const unusedCodes = await adminPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM owner_password_recovery_codes WHERE used_at IS NULL"
      );
      assert.equal(Number(unusedCodes.rows[0]?.count ?? 0), 0);
    } finally {
      if (prevSetupToken === undefined) delete process.env.OWNER_SETUP_TOKEN;
      else process.env.OWNER_SETUP_TOKEN = prevSetupToken;
      await app.close();
    }
  });

  await t.test("withUserTransaction, positive/negative RLS tenant isolation, invitation security, private-resource grants, and append-only audit", async () => {
    const app = await buildApiApp(appPool);
    try {
      // Ordinary registration against real PG (verifies fixed auth.registered JSONB insert)
      const regRes = await app.inject({
        method: "POST",
        url: "/auth/register",
        headers: { "x-requested-with": "FutureChangeWeb", "x-forwarded-for": "198.51.100.201" },
        payload: {
          email: "registered.pg@example.com",
          password: "RegisteredPgPassword!2026",
          confirmPassword: "RegisteredPgPassword!2026",
          displayName: "Registered User",
          accountType: "individual"
        }
      });
      assert.equal(regRes.statusCode, 201);
      const regJar: Record<string, string> = {};
      mergeCookies(regJar, regRes.headers["set-cookie"]);
      const regWorkspaces = await app.inject({
        method: "GET",
        url: "/workspaces",
        headers: { cookie: cookieHeader(regJar) }
      });
      assert.equal(regWorkspaces.statusCode, 200);
      assert.equal(regWorkspaces.json().workspaces.length, 1);
      assert.equal(regWorkspaces.json().workspaces[0].workspace_type, "personal");

      // Seed three separate users directly (simulating registered individual, agency A user, agency B user)
      const userRes = await adminPool.query<{ id: string; email: string }>(
        `INSERT INTO app_users (email, display_name)
         VALUES
           ('individual.pg@example.com', 'Individual User'),
           ('agency.a@example.com', 'Agency A Lead'),
           ('agency.b@example.com', 'Agency B Lead')
         RETURNING id, email`
      );
      const [individual, agencyA, agencyB] = userRes.rows;

      const sessionTokens: Record<string, string> = {};
      for (const u of [individual, agencyA, agencyB]) {
        const raw = randomBytes(24).toString("hex");
        const { createHash } = await import("node:crypto");
        const hash = createHash("sha256").update(raw, "utf8").digest("hex");
        await adminPool.query(
          "INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
          [u.id, hash]
        );
        sessionTokens[u.id] = raw;
      }

      // Agency A creates Org A, Agency B creates Org B (verifies 012 workspaces RETURNING RLS fix)
      const orgARes = await app.inject({
        method: "POST",
        url: "/organizations",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[agencyA.id]}` },
        payload: { name: "Agency Alpha", organizationType: "agency" }
      });
      assert.equal(orgARes.statusCode, 201);
      const orgA = orgARes.json().organization;

      const orgBRes = await app.inject({
        method: "POST",
        url: "/organizations",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[agencyB.id]}` },
        payload: { name: "Agency Beta", organizationType: "agency" }
      });
      assert.equal(orgBRes.statusCode, 201);
      const orgB = orgBRes.json().organization;

      // Cross-tenant RLS verification directly via appPool
      const agencyBSeesOrgA = await withUserTransaction(appPool, agencyB.id, async client => {
        const res = await client.query("SELECT id FROM organizations WHERE id = $1", [orgA.id]);
        return res.rowCount ?? 0;
      });
      assert.equal(agencyBSeesOrgA, 0, "RLS must prevent Agency B from reading Agency A organizations");

      const agencyBUpdatesWorkspaceA = await withUserTransaction(appPool, agencyB.id, async client => {
        const res = await client.query("UPDATE workspaces SET name = 'Tampered' WHERE id = $1", [orgA.workspaceId]);
        return res.rowCount ?? 0;
      });
      assert.equal(agencyBUpdatesWorkspaceA, 0, "RLS must prevent cross-tenant workspace updates");

      // Invitation security: Agency A invites Individual; Individual CANNOT abuse invite to insert into Org B workspace
      const inviteRes = await app.inject({
        method: "POST",
        url: `/workspaces/${orgA.workspaceId}/invitations`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[agencyA.id]}` },
        payload: { email: individual.email, role: "member" }
      });
      assert.equal(inviteRes.statusCode, 201);
      const inviteToken = inviteRes.json().invitation.token as string;

      await assert.rejects(
        () => withUserTransaction(appPool, individual.id, client =>
          client.query(
            "INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')",
            [orgB.workspaceId, individual.id]
          )
        ),
        /row-level security policy|foreign key constraint/i
      );

      const acceptRes = await app.inject({
        method: "POST",
        url: "/workspace-invitations/accept",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[individual.id]}` },
        payload: { token: inviteToken }
      });
      assert.equal(acceptRes.statusCode, 200);

      // Revoke Individual's membership so Individual is no longer an active org member
      const revokeMemberRes = await app.inject({
        method: "DELETE",
        url: `/workspaces/${orgA.workspaceId}/members/${individual.id}`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[agencyA.id]}` }
      });
      assert.equal(revokeMemberRes.statusCode, 200);

      // Unscoped pool query without app.current_user_id must return zero tenant rows
      const unscopedOrgs = await appPool.query("SELECT id FROM organizations");
      assert.equal(unscopedOrgs.rowCount, 0);

      // Transaction rollback & pool reuse cleanup check
      await assert.rejects(async () => {
        await withUserTransaction(appPool, individual.id, async client => {
          const current = await client.query<{ val: string }>("SELECT current_setting('app.current_user_id', true) AS val");
          assert.equal(current.rows[0]?.val, individual.id);
          await client.query(
            "INSERT INTO individual_private_resources (owner_user_id, resource_type, title) VALUES ($1, 'resume', 'Rolled Back')",
            [individual.id]
          );
          throw new Error("Force rollback");
        });
      }, /Force rollback/);

      const leakedSetting = await appPool.query<{ val: string | null }>(
        "SELECT NULLIF(current_setting('app.current_user_id', true), '') AS val"
      );
      assert.equal(leakedSetting.rows[0]?.val, null, "rollback must clear transaction-local app.current_user_id");

      // Individual creates a private resource and tests grant-gated organization access
      const resourceRes = await app.inject({
        method: "POST",
        url: "/private-resources",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[individual.id]}` },
        payload: { resourceType: "resume", title: "Principal Engineer CV", contentSummary: "Confidential CV" }
      });
      assert.equal(resourceRes.statusCode, 201);
      const resourceId = resourceRes.json().resource.id as string;

      // Without a grant, Agency A is denied both via API and via RLS SQL
      const deniedBeforeGrant = await app.inject({
        method: "GET",
        url: `/private-resources/${resourceId}?organizationId=${orgA.id}&purpose=Consider%20for%20Staff%20Role`,
        headers: { cookie: `fc_session=${sessionTokens[agencyA.id]}` }
      });
      assert.equal(deniedBeforeGrant.statusCode, 404);

      const rlsBeforeGrant = await withUserTransaction(appPool, agencyA.id, async client => {
        const res = await client.query("SELECT id FROM individual_private_resources WHERE id = $1", [resourceId]);
        return res.rowCount ?? 0;
      });
      assert.equal(rlsBeforeGrant, 0);

      // Grant Agency A access with explicit purpose
      const grantRes = await app.inject({
        method: "POST",
        url: "/data-access-grants",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[individual.id]}` },
        payload: {
          organizationId: orgA.id,
          resourceType: "resume",
          resourceId,
          purpose: "Consider for Staff Role"
        }
      });
      assert.equal(grantRes.statusCode, 201);
      const grantId = grantRes.json().grant.id as string;

      // Direct SQL RLS visibility for Agency A (verifies 012 private_resource_org_grant_select fix), Agency B still 0
      const rlsWithGrantA = await withUserTransaction(appPool, agencyA.id, async client => {
        const res = await client.query("SELECT id FROM individual_private_resources WHERE id = $1", [resourceId]);
        return res.rowCount ?? 0;
      });
      assert.equal(rlsWithGrantA, 1);

      const rlsWithGrantB = await withUserTransaction(appPool, agencyB.id, async client => {
        const res = await client.query("SELECT id FROM individual_private_resources WHERE id = $1", [resourceId]);
        return res.rowCount ?? 0;
      });
      assert.equal(rlsWithGrantB, 0);

      // Agency A succeeds with exact purpose; Agency B still denied; wrong purpose denied
      const grantedOk = await app.inject({
        method: "GET",
        url: `/private-resources/${resourceId}?organizationId=${orgA.id}&purpose=Consider%20for%20Staff%20Role`,
        headers: { cookie: `fc_session=${sessionTokens[agencyA.id]}` }
      });
      assert.equal(grantedOk.statusCode, 200);
      assert.equal(grantedOk.json().accessMode, "granted_organization");

      const wrongPurpose = await app.inject({
        method: "GET",
        url: `/private-resources/${resourceId}?organizationId=${orgA.id}&purpose=Marketing%20Spam`,
        headers: { cookie: `fc_session=${sessionTokens[agencyA.id]}` }
      });
      assert.equal(wrongPurpose.statusCode, 403);

      const agencyBDenied = await app.inject({
        method: "GET",
        url: `/private-resources/${resourceId}?organizationId=${orgB.id}&purpose=Consider%20for%20Staff%20Role`,
        headers: { cookie: `fc_session=${sessionTokens[agencyB.id]}` }
      });
      assert.equal(agencyBDenied.statusCode, 404);

      // Revoke grant -> immediate denial via API and direct SQL RLS
      const revokeGrant = await app.inject({
        method: "DELETE",
        url: `/data-access-grants/${grantId}`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[individual.id]}` }
      });
      assert.equal(revokeGrant.statusCode, 200);

      const rlsAfterRevokeA = await withUserTransaction(appPool, agencyA.id, async client => {
        const res = await client.query("SELECT id FROM individual_private_resources WHERE id = $1", [resourceId]);
        return res.rowCount ?? 0;
      });
      assert.equal(rlsAfterRevokeA, 0);

      const deniedAfterRevoke = await app.inject({
        method: "GET",
        url: `/private-resources/${resourceId}?organizationId=${orgA.id}&purpose=Consider%20for%20Staff%20Role`,
        headers: { cookie: `fc_session=${sessionTokens[agencyA.id]}` }
      });
      assert.equal(deniedAfterRevoke.statusCode, 404);

      // Concurrent withUserTransaction isolation on shared appPool
      const [txInd, txAgB] = await Promise.all([
        withUserTransaction(appPool, individual.id, async client => {
          const r = await client.query<{ uid: string; cnt: string }>(
            "SELECT current_setting('app.current_user_id', true) AS uid, (SELECT count(*)::text FROM individual_private_resources) AS cnt"
          );
          return r.rows[0];
        }),
        withUserTransaction(appPool, agencyB.id, async client => {
          const r = await client.query<{ uid: string; cnt: string }>(
            "SELECT current_setting('app.current_user_id', true) AS uid, (SELECT count(*)::text FROM individual_private_resources) AS cnt"
          );
          return r.rows[0];
        })
      ]);
      assert.equal(txInd.uid, individual.id);
      assert.equal(txInd.cnt, "1");
      assert.equal(txAgB.uid, agencyB.id);
      assert.equal(txAgB.cnt, "0");

      // Seed applicant-owned job_application_records & job_application_events under RLS before append-only tests
      const seededApp = await withUserTransaction(appPool, individual.id, async client => {
        const rec = await client.query<{ id: string }>(
          `INSERT INTO job_application_records (applicant_user_id, source_key, job_title, submission_mode, idempotency_key)
           VALUES ($1, 'stage3-test-source', 'Stage 3 Security Verification Role', 'manual', $2)
           RETURNING id`,
          [individual.id, `stage3-job-${Date.now()}`]
        );
        const appId = rec.rows[0].id;
        await client.query(
          `INSERT INTO job_application_events (application_id, applicant_user_id, event_type, to_status, source_key)
           VALUES ($1, $2, 'queued', 'queued', 'stage3-test-source')`,
          [appId, individual.id]
        );
        return appId;
      });
      assert.ok(seededApp);

      const jobVisibilityAgencyB = await withUserTransaction(appPool, agencyB.id, async client => {
        const recs = await client.query("SELECT id FROM job_application_records WHERE id = $1", [seededApp]);
        const evts = await client.query("SELECT id FROM job_application_events WHERE application_id = $1", [seededApp]);
        return { recs: recs.rowCount ?? 0, evts: evts.rowCount ?? 0 };
      });
      assert.deepEqual(jobVisibilityAgencyB, { recs: 0, evts: 0 });

      // Append-only audit protection under both appPool (privilege denial) and adminPool (trigger denial)
      await assert.rejects(
        () => appPool.query("UPDATE audit_events SET outcome = 'success'"),
        /permission denied|append-only/i
      );
      await assert.rejects(
        () => adminPool.query("DELETE FROM audit_events"),
        /append-only/i
      );
      await assert.rejects(
        () => withUserTransaction(appPool, individual.id, client => client.query("UPDATE job_application_events SET event_type = 'tampered'")),
        /permission denied|append-only/i
      );
      await assert.rejects(
        () => adminPool.query("DELETE FROM job_application_events"),
        /append-only/i
      );
    } finally {
      await app.close();
    }
  });

  await t.test("Migration 013 financial system: double-entry ledger, constraints, triggers, RLS, and billing operator access", async () => {
    const app = await buildApiApp(appPool);
    try {
      // 1. Verify subscription_plans and SYS_* financial_accounts seeds
      const plansRes = await app.inject({ method: "GET", url: "/finance/plans" });
      assert.equal(plansRes.statusCode, 200);
      assert.equal(plansRes.json().plans.length, 7);

      const sysAccs = await adminPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM financial_accounts WHERE owner_user_id IS NULL AND current_balance_paise = 0"
      );
      assert.equal(Number(sysAccs.rows[0]?.count ?? 0), 8);

      // Verify ENABLE + FORCE ROW LEVEL SECURITY on all 11 financial user/admin tables
      const missingRls = await adminPool.query<{ relname: string }>(
        `SELECT c.relname
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname IN (
              'financial_accounts', 'financial_ledger_transactions', 'financial_ledger_entries',
              'user_bank_accounts', 'user_upi_accounts', 'payment_orders',
              'user_subscriptions', 'referral_codes', 'referral_attributions',
              'withdrawal_requests', 'financial_fraud_alerts'
            )
            AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)`
      );
      assert.equal(missingRls.rowCount, 0);

      // 2. Seed two isolated financial test users + lookup existing active master_owner
      const finUsers = await adminPool.query<{ id: string; email: string }>(
        `INSERT INTO app_users (email, display_name)
         VALUES
           ('finance.user.a@example.com', 'Finance User A'),
           ('finance.user.b@example.com', 'Finance User B')
         RETURNING id, email`
      );
      const [finA, finB] = finUsers.rows;

      const ownerRow = await adminPool.query<{ user_id: string }>(
        "SELECT user_id FROM platform_roles WHERE role = 'master_owner' AND revoked_at IS NULL LIMIT 1"
      );
      const masterOwnerId = ownerRow.rows[0]?.user_id;
      assert.ok(masterOwnerId);

      const { createHash } = await import("node:crypto");
      const sessionTokens: Record<string, string> = {};
      for (const uid of [finA.id, finB.id, masterOwnerId]) {
        const raw = randomBytes(24).toString("hex");
        const hash = createHash("sha256").update(raw, "utf8").digest("hex");
        await adminPool.query(
          "INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
          [uid, hash]
        );
        sessionTokens[uid] = raw;
      }

      // 3. Provision User A wallet under RLS and verify double-entry ledger triggers & constraints
      const sysClearing = await adminPool.query<{ id: string }>(
        "SELECT id FROM financial_accounts WHERE account_code = 'SYS_GATEWAY_CLEARING' LIMIT 1"
      );
      const sysClearingId = sysClearing.rows[0].id;

      const walletId = await withUserTransaction(appPool, finA.id, async client => {
        const w = await client.query<{ id: string }>(
          "SELECT public.ensure_user_wallet_account($1, 'user_available_wallet') AS id",
          [finA.id]
        );
        const userWalletId = w.rows[0].id;

        const tx = await client.query<{ id: string }>(
          `INSERT INTO financial_ledger_transactions (tx_type, reference_type, reference_id, idempotency_key, description, created_by_user_id)
           VALUES ('wallet_deposit', 'integration_test', $1, $2, 'Initial test deposit', $1)
           RETURNING id`,
          [finA.id, `pg013-bal-${Date.now()}`]
        );
        const txId = tx.rows[0].id;

        // Balanced entries: Debit SYS_GATEWAY_CLEARING (+15000), Credit User A wallet (+15000)
        await client.query(
          `INSERT INTO financial_ledger_entries
             (transaction_id, account_id, user_id, entry_side, amount_paise, signed_delta_paise, opening_balance_paise, closing_balance_paise)
           VALUES
             ($1, $2, NULL, 'debit', 15000, 15000, 0, 15000),
             ($1, $3, $4, 'credit', 15000, 15000, 0, 15000)`,
          [txId, sysClearingId, userWalletId, finA.id]
        );
        return userWalletId;
      });

      const syncedWallet = await adminPool.query<{ current_balance_paise: string }>(
        "SELECT current_balance_paise::text FROM financial_accounts WHERE id = $1",
        [walletId]
      );
      assert.equal(syncedWallet.rows[0]?.current_balance_paise, "15000");

      // Unbalanced transaction must fail on commit via verify_double_entry_transaction_balance trigger
      await assert.rejects(
        () =>
          withUserTransaction(appPool, finA.id, async client => {
            const tx = await client.query<{ id: string }>(
              `INSERT INTO financial_ledger_transactions (tx_type, reference_type, reference_id, idempotency_key, description, created_by_user_id)
               VALUES ('wallet_deposit', 'integration_test', $1, $2, 'Unbalanced tx test', $1)
               RETURNING id`,
              [finA.id, `pg013-unbal-${Date.now()}`]
            );
            await client.query(
              `INSERT INTO financial_ledger_entries
                 (transaction_id, account_id, user_id, entry_side, amount_paise, signed_delta_paise, opening_balance_paise, closing_balance_paise)
               VALUES ($1, $2, NULL, 'debit', 5000, 5000, 15000, 20000)`,
              [tx.rows[0].id, sysClearingId]
            );
          }),
        /at least 2 entries|Unbalanced double-entry/i
      );

      // Wallet balance cannot go negative (debit 20000 when balance is 15000)
      await assert.rejects(
        () =>
          withUserTransaction(appPool, finA.id, async client => {
            const tx = await client.query<{ id: string }>(
              `INSERT INTO financial_ledger_transactions (tx_type, reference_type, reference_id, idempotency_key, description, created_by_user_id)
               VALUES ('withdrawal_hold', 'integration_test', $1, $2, 'Negative balance rejection test', $1)
               RETURNING id`,
              [finA.id, `pg013-neg-${Date.now()}`]
            );
            await client.query(
              `INSERT INTO financial_ledger_entries
                 (transaction_id, account_id, user_id, entry_side, amount_paise, signed_delta_paise, opening_balance_paise, closing_balance_paise)
               VALUES ($1, $2, $3, 'debit', 20000, -20000, 15000, -5000)`,
              [tx.rows[0].id, walletId, finA.id]
            );
          }),
        /cannot go negative/i
      );

      // Append-only ledger immutability under both appPool and adminPool
      await assert.rejects(
        () =>
          withUserTransaction(appPool, finA.id, client =>
            client.query("UPDATE financial_ledger_entries SET amount_paise = 1")
          ),
        /permission denied|append-only/i
      );
      await assert.rejects(
        () => adminPool.query("DELETE FROM financial_ledger_entries"),
        /append-only/i
      );
      await assert.rejects(
        () => adminPool.query("UPDATE financial_ledger_transactions SET description = 'Tampered'"),
        /append-only/i
      );

      // 4. Encrypted Indian bank account creation + Payment order + Cross-user RLS isolation + Owner oversight
      const bankRes = await app.inject({
        method: "POST",
        url: "/finance/bank-accounts",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[finA.id]}` },
        payload: {
          accountHolderName: "Finance User A",
          accountNumber: "123456789012",
          ifscCode: "HDFC0001234",
          isPrimary: true
        }
      });
      assert.equal(bankRes.statusCode, 201);

      const storedBank = await adminPool.query<{
        account_number_encrypted: string;
        account_number_last4: string;
        account_number_hash: string;
      }>(
        "SELECT account_number_encrypted, account_number_last4, account_number_hash FROM user_bank_accounts WHERE user_id = $1",
        [finA.id]
      );
      assert.equal(storedBank.rowCount, 1);
      assert.equal(storedBank.rows[0].account_number_last4, "9012");
      assert.equal(storedBank.rows[0].account_number_encrypted.includes("123456789012"), false);
      assert.match(storedBank.rows[0].account_number_hash, /^[a-f0-9]{64}$/);

      const orderRes = await app.inject({
        method: "POST",
        url: "/finance/payments/orders",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[finA.id]}` },
        payload: {
          orderKind: "subscription",
          planCode: "sub_1m",
          provider: "razorpay_sandbox",
          paymentMethod: "upi_id",
          payerUpiId: "usera@okaxis"
        }
      });
      assert.equal(orderRes.statusCode, 201);

      // Finance User B cannot view User A's financial ledger, bank accounts, or payment orders under RLS
      const crossTenantCounts = await withUserTransaction(appPool, finB.id, async client => {
        const [banks, orders, entries] = await Promise.all([
          client.query("SELECT id FROM user_bank_accounts"),
          client.query("SELECT id FROM payment_orders"),
          client.query("SELECT id FROM financial_ledger_entries")
        ]);
        return {
          banks: banks.rowCount ?? 0,
          orders: orders.rowCount ?? 0,
          entries: entries.rowCount ?? 0
        };
      });
      assert.deepEqual(crossTenantCounts, { banks: 0, orders: 0, entries: 0 });

      // Ordinary user denied /owner/finance/overview; Master Owner granted billing operator oversight
      const userOwnerDenied = await app.inject({
        method: "GET",
        url: "/owner/finance/overview",
        headers: { cookie: `fc_session=${sessionTokens[finA.id]}` }
      });
      assert.equal(userOwnerDenied.statusCode, 403);

      const ownerOverviewRes = await app.inject({
        method: "GET",
        url: "/owner/finance/overview",
        headers: { cookie: `fc_session=${sessionTokens[masterOwnerId]}` }
      });
      assert.equal(ownerOverviewRes.statusCode, 200);
    } finally {
      await app.close();
    }
  });

  await t.test("Migration 014 AI Chatbot: persistence, multi-turn history, RLS isolation, archive guard, and failure retry", async () => {
    let failNextAiCall = false;
    const capturedPrompts: Array<{ prompt: string; historyLen: number; attachedTitle?: string | null }> = [];
    const app = await buildApiApp(appPool, undefined, {
      generateReply: async opts => {
        capturedPrompts.push({
          prompt: opts.userPrompt,
          historyLen: opts.history.length,
          attachedTitle: opts.attachedResource?.title ?? null
        });
        if (failNextAiCall) {
          throw new GeminiEmptyResponseError();
        }
        return {
          text: `PG AI reply #${capturedPrompts.length}: ${opts.userPrompt}`,
          model: "gemini-4-hydrogen"
        };
      }
    });

    try {
      // 1. Verify FORCE ROW LEVEL SECURITY and schema_migrations entry for 014
      const migRow = await adminPool.query(
        "SELECT 1 FROM schema_migrations WHERE version = '014_ai_chatbot' LIMIT 1"
      );
      assert.equal(migRow.rowCount, 1);

      const missingAiRls = await adminPool.query<{ relname: string }>(
        `SELECT c.relname
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname IN ('ai_conversations', 'ai_messages')
            AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)`
      );
      assert.equal(missingAiRls.rowCount, 0);

      // 2. Seed two isolated users with sessions and personal vault resumes
      const usersRes = await adminPool.query<{ id: string }>(
        `INSERT INTO app_users (email, display_name)
         VALUES
           ('ai.user.a@example.com', 'AI User A'),
           ('ai.user.b@example.com', 'AI User B')
         RETURNING id`
      );
      const [userA, userB] = usersRes.rows;

      const { createHash } = await import("node:crypto");
      const sessions: Record<string, string> = {};
      for (const uid of [userA.id, userB.id]) {
        const raw = randomBytes(24).toString("hex");
        const hash = createHash("sha256").update(raw, "utf8").digest("hex");
        await adminPool.query(
          "INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
          [uid, hash]
        );
        sessions[uid] = raw;
      }

      const resARes = await app.inject({
        method: "POST",
        url: "/private-resources",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` },
        payload: {
          resourceType: "resume",
          title: "AI User A Resume",
          contentSummary: "PostgreSQL RLS architect and React developer."
        }
      });
      assert.equal(resARes.statusCode, 201);
      const resAId = resARes.json().resource.id as string;

      const resBRes = await app.inject({
        method: "POST",
        url: "/private-resources",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userB.id]}` },
        payload: {
          resourceType: "resume",
          title: "AI User B Secret Resume",
          contentSummary: "Top secret User B resume."
        }
      });
      assert.equal(resBRes.statusCode, 201);
      const resBId = resBRes.json().resource.id as string;

      // User A cannot attach User B's vault resource
      const crossAttach = await app.inject({
        method: "POST",
        url: "/ai/chat",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` },
        payload: { prompt: "Summarize B resume", contextResourceId: resBId }
      });
      assert.equal(crossAttach.statusCode, 404);

      // 3. Turn 1 creates conversation + persists user & assistant messages under RLS
      const turn1 = await app.inject({
        method: "POST",
        url: "/ai/chat",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` },
        payload: {
          prompt: "Review my PostgreSQL highlights",
          goalType: "resume_review",
          contextResourceId: resAId,
          contextView: "ai-assistant"
        }
      });
      assert.equal(turn1.statusCode, 200);
      const convId = turn1.json().conversation.id as string;
      assert.equal(turn1.json().conversation.message_count, 2);
      assert.equal(capturedPrompts[0]?.attachedTitle, "AI User A Resume");

      // Turn 2 adds multi-turn context in sequence order
      const turn2 = await app.inject({
        method: "POST",
        url: `/ai/conversations/${convId}/messages`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` },
        payload: { prompt: "Turn those into interview talking points." }
      });
      assert.equal(turn2.statusCode, 200);
      assert.equal(capturedPrompts[1]?.historyLen, 2);
      assert.equal(turn2.json().assistantMessage.sequence_num, 4);

      // 4. Unscoped pool query & User B queries must see 0 rows
      const unscopedConvs = await appPool.query("SELECT id FROM ai_conversations WHERE id = $1", [convId]);
      const unscopedMsgs = await appPool.query("SELECT id FROM ai_messages WHERE conversation_id = $1", [convId]);
      assert.equal(unscopedConvs.rowCount, 0);
      assert.equal(unscopedMsgs.rowCount, 0);

      const userBDirectCounts = await withUserTransaction(appPool, userB.id, async client => {
        const convs = await client.query("SELECT id FROM ai_conversations WHERE id = $1", [convId]);
        const msgs = await client.query("SELECT id FROM ai_messages WHERE conversation_id = $1", [convId]);
        return { convs: convs.rowCount ?? 0, msgs: msgs.rowCount ?? 0 };
      });
      assert.deepEqual(userBDirectCounts, { convs: 0, msgs: 0 });

      await assert.rejects(
        () =>
          withUserTransaction(appPool, userB.id, client =>
            client.query(
              `INSERT INTO ai_messages (conversation_id, owner_user_id, sequence_num, role, content)
               VALUES ($1, $2, 99, 'user', 'RLS hijack test')`,
              [convId, userB.id]
            )
          ),
        /row-level security policy|foreign key constraint/i
      );

      // User B API requests against User A's conversation return 404
      const userBGet = await app.inject({
        method: "GET",
        url: `/ai/conversations/${convId}`,
        headers: { cookie: `fc_session=${sessions[userB.id]}` }
      });
      assert.equal(userBGet.statusCode, 404);

      // 5. Failed Gemini generation persists prompt + failed assistant row, then retry succeeds
      failNextAiCall = true;
      const failedTurn = await app.inject({
        method: "POST",
        url: `/ai/conversations/${convId}/messages`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` },
        payload: { prompt: "Ask me one SQL tuning question." }
      });
      assert.equal(failedTurn.statusCode, 502);
      assert.equal(failedTurn.json().assistantMessage.status, "failed");

      failNextAiCall = false;
      const retried = await app.inject({
        method: "POST",
        url: `/ai/conversations/${convId}/retry`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` }
      });
      assert.equal(retried.statusCode, 200);
      assert.equal(retried.json().assistantMessage.status, "completed");

      const loadedHistory = await app.inject({
        method: "GET",
        url: `/ai/conversations/${convId}`,
        headers: { cookie: `fc_session=${sessions[userA.id]}` }
      });
      assert.equal(loadedHistory.statusCode, 200);
      assert.equal(loadedHistory.json().messages.length, 6);

      // 6. Archive enforcement & cascade delete
      const archiveRes = await app.inject({
        method: "PATCH",
        url: `/ai/conversations/${convId}`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` },
        payload: { archived: true }
      });
      assert.equal(archiveRes.statusCode, 200);

      const sendToArchived = await app.inject({
        method: "POST",
        url: `/ai/conversations/${convId}/messages`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` },
        payload: { prompt: "Should fail because archived" }
      });
      assert.equal(sendToArchived.statusCode, 409);

      const deleteRes = await app.inject({
        method: "DELETE",
        url: `/ai/conversations/${convId}`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` }
      });
      assert.equal(deleteRes.statusCode, 200);
      const remainingMsgs = await adminPool.query(
        "SELECT 1 FROM ai_messages WHERE conversation_id = $1",
        [convId]
      );
      assert.equal(remainingMsgs.rowCount, 0);
    } finally {
      await app.close();
    }
  });
});/row-level security policy|foreign key constraint/isert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import { Pool } from "pg";
import { registerAiRoutes, type AiRoutesOptions } from "../src/ai-routes.js";
import { registerAuthRoutes } from "../src/auth.js";
import { buildPoolConfig, resolveDatabaseUrlWithSource } from "../src/db-config.js";
import { registerFinanceRoutes } from "../src/finance.js";
import { GeminiEmptyResponseError } from "../src/gemini.js";
import { registerHttpSecurity } from "../src/http-security.js";
import { registerJobApplicationRoutes } from "../src/job-applications.js";
import { registerTenantRoutes } from "../src/tenancy.js";
import { withUserTransaction } from "../src/tenant-context.js";
import type { ContactDeliveryProvider } from "../src/contact-delivery.js";
import { assertDisposableTestDatabase } from "./pg-safety.js";

const DB_URL =
  process.env.PG_INTEGRATION_URL?.trim() || resolveDatabaseUrlWithSource(process.env).databaseUrl;
const REQUIRED = process.env.PG_INTEGRATION_REQUIRED === "1";

if (!DB_URL && REQUIRED) {
  throw new Error(
    "PG_INTEGRATION_REQUIRED=1 is set, but PG_INTEGRATION_URL, DATABASE_URL, or DATABASEURL is missing."
  );
}

const MIGRATIONS = [
  "001_initial_foundation.sql",
  "002_security_foundation.sql",
  "003_owner_security_pin.sql",
  "004_owner_action_grants.sql",
  "005_workspace_invitations.sql",
  "006_job_application_foundation.sql",
  "007_job_matching_catalog.sql",
  "008_owner_password_recovery.sql",
  "009_database_security_and_rls.sql",
  "010_private_resources_and_cleanup.sql",
  "011_owner_identity_management.sql",
  "012_rls_policy_fixes.sql",
  "013_financial_system.sql",
  "014_ai_chatbot.sql"
] as const;

function parseCookies(setCookieHeader: string | string[] | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  for (const raw of list) {
    const first = raw.split(";")[0];
    const eq = first.indexOf("=");
    if (eq > 0) {
      cookies[first.slice(0, eq).trim()] = decodeURIComponent(first.slice(eq + 1).trim());
    }
  }
  return cookies;
}

function cookieHeader(jar: Record<string, string>): string {
  return Object.entries(jar)
    .filter(([, value]) => value.length > 0)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join("; ");
}

function mergeCookies(jar: Record<string, string>, setCookieHeader: string | string[] | undefined): void {
  const updated = parseCookies(setCookieHeader);
  for (const [name, value] of Object.entries(updated)) {
    if (!value) delete jar[name];
    else jar[name] = value;
  }
}

async function createRuntimeUserUrl(adminPool: Pool, adminUrl: string): Promise<string> {
  const runtimePassword = randomBytes(18).toString("hex");
  await adminPool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'futurechange_runtime_test') THEN
        CREATE ROLE futurechange_runtime_test LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT;
      ELSE
        ALTER ROLE futurechange_runtime_test LOGIN NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT;
      END IF;

      IF NOT EXISTS (
        SELECT 1
          FROM pg_roles
         WHERE rolname = 'futurechange_runtime_test'
           AND rolcanlogin = true
           AND rolsuper = false
           AND rolbypassrls = false
           AND rolcreatedb = false
           AND rolcreaterole = false
      ) THEN
        RAISE EXCEPTION 'Runtime test role futurechange_runtime_test failed restricted attribute verification.';
      END IF;
    END;
    $$;
  `);
  await adminPool.query(`ALTER ROLE futurechange_runtime_test WITH PASSWORD '${runtimePassword}'`);
  await adminPool.query("GRANT futurechange_app TO futurechange_runtime_test");

  const parsed = new URL(adminUrl);
  parsed.username = "futurechange_runtime_test";
  parsed.password = runtimePassword;
  return parsed.toString();
}

async function ensureSchema(adminPool: Pool): Promise<void> {
  const migrationsTbl = await adminPool.query<{ tbl: string | null }>(
    "SELECT to_regclass('public.schema_migrations')::text AS tbl"
  );
  if (migrationsTbl.rows[0]?.tbl) {
    const latest = await adminPool.query(
      "SELECT 1 FROM schema_migrations WHERE version = '014_ai_chatbot' LIMIT 1"
    );
    if (latest.rowCount) return;
  }

  const dbDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../database");
  if (!migrationsTbl.rows[0]?.tbl) {
    for (const filename of MIGRATIONS) {
      const sql = await readFile(path.join(dbDir, filename), "utf8");
      await adminPool.query(sql);
    }
    return;
  }

  const applied = new Set(
    (await adminPool.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map(r => r.version)
  );
  for (const filename of MIGRATIONS) {
    const version = filename.replace(/\.sql$/, "");
    if (applied.has(version)) continue;
    const sql = await readFile(path.join(dbDir, filename), "utf8");
    await adminPool.query(sql);
  }
}

function createSpyDelivery() {
  const emailVerifications: Array<{ to: string; code: string; purpose: string }> = [];
  const phoneOtps: Array<{ to: string; code: string; purpose: string }> = [];
  const provider: ContactDeliveryProvider = {
    isEmailConfigured: () => true,
    isSmsConfigured: () => true,
    async sendEmailVerification(payload) { emailVerifications.push(payload); },
    async sendEmailSecurityNotice() {},
    async sendPhoneOtp(payload) { phoneOtps.push(payload); },
    async sendPhoneSecurityNotice() {}
  };
  return { provider, emailVerifications, phoneOtps };
}

async function buildApiApp(
  pool: Pool,
  contactDelivery?: ContactDeliveryProvider,
  aiOptions?: AiRoutesOptions
) {
  const app = Fastify({ logger: false, trustProxy: true });
  registerHttpSecurity(app);
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, pool, contactDelivery ? { contactDelivery } : {});
  await registerTenantRoutes(app, pool);
  await registerJobApplicationRoutes(app, pool);
  await registerFinanceRoutes(app, pool);
  await registerAiRoutes(app, pool, aiOptions);
  return app;
}

test("PostgreSQL real integration tests: concurrency, recovery replay, RLS tenant isolation, migration 013 financial ledger, and append-only audit", { skip: !DB_URL }, async t => {
  assertDisposableTestDatabase(DB_URL!, process.env);

  const adminPool = new Pool(buildPoolConfig(DB_URL!, process.env));
  await ensureSchema(adminPool);
  const runtimeUrl = await createRuntimeUserUrl(adminPool, DB_URL!);
  const appPool = new Pool(buildPoolConfig(runtimeUrl, process.env));

  // Protect against accidental execution on non-disposable databases before truncating.
  assertDisposableTestDatabase(DB_URL!, process.env);
  await adminPool.query("TRUNCATE app_users, organizations, audit_events, owner_identity_challenges, job_source_registry RESTART IDENTITY CASCADE");

  // Re-ensure system financial chart-of-accounts rows if CASCADE reset financial_accounts.
  await adminPool.query(`
    INSERT INTO financial_accounts (account_code, owner_user_id, account_category, sub_type) VALUES
      ('SYS_GATEWAY_CLEARING', NULL, 'asset', 'gateway_clearing'),
      ('SYS_SUBSCRIPTION_REVENUE', NULL, 'revenue', 'platform_subscription_revenue'),
      ('SYS_SERVICE_REVENUE', NULL, 'revenue', 'platform_service_revenue'),
      ('SYS_REFERRAL_EXPENSE', NULL, 'expense', 'referral_reward_expense'),
      ('SYS_EARNING_EXPENSE', NULL, 'expense', 'earning_payout_expense'),
      ('SYS_WITHDRAWAL_CLEARING', NULL, 'clearing', 'withdrawal_clearing'),
      ('SYS_REFUND_CONTRA', NULL, 'revenue', 'refund_contra_revenue'),
      ('SYS_PLATFORM_ADJUSTMENT', NULL, 'clearing', 'platform_adjustment')
    ON CONFLICT (account_code) DO NOTHING
  `);

  t.after(async () => {
    await appPool.end();
    await adminPool.end();
  });

  await t.test("restricted runtime role does not own tables or possess BYPASSRLS", async () => {
    const roleCheck = await appPool.query<{
      current_user: string;
      rolcanlogin: boolean;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      owned_tables: string;
    }>(
      `SELECT
         current_user,
         rolcanlogin,
         rolsuper,
         rolbypassrls,
         rolcreatedb,
         rolcreaterole,
         (
           SELECT count(*)::text
             FROM pg_tables t
            WHERE t.schemaname = 'public'
              AND t.tableowner IN ('futurechange_app', 'futurechange_runtime_test')
         ) AS owned_tables
       FROM pg_roles
       WHERE rolname = current_user`
    );
    assert.equal(roleCheck.rows[0]?.current_user, "futurechange_runtime_test");
    assert.equal(roleCheck.rows[0]?.rolcanlogin, true);
    assert.equal(roleCheck.rows[0]?.rolsuper, false);
    assert.equal(roleCheck.rows[0]?.rolbypassrls, false);
    assert.equal(roleCheck.rows[0]?.rolcreatedb, false);
    assert.equal(roleCheck.rows[0]?.rolcreaterole, false);
    assert.equal(Number(roleCheck.rows[0]?.owned_tables ?? -1), 0);
  });

  const ownerJar: Record<string, string> = {};
  const ownerPassword = "OwnerTestPassword!2026";
  const ownerPin = "246810";

  await t.test("Master Owner enrollment OTP, identity/lost-contact recovery, concurrent PIN lockout, and recovery replay", async () => {
    const prevSetupToken = process.env.OWNER_SETUP_TOKEN;
    process.env.OWNER_SETUP_TOKEN = "integration-setup-token-minimum-32-chars";
    const spy = createSpyDelivery();
    const app = await buildApiApp(appPool, spy.provider);

    try {
      const statusBefore = await app.inject({
        method: "GET",
        url: "/auth/owner/enrollment/status"
      });
      assert.equal(statusBefore.statusCode, 200);
      assert.equal(statusBefore.json().ownerEnrolled, false);
      assert.equal(statusBefore.json().enrollmentAvailable, true);

      const reqCode = await app.inject({
        method: "POST",
        url: "/auth/owner/enrollment/request-code",
        headers: { "x-requested-with": "FutureChangeWeb" },
        payload: { email: "Owner.Integration@Example.com", setupToken: process.env.OWNER_SETUP_TOKEN }
      });
      assert.equal(reqCode.statusCode, 200);
      const enrollmentCode = spy.emailVerifications.at(-1)?.code;
      assert.ok(enrollmentCode);

      const setup = await app.inject({
        method: "POST",
        url: "/auth/owner/setup",
        headers: { "x-requested-with": "FutureChangeWeb" },
        payload: {
          email: "Owner.Integration@Example.com",
          password: ownerPassword,
          displayName: "Master Owner",
          setupToken: process.env.OWNER_SETUP_TOKEN,
          initialPin: ownerPin,
          confirmInitialPin: ownerPin,
          emailVerificationCode: enrollmentCode
        }
      });
      assert.equal(setup.statusCode, 201);
      assert.equal(setup.json().emailVerified, true);
      assert.equal(setup.json().pinConfigured, true);
      assert.equal(setup.json().recoveryCodes.length, 10);
      mergeCookies(ownerJar, setup.headers["set-cookie"]);

      const statusAfter = await app.inject({
        method: "GET",
        url: "/auth/owner/enrollment/status"
      });
      assert.equal(statusAfter.statusCode, 200);
      assert.equal(statusAfter.json().ownerEnrolled, true);
      assert.equal(statusAfter.json().enrollmentAvailable, false);

      // Duplicate Master Owner enrollment must be rejected
      const duplicateSetup = await app.inject({
        method: "POST",
        url: "/auth/owner/setup",
        headers: { "x-requested-with": "FutureChangeWeb" },
        payload: {
          email: "second.owner@example.com",
          password: ownerPassword,
          displayName: "Second Owner",
          setupToken: process.env.OWNER_SETUP_TOKEN,
          emailVerificationCode: enrollmentCode
        }
      });
      assert.equal(duplicateSetup.statusCode, 409);

      // Ordinary login must refuse Master Owner accounts
      const ordinaryLoginRes = await app.inject({
        method: "POST",
        url: "/auth/login",
        headers: { "x-requested-with": "FutureChangeWeb" },
        payload: { email: "owner.integration@example.com", password: ownerPassword }
      });
      assert.equal(ordinaryLoginRes.statusCode, 401);

      // Private Master Owner login challenge + step-up OTP verification (case-insensitive)
      const challengeRes = await app.inject({
        method: "POST",
        url: "/auth/owner/login/challenge",
        headers: { "x-requested-with": "FutureChangeWeb" },
        payload: { email: "OWNER.INTEGRATION@EXAMPLE.COM", password: ownerPassword }
      });
      assert.equal(challengeRes.statusCode, 200);
      const stepUpCode = spy.emailVerifications.at(-1)?.code;
      const loginRes = await app.inject({
        method: "POST",
        url: "/auth/owner/login",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: cookieHeader(ownerJar) },
        payload: {
          email: "owner.integration@example.com",
          password: ownerPassword,
          challengeId: challengeRes.json().challengeId,
          stepUpCode
        }
      });
      assert.equal(loginRes.statusCode, 200);
      mergeCookies(ownerJar, loginRes.headers["set-cookie"]);

      // Concurrent PIN lockout: 6 parallel wrong attempts should lock at 5
      const wrongAttempts = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          app.inject({
            method: "POST",
            url: "/auth/owner/security-pin/verify",
            headers: {
              "x-requested-with": "FutureChangeWeb",
              "x-forwarded-for": `198.51.100.${10 + i}`,
              cookie: cookieHeader(ownerJar)
            },
            payload: { pin: "999999", scope: "owner.security.manage" }
          })
        )
      );
      assert.equal(wrongAttempts.some(r => r.statusCode === 429 || r.statusCode === 401), true);

      const postLockVerify = await app.inject({
        method: "POST",
        url: "/auth/owner/security-pin/verify",
        headers: {
          "x-requested-with": "FutureChangeWeb",
          "x-forwarded-for": "198.51.100.99",
          cookie: cookieHeader(ownerJar)
        },
        payload: { pin: ownerPin, scope: "owner.security.manage" }
      });
      assert.equal(postLockVerify.statusCode, 429);

      const activeGrants = await adminPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM owner_action_grants WHERE consumed_at IS NULL AND expires_at > now()"
      );
      assert.equal(Number(activeGrants.rows[0]?.count ?? 0), 0);

      // Clear PIN lockout via admin DB only to proceed to identity and recovery tests cleanly
      await adminPool.query("UPDATE owner_security_credentials SET failed_attempts = 0, locked_until = NULL");

      const pinOk = await app.inject({
        method: "POST",
        url: "/auth/owner/security-pin/verify",
        headers: {
          "x-requested-with": "FutureChangeWeb",
          "x-forwarded-for": "198.51.100.100",
          cookie: cookieHeader(ownerJar)
        },
        payload: { pin: ownerPin, scope: "owner.security.manage" }
      });
      assert.equal(pinOk.statusCode, 200);
      mergeCookies(ownerJar, pinOk.headers["set-cookie"]);

      const regen = await app.inject({
        method: "POST",
        url: "/auth/owner/recovery-codes/regenerate",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: cookieHeader(ownerJar) },
        payload: { currentPassword: ownerPassword }
      });
      assert.equal(regen.statusCode, 200);
      const codes = regen.json().recoveryCodes as string[];
      assert.equal(codes.length, 10);

      // Lost-contact email recovery via real PostgreSQL (exercises JSONB audit logging + challenge table 011)
      const pinForLost = await app.inject({
        method: "POST",
        url: "/auth/owner/security-pin/verify",
        headers: {
          "x-requested-with": "FutureChangeWeb",
          "x-forwarded-for": "198.51.100.101",
          cookie: cookieHeader(ownerJar)
        },
        payload: { pin: ownerPin, scope: "owner.security.manage" }
      });
      assert.equal(pinForLost.statusCode, 200);
      mergeCookies(ownerJar, pinForLost.headers["set-cookie"]);

      const lostReq = await app.inject({
        method: "POST",
        url: "/auth/owner/identity/lost-contact/request",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: cookieHeader(ownerJar) },
        payload: {
          currentPassword: ownerPassword,
          recoveryCode: codes[1],
          targetChannel: "email",
          newContact: "owner.recovered.pg@example.com"
        }
      });
      assert.equal(lostReq.statusCode, 200);
      const lostOtp = spy.emailVerifications.at(-1)?.code;
      const lostConfirm = await app.inject({
        method: "POST",
        url: "/auth/owner/identity/lost-contact/confirm",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: cookieHeader(ownerJar) },
        payload: { challengeId: lostReq.json().challengeId, code: lostOtp }
      });
      assert.equal(lostConfirm.statusCode, 200);
      assert.equal(lostConfirm.json().targetValue, "owner.recovered.pg@example.com");

      const oldSessionCookie = cookieHeader({ fc_session: ownerJar.fc_session });
      const recoveredPassword = "RecoveredOwnerPassword!2026";

      // Simultaneous recovery-code replay: only 1 of 4 parallel attempts can succeed
      const recoverAttempts = await Promise.all(
        Array.from({ length: 4 }, (_, i) =>
          app.inject({
            method: "POST",
            url: "/auth/owner/password/recover",
            headers: {
              "x-requested-with": "FutureChangeWeb",
              "x-forwarded-for": `203.0.113.${20 + i}`
            },
            payload: {
              email: "OWNER.RECOVERED.PG@EXAMPLE.COM",
              recoveryCode: codes[0],
              newPassword: recoveredPassword,
              confirmPassword: recoveredPassword
            }
          })
        )
      );
      const succeeded = recoverAttempts.filter(r => r.statusCode === 200);
      const rejected = recoverAttempts.filter(r => r.statusCode === 400);
      assert.equal(succeeded.length, 1);
      assert.equal(rejected.length, 3);

      // Old session is revoked and fails /auth/me
      const oldSessionCheck = await app.inject({
        method: "GET",
        url: "/auth/me",
        headers: { cookie: oldSessionCookie }
      });
      assert.equal(oldSessionCheck.statusCode, 401);

      // All recovery codes invalidated
      const unusedCodes = await adminPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM owner_password_recovery_codes WHERE used_at IS NULL"
      );
      assert.equal(Number(unusedCodes.rows[0]?.count ?? 0), 0);
    } finally {
      if (prevSetupToken === undefined) delete process.env.OWNER_SETUP_TOKEN;
      else process.env.OWNER_SETUP_TOKEN = prevSetupToken;
      await app.close();
    }
  });

  await t.test("withUserTransaction, positive/negative RLS tenant isolation, invitation security, private-resource grants, and append-only audit", async () => {
    const app = await buildApiApp(appPool);
    try {
      // Ordinary registration against real PG (verifies fixed auth.registered JSONB insert)
      const regRes = await app.inject({
        method: "POST",
        url: "/auth/register",
        headers: { "x-requested-with": "FutureChangeWeb", "x-forwarded-for": "198.51.100.201" },
        payload: {
          email: "registered.pg@example.com",
          password: "RegisteredPgPassword!2026",
          confirmPassword: "RegisteredPgPassword!2026",
          displayName: "Registered User",
          accountType: "individual"
        }
      });
      assert.equal(regRes.statusCode, 201);
      const regJar: Record<string, string> = {};
      mergeCookies(regJar, regRes.headers["set-cookie"]);
      const regWorkspaces = await app.inject({
        method: "GET",
        url: "/workspaces",
        headers: { cookie: cookieHeader(regJar) }
      });
      assert.equal(regWorkspaces.statusCode, 200);
      assert.equal(regWorkspaces.json().workspaces.length, 1);
      assert.equal(regWorkspaces.json().workspaces[0].workspace_type, "personal");

      // Seed three separate users directly (simulating registered individual, agency A user, agency B user)
      const userRes = await adminPool.query<{ id: string; email: string }>(
        `INSERT INTO app_users (email, display_name)
         VALUES
           ('individual.pg@example.com', 'Individual User'),
           ('agency.a@example.com', 'Agency A Lead'),
           ('agency.b@example.com', 'Agency B Lead')
         RETURNING id, email`
      );
      const [individual, agencyA, agencyB] = userRes.rows;

      const sessionTokens: Record<string, string> = {};
      for (const u of [individual, agencyA, agencyB]) {
        const raw = randomBytes(24).toString("hex");
        const { createHash } = await import("node:crypto");
        const hash = createHash("sha256").update(raw, "utf8").digest("hex");
        await adminPool.query(
          "INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
          [u.id, hash]
        );
        sessionTokens[u.id] = raw;
      }

      // Agency A creates Org A, Agency B creates Org B (verifies 012 workspaces RETURNING RLS fix)
      const orgARes = await app.inject({
        method: "POST",
        url: "/organizations",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[agencyA.id]}` },
        payload: { name: "Agency Alpha", organizationType: "agency" }
      });
      assert.equal(orgARes.statusCode, 201);
      const orgA = orgARes.json().organization;

      const orgBRes = await app.inject({
        method: "POST",
        url: "/organizations",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[agencyB.id]}` },
        payload: { name: "Agency Beta", organizationType: "agency" }
      });
      assert.equal(orgBRes.statusCode, 201);
      const orgB = orgBRes.json().organization;

      // Cross-tenant RLS verification directly via appPool
      const agencyBSeesOrgA = await withUserTransaction(appPool, agencyB.id, async client => {
        const res = await client.query("SELECT id FROM organizations WHERE id = $1", [orgA.id]);
        return res.rowCount ?? 0;
      });
      assert.equal(agencyBSeesOrgA, 0, "RLS must prevent Agency B from reading Agency A organizations");

      const agencyBUpdatesWorkspaceA = await withUserTransaction(appPool, agencyB.id, async client => {
        const res = await client.query("UPDATE workspaces SET name = 'Tampered' WHERE id = $1", [orgA.workspaceId]);
        return res.rowCount ?? 0;
      });
      assert.equal(agencyBUpdatesWorkspaceA, 0, "RLS must prevent cross-tenant workspace updates");

      // Invitation security: Agency A invites Individual; Individual CANNOT abuse invite to insert into Org B workspace
      const inviteRes = await app.inject({
        method: "POST",
        url: `/workspaces/${orgA.workspaceId}/invitations`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[agencyA.id]}` },
        payload: { email: individual.email, role: "member" }
      });
      assert.equal(inviteRes.statusCode, 201);
      const inviteToken = inviteRes.json().invitation.token as string;

      await assert.rejects(
        () => withUserTransaction(appPool, individual.id, client =>
          client.query(
            "INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')",
            [orgB.workspaceId, individual.id]
          )
        ),
        /row-level security policy|foreign key constraint/i
      );

      const acceptRes = await app.inject({
        method: "POST",
        url: "/workspace-invitations/accept",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[individual.id]}` },
        payload: { token: inviteToken }
      });
      assert.equal(acceptRes.statusCode, 200);

      // Revoke Individual's membership so Individual is no longer an active org member
      const revokeMemberRes = await app.inject({
        method: "DELETE",
        url: `/workspaces/${orgA.workspaceId}/members/${individual.id}`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[agencyA.id]}` }
      });
      assert.equal(revokeMemberRes.statusCode, 200);

      // Unscoped pool query without app.current_user_id must return zero tenant rows
      const unscopedOrgs = await appPool.query("SELECT id FROM organizations");
      assert.equal(unscopedOrgs.rowCount, 0);

      // Transaction rollback & pool reuse cleanup check
      await assert.rejects(async () => {
        await withUserTransaction(appPool, individual.id, async client => {
          const current = await client.query<{ val: string }>("SELECT current_setting('app.current_user_id', true) AS val");
          assert.equal(current.rows[0]?.val, individual.id);
          await client.query(
            "INSERT INTO individual_private_resources (owner_user_id, resource_type, title) VALUES ($1, 'resume', 'Rolled Back')",
            [individual.id]
          );
          throw new Error("Force rollback");
        });
      }, /Force rollback/);

      const leakedSetting = await appPool.query<{ val: string | null }>(
        "SELECT NULLIF(current_setting('app.current_user_id', true), '') AS val"
      );
      assert.equal(leakedSetting.rows[0]?.val, null, "rollback must clear transaction-local app.current_user_id");

      // Individual creates a private resource and tests grant-gated organization access
      const resourceRes = await app.inject({
        method: "POST",
        url: "/private-resources",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[individual.id]}` },
        payload: { resourceType: "resume", title: "Principal Engineer CV", contentSummary: "Confidential CV" }
      });
      assert.equal(resourceRes.statusCode, 201);
      const resourceId = resourceRes.json().resource.id as string;

      // Without a grant, Agency A is denied both via API and via RLS SQL
      const deniedBeforeGrant = await app.inject({
        method: "GET",
        url: `/private-resources/${resourceId}?organizationId=${orgA.id}&purpose=Consider%20for%20Staff%20Role`,
        headers: { cookie: `fc_session=${sessionTokens[agencyA.id]}` }
      });
      assert.equal(deniedBeforeGrant.statusCode, 404);

      const rlsBeforeGrant = await withUserTransaction(appPool, agencyA.id, async client => {
        const res = await client.query("SELECT id FROM individual_private_resources WHERE id = $1", [resourceId]);
        return res.rowCount ?? 0;
      });
      assert.equal(rlsBeforeGrant, 0);

      // Grant Agency A access with explicit purpose
      const grantRes = await app.inject({
        method: "POST",
        url: "/data-access-grants",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[individual.id]}` },
        payload: {
          organizationId: orgA.id,
          resourceType: "resume",
          resourceId,
          purpose: "Consider for Staff Role"
        }
      });
      assert.equal(grantRes.statusCode, 201);
      const grantId = grantRes.json().grant.id as string;

      // Direct SQL RLS visibility for Agency A (verifies 012 private_resource_org_grant_select fix), Agency B still 0
      const rlsWithGrantA = await withUserTransaction(appPool, agencyA.id, async client => {
        const res = await client.query("SELECT id FROM individual_private_resources WHERE id = $1", [resourceId]);
        return res.rowCount ?? 0;
      });
      assert.equal(rlsWithGrantA, 1);

      const rlsWithGrantB = await withUserTransaction(appPool, agencyB.id, async client => {
        const res = await client.query("SELECT id FROM individual_private_resources WHERE id = $1", [resourceId]);
        return res.rowCount ?? 0;
      });
      assert.equal(rlsWithGrantB, 0);

      // Agency A succeeds with exact purpose; Agency B still denied; wrong purpose denied
      const grantedOk = await app.inject({
        method: "GET",
        url: `/private-resources/${resourceId}?organizationId=${orgA.id}&purpose=Consider%20for%20Staff%20Role`,
        headers: { cookie: `fc_session=${sessionTokens[agencyA.id]}` }
      });
      assert.equal(grantedOk.statusCode, 200);
      assert.equal(grantedOk.json().accessMode, "granted_organization");

      const wrongPurpose = await app.inject({
        method: "GET",
        url: `/private-resources/${resourceId}?organizationId=${orgA.id}&purpose=Marketing%20Spam`,
        headers: { cookie: `fc_session=${sessionTokens[agencyA.id]}` }
      });
      assert.equal(wrongPurpose.statusCode, 403);

      const agencyBDenied = await app.inject({
        method: "GET",
        url: `/private-resources/${resourceId}?organizationId=${orgB.id}&purpose=Consider%20for%20Staff%20Role`,
        headers: { cookie: `fc_session=${sessionTokens[agencyB.id]}` }
      });
      assert.equal(agencyBDenied.statusCode, 404);

      // Revoke grant -> immediate denial via API and direct SQL RLS
      const revokeGrant = await app.inject({
        method: "DELETE",
        url: `/data-access-grants/${grantId}`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[individual.id]}` }
      });
      assert.equal(revokeGrant.statusCode, 200);

      const rlsAfterRevokeA = await withUserTransaction(appPool, agencyA.id, async client => {
        const res = await client.query("SELECT id FROM individual_private_resources WHERE id = $1", [resourceId]);
        return res.rowCount ?? 0;
      });
      assert.equal(rlsAfterRevokeA, 0);

      const deniedAfterRevoke = await app.inject({
        method: "GET",
        url: `/private-resources/${resourceId}?organizationId=${orgA.id}&purpose=Consider%20for%20Staff%20Role`,
        headers: { cookie: `fc_session=${sessionTokens[agencyA.id]}` }
      });
      assert.equal(deniedAfterRevoke.statusCode, 404);

      // Concurrent withUserTransaction isolation on shared appPool
      const [txInd, txAgB] = await Promise.all([
        withUserTransaction(appPool, individual.id, async client => {
          const r = await client.query<{ uid: string; cnt: string }>(
            "SELECT current_setting('app.current_user_id', true) AS uid, (SELECT count(*)::text FROM individual_private_resources) AS cnt"
          );
          return r.rows[0];
        }),
        withUserTransaction(appPool, agencyB.id, async client => {
          const r = await client.query<{ uid: string; cnt: string }>(
            "SELECT current_setting('app.current_user_id', true) AS uid, (SELECT count(*)::text FROM individual_private_resources) AS cnt"
          );
          return r.rows[0];
        })
      ]);
      assert.equal(txInd.uid, individual.id);
      assert.equal(txInd.cnt, "1");
      assert.equal(txAgB.uid, agencyB.id);
      assert.equal(txAgB.cnt, "0");

      // Seed applicant-owned job_application_records & job_application_events under RLS before append-only tests
      const seededApp = await withUserTransaction(appPool, individual.id, async client => {
        const rec = await client.query<{ id: string }>(
          `INSERT INTO job_application_records (applicant_user_id, source_key, job_title, submission_mode, idempotency_key)
           VALUES ($1, 'stage3-test-source', 'Stage 3 Security Verification Role', 'manual', $2)
           RETURNING id`,
          [individual.id, `stage3-job-${Date.now()}`]
        );
        const appId = rec.rows[0].id;
        await client.query(
          `INSERT INTO job_application_events (application_id, applicant_user_id, event_type, to_status, source_key)
           VALUES ($1, $2, 'queued', 'queued', 'stage3-test-source')`,
          [appId, individual.id]
        );
        return appId;
      });
      assert.ok(seededApp);

      const jobVisibilityAgencyB = await withUserTransaction(appPool, agencyB.id, async client => {
        const recs = await client.query("SELECT id FROM job_application_records WHERE id = $1", [seededApp]);
        const evts = await client.query("SELECT id FROM job_application_events WHERE application_id = $1", [seededApp]);
        return { recs: recs.rowCount ?? 0, evts: evts.rowCount ?? 0 };
      });
      assert.deepEqual(jobVisibilityAgencyB, { recs: 0, evts: 0 });

      // Append-only audit protection under both appPool (privilege denial) and adminPool (trigger denial)
      await assert.rejects(
        () => appPool.query("UPDATE audit_events SET outcome = 'success'"),
        /permission denied|append-only/i
      );
      await assert.rejects(
        () => adminPool.query("DELETE FROM audit_events"),
        /append-only/i
      );
      await assert.rejects(
        () => withUserTransaction(appPool, individual.id, client => client.query("UPDATE job_application_events SET event_type = 'tampered'")),
        /permission denied|append-only/i
      );
      await assert.rejects(
        () => adminPool.query("DELETE FROM job_application_events"),
        /append-only/i
      );
    } finally {
      await app.close();
    }
  });

  await t.test("Migration 013 financial system: double-entry ledger, constraints, triggers, RLS, and billing operator access", async () => {
    const app = await buildApiApp(appPool);
    try {
      // 1. Verify subscription_plans and SYS_* financial_accounts seeds
      const plansRes = await app.inject({ method: "GET", url: "/finance/plans" });
      assert.equal(plansRes.statusCode, 200);
      assert.equal(plansRes.json().plans.length, 7);

      const sysAccs = await adminPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM financial_accounts WHERE owner_user_id IS NULL AND current_balance_paise = 0"
      );
      assert.equal(Number(sysAccs.rows[0]?.count ?? 0), 8);

      // Verify ENABLE + FORCE ROW LEVEL SECURITY on all 11 financial user/admin tables
      const missingRls = await adminPool.query<{ relname: string }>(
        `SELECT c.relname
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname IN (
              'financial_accounts', 'financial_ledger_transactions', 'financial_ledger_entries',
              'user_bank_accounts', 'user_upi_accounts', 'payment_orders',
              'user_subscriptions', 'referral_codes', 'referral_attributions',
              'withdrawal_requests', 'financial_fraud_alerts'
            )
            AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)`
      );
      assert.equal(missingRls.rowCount, 0);

      // 2. Seed two isolated financial test users + lookup existing active master_owner
      const finUsers = await adminPool.query<{ id: string; email: string }>(
        `INSERT INTO app_users (email, display_name)
         VALUES
           ('finance.user.a@example.com', 'Finance User A'),
           ('finance.user.b@example.com', 'Finance User B')
         RETURNING id, email`
      );
      const [finA, finB] = finUsers.rows;

      const ownerRow = await adminPool.query<{ user_id: string }>(
        "SELECT user_id FROM platform_roles WHERE role = 'master_owner' AND revoked_at IS NULL LIMIT 1"
      );
      const masterOwnerId = ownerRow.rows[0]?.user_id;
      assert.ok(masterOwnerId);

      const { createHash } = await import("node:crypto");
      const sessionTokens: Record<string, string> = {};
      for (const uid of [finA.id, finB.id, masterOwnerId]) {
        const raw = randomBytes(24).toString("hex");
        const hash = createHash("sha256").update(raw, "utf8").digest("hex");
        await adminPool.query(
          "INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
          [uid, hash]
        );
        sessionTokens[uid] = raw;
      }

      // 3. Provision User A wallet under RLS and verify double-entry ledger triggers & constraints
      const sysClearing = await adminPool.query<{ id: string }>(
        "SELECT id FROM financial_accounts WHERE account_code = 'SYS_GATEWAY_CLEARING' LIMIT 1"
      );
      const sysClearingId = sysClearing.rows[0].id;

      const walletId = await withUserTransaction(appPool, finA.id, async client => {
        const w = await client.query<{ id: string }>(
          "SELECT public.ensure_user_wallet_account($1, 'user_available_wallet') AS id",
          [finA.id]
        );
        const userWalletId = w.rows[0].id;

        const tx = await client.query<{ id: string }>(
          `INSERT INTO financial_ledger_transactions (tx_type, reference_type, reference_id, idempotency_key, description, created_by_user_id)
           VALUES ('wallet_deposit', 'integration_test', $1, $2, 'Initial test deposit', $1)
           RETURNING id`,
          [finA.id, `pg013-bal-${Date.now()}`]
        );
        const txId = tx.rows[0].id;

        // Balanced entries: Debit SYS_GATEWAY_CLEARING (+15000), Credit User A wallet (+15000)
        await client.query(
          `INSERT INTO financial_ledger_entries
             (transaction_id, account_id, user_id, entry_side, amount_paise, signed_delta_paise, opening_balance_paise, closing_balance_paise)
           VALUES
             ($1, $2, NULL, 'debit', 15000, 15000, 0, 15000),
             ($1, $3, $4, 'credit', 15000, 15000, 0, 15000)`,
          [txId, sysClearingId, userWalletId, finA.id]
        );
        return userWalletId;
      });

      const syncedWallet = await adminPool.query<{ current_balance_paise: string }>(
        "SELECT current_balance_paise::text FROM financial_accounts WHERE id = $1",
        [walletId]
      );
      assert.equal(syncedWallet.rows[0]?.current_balance_paise, "15000");

      // Unbalanced transaction must fail on commit via verify_double_entry_transaction_balance trigger
      await assert.rejects(
        () =>
          withUserTransaction(appPool, finA.id, async client => {
            const tx = await client.query<{ id: string }>(
              `INSERT INTO financial_ledger_transactions (tx_type, reference_type, reference_id, idempotency_key, description, created_by_user_id)
               VALUES ('wallet_deposit', 'integration_test', $1, $2, 'Unbalanced tx test', $1)
               RETURNING id`,
              [finA.id, `pg013-unbal-${Date.now()}`]
            );
            await client.query(
              `INSERT INTO financial_ledger_entries
                 (transaction_id, account_id, user_id, entry_side, amount_paise, signed_delta_paise, opening_balance_paise, closing_balance_paise)
               VALUES ($1, $2, NULL, 'debit', 5000, 5000, 15000, 20000)`,
              [tx.rows[0].id, sysClearingId]
            );
          }),
        /at least 2 entries|Unbalanced double-entry/i
      );

      // Wallet balance cannot go negative (debit 20000 when balance is 15000)
      await assert.rejects(
        () =>
          withUserTransaction(appPool, finA.id, async client => {
            const tx = await client.query<{ id: string }>(
              `INSERT INTO financial_ledger_transactions (tx_type, reference_type, reference_id, idempotency_key, description, created_by_user_id)
               VALUES ('withdrawal_hold', 'integration_test', $1, $2, 'Negative balance rejection test', $1)
               RETURNING id`,
              [finA.id, `pg013-neg-${Date.now()}`]
            );
            await client.query(
              `INSERT INTO financial_ledger_entries
                 (transaction_id, account_id, user_id, entry_side, amount_paise, signed_delta_paise, opening_balance_paise, closing_balance_paise)
               VALUES ($1, $2, $3, 'debit', 20000, -20000, 15000, -5000)`,
              [tx.rows[0].id, walletId, finA.id]
            );
          }),
        /cannot go negative/i
      );

      // Append-only ledger immutability under both appPool and adminPool
      await assert.rejects(
        () =>
          withUserTransaction(appPool, finA.id, client =>
            client.query("UPDATE financial_ledger_entries SET amount_paise = 1")
          ),
        /permission denied|append-only/i
      );
      await assert.rejects(
        () => adminPool.query("DELETE FROM financial_ledger_entries"),
        /append-only/i
      );
      await assert.rejects(
        () => adminPool.query("UPDATE financial_ledger_transactions SET description = 'Tampered'"),
        /append-only/i
      );

      // 4. Encrypted Indian bank account creation + Payment order + Cross-user RLS isolation + Owner oversight
      const bankRes = await app.inject({
        method: "POST",
        url: "/finance/bank-accounts",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[finA.id]}` },
        payload: {
          accountHolderName: "Finance User A",
          accountNumber: "123456789012",
          ifscCode: "HDFC0001234",
          isPrimary: true
        }
      });
      assert.equal(bankRes.statusCode, 201);

      const storedBank = await adminPool.query<{
        account_number_encrypted: string;
        account_number_last4: string;
        account_number_hash: string;
      }>(
        "SELECT account_number_encrypted, account_number_last4, account_number_hash FROM user_bank_accounts WHERE user_id = $1",
        [finA.id]
      );
      assert.equal(storedBank.rowCount, 1);
      assert.equal(storedBank.rows[0].account_number_last4, "9012");
      assert.equal(storedBank.rows[0].account_number_encrypted.includes("123456789012"), false);
      assert.match(storedBank.rows[0].account_number_hash, /^[a-f0-9]{64}$/);

      const orderRes = await app.inject({
        method: "POST",
        url: "/finance/payments/orders",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[finA.id]}` },
        payload: {
          orderKind: "subscription",
          planCode: "sub_1m",
          provider: "razorpay_sandbox",
          paymentMethod: "upi_id",
          payerUpiId: "usera@okaxis"
        }
      });
      assert.equal(orderRes.statusCode, 201);

      // Finance User B cannot view User A's financial ledger, bank accounts, or payment orders under RLS
      const crossTenantCounts = await withUserTransaction(appPool, finB.id, async client => {
        const [banks, orders, entries] = await Promise.all([
          client.query("SELECT id FROM user_bank_accounts"),
          client.query("SELECT id FROM payment_orders"),
          client.query("SELECT id FROM financial_ledger_entries")
        ]);
        return {
          banks: banks.rowCount ?? 0,
          orders: orders.rowCount ?? 0,
          entries: entries.rowCount ?? 0
        };
      });
      assert.deepEqual(crossTenantCounts, { banks: 0, orders: 0, entries: 0 });

      // Ordinary user denied /owner/finance/overview; Master Owner granted billing operator oversight
      const userOwnerDenied = await app.inject({
        method: "GET",
        url: "/owner/finance/overview",
        headers: { cookie: `fc_session=${sessionTokens[finA.id]}` }
      });
      assert.equal(userOwnerDenied.statusCode, 403);

      const ownerOverviewRes = await app.inject({
        method: "GET",
        url: "/owner/finance/overview",
        headers: { cookie: `fc_session=${sessionTokens[masterOwnerId]}` }
      });
      assert.equal(ownerOverviewRes.statusCode, 200);
    } finally {
      await app.close();
    }
  });

  await t.test("Migration 014 AI Chatbot: persistence, multi-turn history, RLS isolation, archive guard, and failure retry", async () => {
    let failNextAiCall = false;
    const capturedPrompts: Array<{ prompt: string; historyLen: number; attachedTitle?: string | null }> = [];
    const app = await buildApiApp(appPool, undefined, {
      generateReply: async opts => {
        capturedPrompts.push({
          prompt: opts.userPrompt,
          historyLen: opts.history.length,
          attachedTitle: opts.attachedResource?.title ?? null
        });
        if (failNextAiCall) {
          throw new GeminiEmptyResponseError();
        }
        return {
          text: `PG AI reply #${capturedPrompts.length}: ${opts.userPrompt}`,
          model: "gemini-4-hydrogen"
        };
      }
    });

    try {
      // 1. Verify FORCE ROW LEVEL SECURITY and schema_migrations entry for 014
      const migRow = await adminPool.query(
        "SELECT 1 FROM schema_migrations WHERE version = '014_ai_chatbot' LIMIT 1"
      );
      assert.equal(migRow.rowCount, 1);

      const missingAiRls = await adminPool.query<{ relname: string }>(
        `SELECT c.relname
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname IN ('ai_conversations', 'ai_messages')
            AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)`
      );
      assert.equal(missingAiRls.rowCount, 0);

      // 2. Seed two isolated users with sessions and personal vault resumes
      const usersRes = await adminPool.query<{ id: string }>(
        `INSERT INTO app_users (email, display_name)
         VALUES
           ('ai.user.a@example.com', 'AI User A'),
           ('ai.user.b@example.com', 'AI User B')
         RETURNING id`
      );
      const [userA, userB] = usersRes.rows;

      const { createHash } = await import("node:crypto");
      const sessions: Record<string, string> = {};
      for (const uid of [userA.id, userB.id]) {
        const raw = randomBytes(24).toString("hex");
        const hash = createHash("sha256").update(raw, "utf8").digest("hex");
        await adminPool.query(
          "INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
          [uid, hash]
        );
        sessions[uid] = raw;
      }

      const resARes = await app.inject({
        method: "POST",
        url: "/private-resources",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` },
        payload: {
          resourceType: "resume",
          title: "AI User A Resume",
          contentSummary: "PostgreSQL RLS architect and React developer."
        }
      });
      assert.equal(resARes.statusCode, 201);
      const resAId = resARes.json().resource.id as string;

      const resBRes = await app.inject({
        method: "POST",
        url: "/private-resources",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userB.id]}` },
        payload: {
          resourceType: "resume",
          title: "AI User B Secret Resume",
          contentSummary: "Top secret User B resume."
        }
      });
      assert.equal(resBRes.statusCode, 201);
      const resBId = resBRes.json().resource.id as string;

      // User A cannot attach User B's vault resource
      const crossAttach = await app.inject({
        method: "POST",
        url: "/ai/chat",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` },
        payload: { prompt: "Summarize B resume", contextResourceId: resBId }
      });
      assert.equal(crossAttach.statusCode, 404);

      // 3. Turn 1 creates conversation + persists user & assistant messages under RLS
      const turn1 = await app.inject({
        method: "POST",
        url: "/ai/chat",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` },
        payload: {
          prompt: "Review my PostgreSQL highlights",
          goalType: "resume_review",
          contextResourceId: resAId,
          contextView: "ai-assistant"
        }
      });
      assert.equal(turn1.statusCode, 200);
      const convId = turn1.json().conversation.id as string;
      assert.equal(turn1.json().conversation.message_count, 2);
      assert.equal(capturedPrompts[0]?.attachedTitle, "AI User A Resume");

      // Turn 2 adds multi-turn context in sequence order
      const turn2 = await app.inject({
        method: "POST",
        url: `/ai/conversations/${convId}/messages`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` },
        payload: { prompt: "Turn those into interview talking points." }
      });
      assert.equal(turn2.statusCode, 200);
      assert.equal(capturedPrompts[1]?.historyLen, 2);
      assert.equal(turn2.json().assistantMessage.sequence_num, 4);

      // 4. Unscoped pool query & User B queries must see 0 rows
      const unscopedConvs = await appPool.query("SELECT id FROM ai_conversations WHERE id = $1", [convId]);
      const unscopedMsgs = await appPool.query("SELECT id FROM ai_messages WHERE conversation_id = $1", [convId]);
      assert.equal(unscopedConvs.rowCount, 0);
      assert.equal(unscopedMsgs.rowCount, 0);

      const userBDirectCounts = await withUserTransaction(appPool, userB.id, async client => {
        const convs = await client.query("SELECT id FROM ai_conversations WHERE id = $1", [convId]);
        const msgs = await client.query("SELECT id FROM ai_messages WHERE conversation_id = $1", [convId]);
        return { convs: convs.rowCount ?? 0, msgs: msgs.rowCount ?? 0 };
      });
      assert.deepEqual(userBDirectCounts, { convs: 0, msgs: 0 });

      await assert.rejects(
        () =>
          withUserTransaction(appPool, userB.id, client =>
            client.query(
              `INSERT INTO ai_messages (conversation_id, owner_user_id, sequence_num, role, content)
               VALUES ($1, $2, 99, 'user', 'RLS hijack test')`,
              [convId, userB.id]
            )
          ),
        /row-level security policy/i
      );

      // User B API requests against User A's conversation return 404
      const userBGet = await app.inject({
        method: "GET",
        url: `/ai/conversations/${convId}`,
        headers: { cookie: `fc_session=${sessions[userB.id]}` }
      });
      assert.equal(userBGet.statusCode, 404);

      // 5. Failed Gemini generation persists prompt + failed assistant row, then retry succeeds
      failNextAiCall = true;
      const failedTurn = await app.inject({
        method: "POST",
        url: `/ai/conversations/${convId}/messages`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` },
        payload: { prompt: "Ask me one SQL tuning question." }
      });
      assert.equal(failedTurn.statusCode, 502);
      assert.equal(failedTurn.json().assistantMessage.status, "failed");

      failNextAiCall = false;
      const retried = await app.inject({
        method: "POST",
        url: `/ai/conversations/${convId}/retry`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` }
      });
      assert.equal(retried.statusCode, 200);
      assert.equal(retried.json().assistantMessage.status, "completed");

      const loadedHistory = await app.inject({
        method: "GET",
        url: `/ai/conversations/${convId}`,
        headers: { cookie: `fc_session=${sessions[userA.id]}` }
      });
      assert.equal(loadedHistory.statusCode, 200);
      assert.equal(loadedHistory.json().messages.length, 6);

      // 6. Archive enforcement & cascade delete
      const archiveRes = await app.inject({
        method: "PATCH",
        url: `/ai/conversations/${convId}`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` },
        payload: { archived: true }
      });
      assert.equal(archiveRes.statusCode, 200);

      const sendToArchived = await app.inject({
        method: "POST",
        url: `/ai/conversations/${convId}/messages`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` },
        payload: { prompt: "Should fail because archived" }
      });
      assert.equal(sendToArchived.statusCode, 409);

      const deleteRes = await app.inject({
        method: "DELETE",
        url: `/ai/conversations/${convId}`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessions[userA.id]}` }
      });
      assert.equal(deleteRes.statusCode, 200);
      const remainingMsgs = await adminPool.query(
        "SELECT 1 FROM ai_messages WHERE conversation_id = $1",
        [convId]
      );
      assert.equal(remainingMsgs.rowCount, 0);
    } finally {
      await app.close();
    }
  });
});
