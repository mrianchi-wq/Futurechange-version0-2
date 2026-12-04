import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import { Pool } from "pg";
import { registerAuthRoutes } from "../src/auth.js";
import { registerHttpSecurity } from "../src/http-security.js";
import { registerJobApplicationRoutes } from "../src/job-applications.js";
import { registerTenantRoutes } from "../src/tenancy.js";
import type { ContactDeliveryProvider } from "../src/contact-delivery.js";
import { withUserTransaction } from "../src/tenant-context.js";

const DB_URL = process.env.PG_INTEGRATION_URL ?? process.env.DATABASE_URL;
const REQUIRED = process.env.PG_INTEGRATION_REQUIRED === "1";

if (!DB_URL && REQUIRED) {
  throw new Error("PG_INTEGRATION_REQUIRED=1 is set, but DATABASE_URL or PG_INTEGRATION_URL is missing.");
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
  "012_workspace_rls_creator_bootstrap.sql",
  "013_private_resource_grant_column_qualification.sql",
  "014_platform_and_membership_role_boundaries.sql",
  "015_workspace_invitation_actor_enforcement.sql",
  "016_verified_email_required_for_invitations.sql",
  "017_independent_job_search_preferences.sql"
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
        ALTER ROLE futurechange_runtime_test LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT;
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
  const tracking = await adminPool.query<{ table_name: string | null }>(
    "SELECT to_regclass('public.schema_migrations')::text AS table_name"
  );
  const dbDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../database");

  if (!tracking.rows[0]?.table_name) {
    for (const filename of MIGRATIONS) {
      const sql = await readFile(path.join(dbDir, filename), "utf8");
      await adminPool.query(sql);
    }
    return;
  }

  const applied = await adminPool.query<{ version: string }>(
    "SELECT version FROM public.schema_migrations"
  );
  const appliedVersions = new Set(applied.rows.map(row => row.version));
  for (const filename of MIGRATIONS) {
    const version = filename.slice(0, -4);
    if (appliedVersions.has(version)) continue;
    const sql = await readFile(path.join(dbDir, filename), "utf8");
    await adminPool.query(sql);
    appliedVersions.add(version);
  }
}

async function buildApiApp(pool: Pool, contactDelivery?: ContactDeliveryProvider) {
  const app = Fastify({ logger: false, trustProxy: true });
  registerHttpSecurity(app);
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, pool, { contactDelivery });
  await registerTenantRoutes(app, pool);
  await registerJobApplicationRoutes(app, pool);
  return app;
}

test("PostgreSQL real integration tests: concurrency, recovery replay, RLS tenant isolation, and append-only audit", { skip: !DB_URL }, async t => {
  const adminPool = new Pool({ connectionString: DB_URL! });
  await ensureSchema(adminPool);
  const runtimeUrl = await createRuntimeUserUrl(adminPool, DB_URL!);
  const appPool = new Pool({ connectionString: runtimeUrl });

  await adminPool.query("TRUNCATE app_users, organizations, audit_events RESTART IDENTITY CASCADE");

  t.after(async () => {
    await appPool.end();
    await adminPool.end();
  });

  await t.test("restricted runtime role does not own tables or possess BYPASSRLS", async () => {
    const roleCheck = await appPool.query<{ current_user: string; rolsuper: boolean; rolbypassrls: boolean }>(
      "SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user"
    );
    assert.equal(roleCheck.rows[0]?.current_user, "futurechange_runtime_test");
    assert.equal(roleCheck.rows[0]?.rolsuper, false);
    assert.equal(roleCheck.rows[0]?.rolbypassrls, false);
  });

  const ownerJar: Record<string, string> = {};
  const ownerPassword = "OwnerTestPassword!2026";
  const ownerPin = "246810";

  await t.test("Master Owner setup, concurrent PIN lockout, and simultaneous recovery replay", async () => {
    const prevSetupToken = process.env.OWNER_SETUP_TOKEN;
    process.env.OWNER_SETUP_TOKEN = "integration-setup-token-minimum-32-chars";
    const app = await buildApiApp(appPool);

    try {
      const setup = await app.inject({
        method: "POST",
        url: "/auth/owner/setup",
        headers: { "x-requested-with": "FutureChangeWeb" },
        payload: {
          email: "Owner.Integration@Example.com",
          password: ownerPassword,
          displayName: "Master Owner",
          setupToken: process.env.OWNER_SETUP_TOKEN
        }
      });
      assert.equal(setup.statusCode, 201);
      mergeCookies(ownerJar, setup.headers["set-cookie"]);

      const masterOwnerId = setup.json().user.id as string;
      const secondAccount = await adminPool.query<{ id: string }>(
        "INSERT INTO app_users (email, display_name) VALUES ('role-escalation-target@example.com', 'Role Escalation Target') RETURNING id"
      );
      await assert.rejects(
        () => withUserTransaction(appPool, masterOwnerId, client =>
          client.query("UPDATE platform_roles SET role = 'platform_admin' WHERE user_id = $1", [masterOwnerId])
        ),
        (error: { code?: string }) => error.code === "42501",
        "runtime role must not update or promote platform roles"
      );
      await assert.rejects(
        () => withUserTransaction(appPool, masterOwnerId, client =>
          client.query("INSERT INTO platform_roles (user_id, role) VALUES ($1, 'master_owner')", [secondAccount.rows[0].id])
        ),
        (error: { code?: string }) => error.code === "42501",
        "a session must not bootstrap Master Owner for a different account"
      );

      // Ordinary login must refuse Master Owner accounts
      const ordinaryLoginRes = await app.inject({
        method: "POST",
        url: "/auth/login",
        headers: { "x-requested-with": "FutureChangeWeb" },
        payload: { email: "owner.integration@example.com", password: ownerPassword }
      });
      assert.equal(ordinaryLoginRes.statusCode, 401);

      // Private Master Owner login lookup verification (case-insensitive)
      const loginRes = await app.inject({
        method: "POST",
        url: "/auth/owner/login",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: cookieHeader(ownerJar) },
        payload: { email: "owner.integration@example.com", password: ownerPassword }
      });
      assert.equal(loginRes.statusCode, 200);
      mergeCookies(ownerJar, loginRes.headers["set-cookie"]);

      const pinSetup = await app.inject({
        method: "POST",
        url: "/auth/owner/security-pin/setup",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: cookieHeader(ownerJar) },
        payload: { pin: ownerPin, confirmPin: ownerPin, password: ownerPassword }
      });
      assert.equal(pinSetup.statusCode, 201);
      mergeCookies(ownerJar, pinSetup.headers["set-cookie"]);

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

      // Clear PIN lockout via admin DB only to proceed to recovery test cleanly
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
              email: "OWNER.INTEGRATION@EXAMPLE.COM",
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

  await t.test("withUserTransaction, cross-tenant RLS isolation, private-resource grants, and append-only audit", async () => {
    // Seed three separate users directly (simulating registered individual, agency A user, agency B user)
    const userRes = await adminPool.query<{ id: string; email: string }>(
      `INSERT INTO app_users (email, display_name, email_verified_at)
       VALUES
         ('individual.pg@example.com', 'Individual User', now()),
         ('agency.a@example.com', 'Agency A Lead', now()),
         ('agency.b@example.com', 'Agency B Lead', now())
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

    const app = await buildApiApp(appPool);
    try {
      // Verify the restricted runtime role can create an organization workspace
      // through the same transaction-local RLS context used by the API.
      const rlsBootstrapProbe = await withUserTransaction(appPool, agencyA.id, async client => {
        const organization = await client.query<{ id: string }>(
          "INSERT INTO organizations (name, organization_type, created_by_user_id) VALUES ('RLS Probe Agency', 'agency', $1) RETURNING id",
          [agencyA.id]
        );
        const organizationId = organization.rows[0].id;
        const policyCheck = await client.query<{ current_user_id: string; creator_check: boolean }>(
          "SELECT public.current_app_user_id()::text AS current_user_id, public.workspace_created_by_current_user($1) AS creator_check",
          [organizationId]
        );
        const workspace = await client.query<{ id: string }>(
          "INSERT INTO workspaces (workspace_type, name, organization_id) VALUES ('agency', 'RLS Probe Agency', $1) RETURNING id",
          [organizationId]
        );
        await client.query(
          "INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'owner', 'active')",
          [workspace.rows[0].id, agencyA.id]
        );
        return { policyCheck: policyCheck.rows[0], workspaceId: workspace.rows[0].id };
      });
      assert.equal(rlsBootstrapProbe.policyCheck.current_user_id, agencyA.id);
      assert.equal(rlsBootstrapProbe.policyCheck.creator_check, true);
      assert.ok(rlsBootstrapProbe.workspaceId);

      // Agency A creates Org A, Agency B creates Org B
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

      await assert.rejects(
        () => withUserTransaction(appPool, agencyB.id, client =>
          client.query("UPDATE workspaces SET name = 'Tampered' WHERE id = $1", [orgA.workspaceId])
        ),
        (error: { code?: string }) => error.code === "42501",
        "runtime role must not mutate workspace tenancy columns"
      );

      // Database-level owner/admin boundaries: application-route checks are not enough.
      const extraUsers = await adminPool.query<{ id: string; email: string }>(
        `INSERT INTO app_users (email, display_name, email_verified_at)
         VALUES
           ('agency.admin.pg@example.com', 'Agency Admin', now()),
           ('agency.member.pg@example.com', 'Agency Member', now()),
           ('agency.viewer.pg@example.com', 'Agency Viewer', now()),
           ('agency.invitee.pg@example.com', 'Agency Invitee', NULL),
           ('agency.admin.invitee.pg@example.com', 'Agency Admin Invitee', now()),
           ('agency.revoked.invitee.pg@example.com', 'Revoked Invitee', now())
         RETURNING id, email`
      );
      const adminUser = extraUsers.rows.find(u => u.email === "agency.admin.pg@example.com")!;
      const memberUser = extraUsers.rows.find(u => u.email === "agency.member.pg@example.com")!;
      const viewerUser = extraUsers.rows.find(u => u.email === "agency.viewer.pg@example.com")!;
      const inviteeUser = extraUsers.rows.find(u => u.email === "agency.invitee.pg@example.com")!;
      const adminInviteeUser = extraUsers.rows.find(u => u.email === "agency.admin.invitee.pg@example.com")!;
      const revokedInviteeUser = extraUsers.rows.find(u => u.email === "agency.revoked.invitee.pg@example.com")!;
      for (const invitee of [inviteeUser, adminInviteeUser, revokedInviteeUser]) {
        const raw = randomBytes(24).toString("hex");
        const { createHash } = await import("node:crypto");
        const hash = createHash("sha256").update(raw, "utf8").digest("hex");
        await adminPool.query(
          "INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
          [invitee.id, hash]
        );
        sessionTokens[invitee.id] = raw;
      }
      await adminPool.query(
        "INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'admin', 'active'), ($1, $3, 'member', 'active')",
        [orgA.workspaceId, adminUser.id, memberUser.id]
      );

      const managerAcceptanceAttempt = await adminPool.query<{ id: string }>(
        `INSERT INTO workspace_invitations
          (workspace_id, invited_email, invited_role, invited_by_user_id, token_hash, expires_at)
         VALUES ($1, 'not.the.manager@example.com', 'member', $2, $3, now() + interval '7 days')
         RETURNING id`,
        [orgA.workspaceId, agencyA.id, randomBytes(32).toString("hex")]
      );
      await assert.rejects(
        () => withUserTransaction(appPool, adminUser.id, client =>
          client.query("UPDATE workspace_invitations SET accepted_at = now() WHERE id = $1", [managerAcceptanceAttempt.rows[0].id])
        ),
        (error: { code?: string }) => error.code === "42501",
        "a workspace manager must not accept an invitation on behalf of its email recipient"
      );

      await assert.rejects(
        () => withUserTransaction(appPool, adminUser.id, client =>
          client.query(
            "INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'owner', 'active')",
            [orgA.workspaceId, viewerUser.id]
          )
        ),
        (error: { code?: string }) => error.code === "42501",
        "agency admins must not create owner memberships"
      );
      await assert.rejects(
        () => withUserTransaction(appPool, adminUser.id, client =>
          client.query(
            "UPDATE workspace_memberships SET role = 'admin' WHERE workspace_id = $1 AND user_id = $2",
            [orgA.workspaceId, memberUser.id]
          )
        ),
        (error: { code?: string }) => error.code === "42501",
        "agency admins must not promote members to administrator"
      );
      await assert.rejects(
        () => withUserTransaction(appPool, adminUser.id, client =>
          client.query(
            `INSERT INTO workspace_invitations
              (workspace_id, invited_email, invited_role, invited_by_user_id, token_hash, expires_at)
             VALUES ($1, 'new.admin.invitee@example.com', 'admin', $2, $3, now() + interval '7 days')`,
            [orgA.workspaceId, adminUser.id, randomBytes(32).toString("hex")]
          )
        ),
        (error: { code?: string }) => error.code === "42501",
        "agency admins must not invite another administrator"
      );

      const ordinaryMemberInsert = await withUserTransaction(appPool, adminUser.id, client =>
        client.query(
          "INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'viewer', 'active') RETURNING user_id",
          [orgA.workspaceId, viewerUser.id]
        )
      );
      assert.equal(ordinaryMemberInsert.rowCount, 1, "agency admins may add ordinary viewer memberships");

      await assert.rejects(
        () => withUserTransaction(appPool, agencyA.id, client =>
          client.query(
            "UPDATE workspace_memberships SET status = 'revoked' WHERE workspace_id = $1 AND user_id = $2",
            [orgA.workspaceId, agencyA.id]
          )
        ),
        (error: { code?: string }) => error.code === "42501",
        "the final active workspace owner must not revoke their own membership"
      );

      const ownerPromotion = await withUserTransaction(appPool, agencyA.id, client =>
        client.query(
          "UPDATE workspace_memberships SET role = 'admin' WHERE workspace_id = $1 AND user_id = $2",
          [orgA.workspaceId, memberUser.id]
        )
      );
      assert.equal(ownerPromotion.rowCount, 1, "workspace owners may promote a member to administrator");

      // Invitation lifecycle: email binding, successful acceptance, elevated-role
      // invitations by owners, and revocation must all be enforced end to end.
      const memberInvitation = await app.inject({
        method: "POST",
        url: `/workspaces/${orgA.workspaceId}/invitations`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[agencyA.id]}` },
        payload: { email: inviteeUser.email, role: "member" }
      });
      assert.equal(memberInvitation.statusCode, 201);
      const memberInvite = memberInvitation.json().invitation;

      const wrongEmailAccept = await app.inject({
        method: "POST",
        url: "/workspace-invitations/accept",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[agencyB.id]}` },
        payload: { token: memberInvite.token }
      });
      assert.equal(wrongEmailAccept.statusCode, 404, "an invitation must not be accepted by a different account");

      const unverifiedEmailAccept = await app.inject({
        method: "POST",
        url: "/workspace-invitations/accept",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[inviteeUser.id]}` },
        payload: { token: memberInvite.token }
      });
      assert.equal(unverifiedEmailAccept.statusCode, 403, "an account with an unverified email must not accept an invitation");

      const deliveredVerificationCodes: string[] = [];
      const testDeliveryProvider: ContactDeliveryProvider = {
        isEmailConfigured: () => true,
        isSmsConfigured: () => false,
        async sendEmailVerification(payload) { deliveredVerificationCodes.push(payload.code); },
        async sendEmailSecurityNotice() {},
        async sendPhoneOtp() {},
        async sendPhoneSecurityNotice() {}
      };
      const verificationApp = await buildApiApp(appPool, testDeliveryProvider);
      try {
        const requestEmailCode = await verificationApp.inject({
          method: "POST",
          url: "/auth/email-verification/request",
          headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[inviteeUser.id]}` }
        });
        assert.equal(requestEmailCode.statusCode, 200);
        assert.equal(deliveredVerificationCodes.length, 1, "verification code must be delivered through the provider");

        const confirmEmailCode = await verificationApp.inject({
          method: "POST",
          url: "/auth/email-verification/confirm",
          headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[inviteeUser.id]}` },
          payload: { code: deliveredVerificationCodes[0] }
        });
        assert.equal(confirmEmailCode.statusCode, 200);
        assert.equal(confirmEmailCode.json().verified, true);
      } finally {
        await verificationApp.close();
      }

      const acceptedMemberInvite = await app.inject({
        method: "POST",
        url: "/workspace-invitations/accept",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[inviteeUser.id]}` },
        payload: { token: memberInvite.token }
      });
      assert.equal(acceptedMemberInvite.statusCode, 200);
      assert.equal(acceptedMemberInvite.json().membership.role, "member");

      const adminInvitation = await app.inject({
        method: "POST",
        url: `/workspaces/${orgA.workspaceId}/invitations`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[agencyA.id]}` },
        payload: { email: adminInviteeUser.email, role: "admin" }
      });
      assert.equal(adminInvitation.statusCode, 201);
      const acceptedAdminInvite = await app.inject({
        method: "POST",
        url: "/workspace-invitations/accept",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[adminInviteeUser.id]}` },
        payload: { token: adminInvitation.json().invitation.token }
      });
      assert.equal(acceptedAdminInvite.statusCode, 200);
      assert.equal(acceptedAdminInvite.json().membership.role, "admin");

      const revokedInvitation = await app.inject({
        method: "POST",
        url: `/workspaces/${orgA.workspaceId}/invitations`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[agencyA.id]}` },
        payload: { email: revokedInviteeUser.email, role: "viewer" }
      });
      assert.equal(revokedInvitation.statusCode, 201);
      const revokedInviteId = revokedInvitation.json().invitation.id as string;
      const revokeInvitation = await app.inject({
        method: "DELETE",
        url: `/workspaces/${orgA.workspaceId}/invitations/${revokedInviteId}`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[agencyA.id]}` }
      });
      assert.equal(revokeInvitation.statusCode, 200);
      const acceptRevokedInvite = await app.inject({
        method: "POST",
        url: "/workspace-invitations/accept",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[revokedInviteeUser.id]}` },
        payload: { token: revokedInvitation.json().invitation.token }
      });
      assert.equal(acceptRevokedInvite.statusCode, 404, "a revoked invitation must not be accepted");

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

      // Without a grant, RLS hides the resource entirely; the API returns
      // 404 rather than disclosing that another individual's resource exists.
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

      // Agency A succeeds with the exact purpose. Agency B has no grant and
      // receives a concealed 404; the wrong purpose is an explicit 403.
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

      // Revoke grant -> immediate denial
      const revokeGrant = await app.inject({
        method: "DELETE",
        url: `/data-access-grants/${grantId}`,
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[individual.id]}` }
      });
      assert.equal(revokeGrant.statusCode, 200);

      const deniedAfterRevoke = await app.inject({
        method: "GET",
        url: `/private-resources/${resourceId}?organizationId=${orgA.id}&purpose=Consider%20for%20Staff%20Role`,
        headers: { cookie: `fc_session=${sessionTokens[agencyA.id]}` }
      });
      assert.equal(deniedAfterRevoke.statusCode, 404);

      // Expiring grants must stop exposing the resource automatically without
      // requiring a separate revoke request.
      const expiringGrant = await app.inject({
        method: "POST",
        url: "/data-access-grants",
        headers: { "x-requested-with": "FutureChangeWeb", cookie: `fc_session=${sessionTokens[individual.id]}` },
        payload: {
          organizationId: orgA.id,
          resourceType: "resume",
          resourceId,
          purpose: "Temporary Recruitment Review",
          expiresAt: new Date(Date.now() + 1000).toISOString()
        }
      });
      assert.equal(expiringGrant.statusCode, 201);
      await new Promise(resolve => setTimeout(resolve, 1200));
      const deniedAfterExpiry = await app.inject({
        method: "GET",
        url: `/private-resources/${resourceId}?organizationId=${orgA.id}&purpose=Temporary%20Recruitment%20Review`,
        headers: { cookie: `fc_session=${sessionTokens[agencyA.id]}` }
      });
      assert.equal(deniedAfterExpiry.statusCode, 404, "expired grants must no longer expose private resources");

      // Append-only audit protection under both appPool (privilege denial) and adminPool (trigger denial)
      await assert.rejects(
        () => appPool.query("UPDATE audit_events SET outcome = 'success'"),
        /permission denied|append-only/i
      );
      await assert.rejects(
        () => adminPool.query("DELETE FROM audit_events"),
        /append-only/i
      );
    } finally {
      await app.close();
    }
  });
});
