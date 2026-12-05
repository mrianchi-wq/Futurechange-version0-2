import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import type { Pool, PoolClient } from "pg";
import { registerTenantRoutes } from "../src/tenancy.js";

const USER_ID = "00000000-0000-4000-8000-000000000001";

function makePool(authenticated = true) {
  const outside: string[] = [];
  const inside: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      inside.push({ sql, params });
      if (sql.includes("INSERT INTO organizations")) {
        return { rows: [{ id: "10000000-0000-4000-8000-000000000001" }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO workspaces")) {
        return { rows: [{ id: "20000000-0000-4000-8000-000000000001" }], rowCount: 1 };
      }
      if (sql.includes("SELECT w.id")) return { rows: [{ id: "workspace-1", workspace_type: "personal" }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
    release: () => undefined
  } as unknown as PoolClient;
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      outside.push(sql);
      if (sql.includes("FROM auth_sessions s")) {
        return authenticated
          ? { rows: [{ id: USER_ID, email: "member@example.com", display_name: "Member", email_verified_at: new Date(), role: null }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 1 };
    },
    connect: async () => client
  } as unknown as Pool;
  return { pool, outside, inside };
}

async function appFor(pool: Pool) {
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerTenantRoutes(app, pool);
  return app;
}

test("organization onboarding creates organization, workspace and owner membership atomically", async () => {
  const stub = makePool();
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "POST",
      url: "/organizations",
      headers: { cookie: "fc_session=valid-session-token" },
      payload: { name: "Northstar Recruitment", organizationType: "agency" }
    });
    assert.equal(response.statusCode, 201);
    assert.equal(response.json().organization.membershipRole, "owner");
    assert.deepEqual(stub.inside[0].sql, "BEGIN");
    assert.ok(stub.inside.some(x => x.sql.includes("INSERT INTO organizations")));
    assert.ok(stub.inside.some(x => x.sql.includes("INSERT INTO workspaces")));
    const membership = stub.inside.find(x => x.sql.includes("INSERT INTO workspace_memberships"));
    assert.ok(membership);
    assert.equal(membership?.params?.[1], USER_ID);
    assert.match(membership?.sql ?? "", /'owner', 'active'/);
    assert.equal(stub.inside.at(-1)?.sql, "COMMIT");
    assert.equal(stub.outside.some(x => x.includes("INSERT INTO organizations")), false);
  } finally {
    await app.close();
  }
});

test("workspace listing is derived from the verified session, not a supplied user ID", async () => {
  const stub = makePool();
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "GET",
      url: "/workspaces?userId=00000000-0000-4000-8000-000000000099",
      headers: { cookie: "fc_session=valid-session-token" }
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().workspaces.length, 1);
    const query = stub.inside.find(x => x.sql.includes("SELECT w.id"));
    assert.ok(query);
    assert.deepEqual(query?.params, [USER_ID]);
  } finally {
    await app.close();
  }
});

test("unauthenticated callers cannot create organizations", async () => {
  const stub = makePool(false);
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "POST",
      url: "/organizations",
      payload: { name: "Untrusted Org", organizationType: "agency" }
    });
    assert.equal(response.statusCode, 401);
    assert.equal(stub.inside.length, 0);
  } finally {
    await app.close();
  }
});

test("organization type and name are validated before writes", async () => {
  const stub = makePool();
  const app = await appFor(stub.pool);
  try {
    const badType = await app.inject({
      method: "POST",
      url: "/organizations",
      headers: { cookie: "fc_session=valid-session-token" },
      payload: { name: "Bad Type", organizationType: "personal" }
    });
    const badName = await app.inject({
      method: "POST",
      url: "/organizations",
      headers: { cookie: "fc_session=valid-session-token" },
      payload: { name: " ", organizationType: "agency" }
    });
    assert.equal(badType.statusCode, 400);
    assert.equal(badName.statusCode, 400);
    assert.equal(stub.inside.length, 0);
  } finally {
    await app.close();
  }
});


const WORKSPACE_ID = "30000000-0000-4000-8000-000000000001";
function invitationPool(options: { role?: string; invitedEmail?: string; authorized?: boolean } = {}) {
  const statements: Array<{ sql: string; params?: unknown[] }> = [];
  const pool = {
    query: async (sql: string) => {
      if (sql.includes("FROM auth_sessions s")) {
        return { rows: [{ id: USER_ID, email: "owner@example.com", display_name: "Owner", email_verified_at: new Date(), role: null }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        statements.push({ sql, params });
        if (sql.includes("SELECT m.role")) {
          return options.authorized === false
            ? { rows: [], rowCount: 0 }
            : { rows: [{ role: options.role ?? "owner" }], rowCount: 1 };
        }
        if (sql.includes("SELECT 1 FROM workspace_memberships")) return { rows: [], rowCount: 0 };
        if (sql.includes("INSERT INTO workspace_invitations")) {
          return { rows: [{ id: "40000000-0000-4000-8000-000000000001", expires_at: "2026-12-06T12:00:00.000Z" }], rowCount: 1 };
        }
        if (sql.includes("SELECT id, workspace_id, invited_email")) {
          return options.invitedEmail === "other@example.com"
            ? { rows: [{ id: "40000000-0000-4000-8000-000000000001", workspace_id: WORKSPACE_ID, invited_email: "other@example.com", invited_role: "member" }], rowCount: 1 }
            : { rows: [{ id: "40000000-0000-4000-8000-000000000001", workspace_id: WORKSPACE_ID, invited_email: "owner@example.com", invited_role: "member" }], rowCount: 1 };
        }
        if (sql.includes("SELECT status FROM workspace_memberships")) return { rows: [], rowCount: 0 };
        return { rows: [], rowCount: 1 };
      },
      release: () => undefined
    })
  } as unknown as Pool;
  return { pool, statements };
}

test("workspace owner creates a hashed-token email-bound invitation", async () => {
  const stub = invitationPool();
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "POST",
      url: `/workspaces/${WORKSPACE_ID}/invitations`,
      headers: { cookie: "fc_session=valid-session-token" },
      payload: { email: "New.Member@example.com", role: "member" }
    });
    assert.equal(response.statusCode, 201);
    const body = response.json();
    assert.equal(body.invitation.email, "new.member@example.com");
    assert.equal(body.invitation.token.length, 64);
    assert.equal(body.delivery.includes("Email delivery is not configured."), true);
    const insert = stub.statements.find(x => x.sql.includes("INSERT INTO workspace_invitations"));
    assert.ok(insert);
    assert.notEqual(insert?.params?.[4], body.invitation.token);
    assert.equal(insert?.params?.[1], "new.member@example.com");
    assert.equal(insert?.params?.[2], "member");
  } finally {
    await app.close();
  }
});

test("workspace admin cannot invite another admin", async () => {
  const stub = invitationPool({ role: "admin" });
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "POST",
      url: `/workspaces/${WORKSPACE_ID}/invitations`,
      headers: { cookie: "fc_session=valid-session-token" },
      payload: { email: "new.admin@example.com", role: "admin" }
    });
    assert.equal(response.statusCode, 403);
    assert.equal(stub.statements.some(x => x.sql.includes("INSERT INTO workspace_invitations")), false);
  } finally {
    await app.close();
  }
});

test("invitation acceptance requires the authenticated account email to match", async () => {
  const stub = invitationPool({ invitedEmail: "other@example.com" });
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "POST",
      url: "/workspace-invitations/accept",
      headers: { cookie: "fc_session=valid-session-token" },
      payload: { token: "a".repeat(64) }
    });
    assert.equal(response.statusCode, 404);
    assert.equal(stub.statements.some(x => x.sql.includes("INSERT INTO workspace_memberships")), false);
  } finally {
    await app.close();
  }
});

test("invitation acceptance rejects accounts with an existing membership record", async () => {
  const stub = invitationPool();
  const originalConnect = stub.pool.connect.bind(stub.pool);
  (stub.pool as unknown as { connect: () => Promise<PoolClient> }).connect = async () => {
    const client = await originalConnect();
    const originalQuery = client.query.bind(client);
    (client as unknown as { query: typeof client.query }).query = async (sql: string, params?: unknown[]) => {
      if (sql.includes("SELECT status FROM workspace_memberships")) return { rows: [{ status: "revoked" }], rowCount: 1 } as never;
      return originalQuery(sql, params);
    };
    return client;
  };
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "POST",
      url: "/workspace-invitations/accept",
      headers: { cookie: "fc_session=valid-session-token" },
      payload: { token: "b".repeat(64) }
    });
    assert.equal(response.statusCode, 409);
    assert.equal(stub.statements.some(x => x.sql.includes("UPDATE workspace_invitations SET accepted_at")), false);
  } finally {
    await app.close();
  }
});


function dataGrantPool(options: { ownedResource?: boolean; orgExists?: boolean } = {}) {
  const statements: Array<{ sql: string; params?: unknown[] }> = [];
  const pool = {
    query: async (sql: string) => sql.includes("FROM auth_sessions s")
      ? { rows: [{ id: USER_ID, email: "individual@example.com", display_name: "Individual", role: null }], rowCount: 1 }
      : { rows: [], rowCount: 1 },
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        statements.push({ sql, params });
        if (sql.includes("FROM individual_private_resources")) {
          return options.ownedResource === false
            ? { rows: [], rowCount: 0 }
            : { rows: [{ id: "70000000-0000-4000-8000-000000000001" }], rowCount: 1 };
        }
        if (sql.includes("organization_exists")) {
          return { rows: [{ exists: options.orgExists !== false }], rowCount: 1 };
        }
        if (sql.includes("INSERT INTO data_access_grants")) return { rows: [{ id: "60000000-0000-4000-8000-000000000001", granted_at: "2026-11-29T12:00:00Z", expires_at: null }], rowCount: 1 };
        if (sql.includes("UPDATE data_access_grants")) return { rows: [{ id: "60000000-0000-4000-8000-000000000001", organization_id: "50000000-0000-4000-8000-000000000001" }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      },
      release: () => undefined
    })
  } as unknown as Pool;
  return { pool, statements };
}

test("individual explicitly grants an organization access to a named resource and purpose", async () => {
  const stub = dataGrantPool();
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "POST",
      url: "/data-access-grants",
      headers: { cookie: "fc_session=valid-session-token" },
      payload: {
        organizationId: "50000000-0000-4000-8000-000000000001",
        resourceType: "resume",
        resourceId: "70000000-0000-4000-8000-000000000001",
        purpose: "Consider me for the Senior Recruiter vacancy"
      }
    });
    assert.equal(response.statusCode, 201);
    const insert = stub.statements.find(x => x.sql.includes("INSERT INTO data_access_grants"));
    assert.ok(insert);
    assert.equal(insert?.params?.[0], USER_ID);
    assert.equal(insert?.params?.[4], "Consider me for the Senior Recruiter vacancy");
  } finally {
    await app.close();
  }
});

test("individual can revoke only their own data access grant", async () => {
  const stub = dataGrantPool();
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "DELETE",
      url: "/data-access-grants/60000000-0000-4000-8000-000000000001",
      headers: { cookie: "fc_session=valid-session-token" }
    });
    assert.equal(response.statusCode, 200);
    const update = stub.statements.find(x => x.sql.includes("UPDATE data_access_grants"));
    assert.ok(update);
    assert.deepEqual(update?.params, ["60000000-0000-4000-8000-000000000001", USER_ID]);
  } finally {
    await app.close();
  }
});

test("data access grant endpoint rejects caller-supplied ownership fields", async () => {
  const stub = dataGrantPool();
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "POST",
      url: "/data-access-grants",
      headers: { cookie: "fc_session=valid-session-token" },
      payload: {
        organizationId: "50000000-0000-4000-8000-000000000001",
        resourceType: "resume",
        resourceId: "70000000-0000-4000-8000-000000000001",
        purpose: "Recruitment review",
        individualUserId: "00000000-0000-4000-8000-000000000099"
      }
    });
    assert.equal(response.statusCode, 201);
    const insert = stub.statements.find(x => x.sql.includes("INSERT INTO data_access_grants"));
    assert.ok(insert);
    assert.equal(insert?.params?.[0], USER_ID, "ownership must come from the authenticated session");
  } finally {
    await app.close();
  }
});

test("data access grant creation rejects resources not owned by the caller", async () => {
  const stub = dataGrantPool({ ownedResource: false });
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "POST",
      url: "/data-access-grants",
      headers: { cookie: "fc_session=valid-session-token" },
      payload: {
        organizationId: "50000000-0000-4000-8000-000000000001",
        resourceType: "resume",
        resourceId: "70000000-0000-4000-8000-000000000099",
        purpose: "Consider me for Senior Recruiter"
      }
    });
    assert.equal(response.statusCode, 404);
    assert.equal(stub.statements.some(x => x.sql.includes("INSERT INTO data_access_grants")), false);
  } finally {
    await app.close();
  }
});

function membershipPool(options: {
  actorRole?: "owner" | "admin" | "member" | "viewer" | null;
  targetRole?: "owner" | "admin" | "member" | "viewer";
  targetStatus?: "active" | "suspended" | "revoked";
  ownerCount?: number;
} = {}) {
  const statements: Array<{ sql: string; params?: unknown[] }> = [];
  const pool = {
    query: async (sql: string) => sql.includes("FROM auth_sessions s")
      ? { rows: [{ id: USER_ID, email: "actor@example.com", display_name: "Actor", role: null }], rowCount: 1 }
      : { rows: [], rowCount: 1 },
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        statements.push({ sql, params });
        if (sql.includes("SELECT m.role") && sql.includes("FROM workspace_memberships m")) {
          if (options.actorRole === null) return { rows: [], rowCount: 0 };
          return { rows: [{ role: options.actorRole ?? "owner" }], rowCount: 1 };
        }
        if (sql.includes("SELECT m.user_id, u.email")) {
          return {
            rows: [{
              user_id: USER_ID,
              email: "actor@example.com",
              display_name: "Actor",
              role: options.actorRole ?? "owner",
              status: "active",
              created_at: "2026-11-29T10:00:00Z"
            }],
            rowCount: 1
          };
        }
        if (sql.includes("SELECT role, status") && sql.includes("FROM workspace_memberships")) {
          return {
            rows: [{
              role: options.targetRole ?? "member",
              status: options.targetStatus ?? "active"
            }],
            rowCount: 1
          };
        }
        if (sql.includes("WHERE workspace_id = $1 AND role = 'owner' AND status = 'active'")) {
          const count = options.ownerCount ?? 1;
          return {
            rows: Array.from({ length: count }, (_, idx) => ({ user_id: `00000000-0000-4000-8000-00000000000${idx + 1}` })),
            rowCount: count
          };
        }
        if (sql.includes("UPDATE workspace_memberships") && sql.includes("RETURNING user_id, role, status")) {
          return { rows: [{ user_id: params?.[1], role: params?.[2], status: params?.[3] }], rowCount: 1 };
        }
        if (sql.includes("FROM workspace_invitations")) {
          return {
            rows: [{
              id: "40000000-0000-4000-8000-000000000001",
              invited_email: "invitee@example.com",
              invited_role: "member",
              created_at: "2026-11-29T10:00:00Z",
              expires_at: "2026-12-06T10:00:00Z",
              accepted_at: null,
              revoked_at: null,
              status: "pending"
            }],
            rowCount: 1
          };
        }
        return { rows: [], rowCount: 1 };
      },
      release: () => undefined
    })
  } as unknown as Pool;
  return { pool, statements };
}

test("workspace members and invitations routes enforce membership boundaries without leaking token hashes", async () => {
  const deniedStub = membershipPool({ actorRole: null });
  const deniedApp = await appFor(deniedStub.pool);
  try {
    const membersDenied = await deniedApp.inject({
      method: "GET",
      url: `/workspaces/${WORKSPACE_ID}/members`,
      headers: { cookie: "fc_session=valid-session-token" }
    });
    assert.equal(membersDenied.statusCode, 403);
  } finally {
    await deniedApp.close();
  }

  const managerStub = membershipPool({ actorRole: "owner" });
  const managerApp = await appFor(managerStub.pool);
  try {
    const membersOk = await managerApp.inject({
      method: "GET",
      url: `/workspaces/${WORKSPACE_ID}/members`,
      headers: { cookie: "fc_session=valid-session-token" }
    });
    assert.equal(membersOk.statusCode, 200);
    assert.equal(membersOk.json().members.length, 1);

    const invitesOk = await managerApp.inject({
      method: "GET",
      url: `/workspaces/${WORKSPACE_ID}/invitations`,
      headers: { cookie: "fc_session=valid-session-token" }
    });
    assert.equal(invitesOk.statusCode, 200);
    assert.equal("token_hash" in invitesOk.json().invitations[0], false);
  } finally {
    await managerApp.close();
  }
});

test("workspace membership lifecycle prevents admin escalation, revoked reactivation, and last-owner removal", async () => {
  const TARGET_ID = "00000000-0000-4000-8000-000000000002";

  const adminEscalationStub = membershipPool({ actorRole: "admin", targetRole: "member" });
  const adminApp = await appFor(adminEscalationStub.pool);
  try {
    const res = await adminApp.inject({
      method: "PATCH",
      url: `/workspaces/${WORKSPACE_ID}/members/${TARGET_ID}`,
      headers: { cookie: "fc_session=valid-session-token" },
      payload: { role: "admin" }
    });
    assert.equal(res.statusCode, 403);
  } finally {
    await adminApp.close();
  }

  const revokedStub = membershipPool({ actorRole: "owner", targetRole: "member", targetStatus: "revoked" });
  const revokedApp = await appFor(revokedStub.pool);
  try {
    const res = await revokedApp.inject({
      method: "PATCH",
      url: `/workspaces/${WORKSPACE_ID}/members/${TARGET_ID}`,
      headers: { cookie: "fc_session=valid-session-token" },
      payload: { status: "active" }
    });
    assert.equal(res.statusCode, 409);
  } finally {
    await revokedApp.close();
  }

  const lastOwnerStub = membershipPool({ actorRole: "owner", targetRole: "owner", targetStatus: "active", ownerCount: 1 });
  const lastOwnerApp = await appFor(lastOwnerStub.pool);
  try {
    const demote = await lastOwnerApp.inject({
      method: "PATCH",
      url: `/workspaces/${WORKSPACE_ID}/members/${USER_ID}`,
      headers: { cookie: "fc_session=valid-session-token" },
      payload: { role: "admin" }
    });
    const remove = await lastOwnerApp.inject({
      method: "DELETE",
      url: `/workspaces/${WORKSPACE_ID}/members/${USER_ID}`,
      headers: { cookie: "fc_session=valid-session-token" }
    });
    assert.equal(demote.statusCode, 409);
    assert.equal(remove.statusCode, 409);
  } finally {
    await lastOwnerApp.close();
  }

  const revokeMemberStub = membershipPool({ actorRole: "owner", targetRole: "member", targetStatus: "active" });
  const revokeMemberApp = await appFor(revokeMemberStub.pool);
  try {
    const remove = await revokeMemberApp.inject({
      method: "DELETE",
      url: `/workspaces/${WORKSPACE_ID}/members/${TARGET_ID}`,
      headers: { cookie: "fc_session=valid-session-token" }
    });
    assert.equal(remove.statusCode, 200);
    assert.deepEqual(remove.json(), { revoked: true });
  } finally {
    await revokeMemberApp.close();
  }
});

function privateResourcePool(options: {
  ownerId?: string;
  orgMember?: boolean;
  grantMatch?: boolean;
} = {}) {
  const OWNER_ID = options.ownerId ?? USER_ID;
  const RESOURCE_ID = "70000000-0000-4000-8000-000000000001";
  const statements: Array<{ sql: string; params?: unknown[] }> = [];
  const pool = {
    query: async (sql: string) => sql.includes("FROM auth_sessions s")
      ? { rows: [{ id: USER_ID, email: "caller@example.com", display_name: "Caller", role: null }], rowCount: 1 }
      : { rows: [], rowCount: 1 },
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        statements.push({ sql, params });
        if (sql.includes("UPDATE individual_private_resources")) {
          return params?.[1] === OWNER_ID
            ? { rows: [{ id: RESOURCE_ID, resource_type: "resume", title: params?.[2], content_summary: params?.[3], created_at: "2026-11-29T12:00:00Z", updated_at: "2026-11-29T12:05:00Z" }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if (sql.includes("INSERT INTO individual_private_resources")) {
          return {
            rows: [{
              id: RESOURCE_ID,
              resource_type: params?.[1],
              title: params?.[2],
              content_summary: params?.[3],
              created_at: "2026-11-29T12:00:00Z",
              updated_at: "2026-11-29T12:00:00Z"
            }],
            rowCount: 1
          };
        }
        if (sql.includes("FROM individual_private_resources") && sql.includes("WHERE owner_user_id = $1")) {
          return {
            rows: [{ id: RESOURCE_ID, resource_type: "resume", title: "CV", content_summary: "Summary", created_at: "2026-11-29T12:00:00Z", updated_at: "2026-11-29T12:00:00Z" }],
            rowCount: 1
          };
        }
        if (sql.includes("FROM individual_private_resources") && sql.includes("WHERE id = $1")) {
          return {
            rows: [{
              id: RESOURCE_ID,
              owner_user_id: OWNER_ID,
              resource_type: "resume",
              title: "Candidate Resume",
              content_summary: "10 years engineering experience",
              created_at: "2026-11-29T12:00:00Z",
              updated_at: "2026-11-29T12:00:00Z"
            }],
            rowCount: 1
          };
        }
        if (sql.includes("FROM workspaces w") && sql.includes("JOIN workspace_memberships m")) {
          return options.orgMember === true ? { rows: [{ "?column?": 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
        }
        if (sql.includes("FROM data_access_grants") && sql.includes("AND purpose = $5")) {
          return options.grantMatch === true
            ? { rows: [{ id: "60000000-0000-4000-8000-000000000001" }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 1 };
      },
      release: () => undefined
    })
  } as unknown as Pool;
  return { pool, statements, RESOURCE_ID };
}

test("private resources can only be updated by their individual owner", async () => {
  const owned = privateResourcePool({ ownerId: USER_ID });
  const ownerApp = await appFor(owned.pool);
  try {
    const response = await ownerApp.inject({
      method: "PUT",
      url: `/private-resources/${owned.RESOURCE_ID}`,
      headers: { cookie: "fc_session=valid-session-token" },
      payload: { title: "Updated Resume", contentSummary: "Updated factual career summary" }
    });
    assert.equal(response.statusCode, 200);
    const update = owned.statements.find(x => x.sql.includes("UPDATE individual_private_resources"));
    assert.ok(update);
    assert.deepEqual(update?.params, [owned.RESOURCE_ID, USER_ID, "Updated Resume", "Updated factual career summary"]);
    assert.equal(owned.statements.some(x => x.sql.includes("private_resource.updated")), true);
  } finally {
    await ownerApp.close();
  }

  const otherOwned = privateResourcePool({ ownerId: "00000000-0000-4000-8000-000000000099" });
  const otherApp = await appFor(otherOwned.pool);
  try {
    const response = await otherApp.inject({
      method: "PUT",
      url: `/private-resources/${otherOwned.RESOURCE_ID}`,
      headers: { cookie: "fc_session=valid-session-token" },
      payload: { title: "Unauthorized edit", contentSummary: "Must not be changed" }
    });
    assert.equal(response.statusCode, 404);
    const update = otherOwned.statements.find(x => x.sql.includes("UPDATE individual_private_resources"));
    assert.ok(update);
    assert.deepEqual(update?.params?.slice(0, 2), [otherOwned.RESOURCE_ID, USER_ID]);
  } finally {
    await otherApp.close();
  }
});

test("private resources support owner creation/listing and enforce active purpose-bound data_access_grants for organizations", async () => {
  const ORG_ID = "50000000-0000-4000-8000-000000000001";
  const OTHER_OWNER = "00000000-0000-4000-8000-000000000099";

  const ownerStub = privateResourcePool({ ownerId: USER_ID });
  const ownerApp = await appFor(ownerStub.pool);
  try {
    const created = await ownerApp.inject({
      method: "POST",
      url: "/private-resources",
      headers: { cookie: "fc_session=valid-session-token" },
      payload: { resourceType: "resume", title: "My Resume", contentSummary: "Summary" }
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.json().resource.title, "My Resume");
    assert.equal(created.json().resource.content_summary, "Summary");
    assert.equal(created.json().resource.updated_at, "2026-11-29T12:00:00Z");

    const listed = await ownerApp.inject({
      method: "GET",
      url: "/private-resources",
      headers: { cookie: "fc_session=valid-session-token" }
    });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().resources.length, 1);

    const ownerRead = await ownerApp.inject({
      method: "GET",
      url: `/private-resources/${ownerStub.RESOURCE_ID}`,
      headers: { cookie: "fc_session=valid-session-token" }
    });
    assert.equal(ownerRead.statusCode, 200);
    assert.equal(ownerRead.json().accessMode, "owner");
  } finally {
    await ownerApp.close();
  }

  const deniedStub = privateResourcePool({ ownerId: OTHER_OWNER, orgMember: true, grantMatch: false });
  const deniedApp = await appFor(deniedStub.pool);
  try {
    const deniedRead = await deniedApp.inject({
      method: "GET",
      url: `/private-resources/${deniedStub.RESOURCE_ID}?organizationId=${ORG_ID}&purpose=Wrong%20purpose`,
      headers: { cookie: "fc_session=valid-session-token" }
    });
    assert.equal(deniedRead.statusCode, 403);
    assert.equal(deniedStub.statements.some(x => x.sql.includes("private_resource.access_denied")), true);
  } finally {
    await deniedApp.close();
  }

  const grantedStub = privateResourcePool({ ownerId: OTHER_OWNER, orgMember: true, grantMatch: true });
  const grantedApp = await appFor(grantedStub.pool);
  try {
    const grantedRead = await grantedApp.inject({
      method: "GET",
      url: `/private-resources/${grantedStub.RESOURCE_ID}?organizationId=${ORG_ID}&purpose=Consider%20for%20vacancy`,
      headers: { cookie: "fc_session=valid-session-token" }
    });
    assert.equal(grantedRead.statusCode, 200);
    assert.equal(grantedRead.json().accessMode, "granted_organization");
    assert.equal(grantedStub.statements.some(x => x.sql.includes("private_resource.accessed")), true);
  } finally {
    await grantedApp.close();
  }
});

test("activity history requires authentication and scopes audit records strictly to the caller", async () => {
  const unauthStub = makePool(false);
  const unauthApp = await appFor(unauthStub.pool);
  try {
    const unauthRes = await unauthApp.inject({ method: "GET", url: "/activity-history" });
    assert.equal(unauthRes.statusCode, 401);
  } finally {
    await unauthApp.close();
  }

  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const pool = {
    query: async (sql: string) => sql.includes("FROM auth_sessions s")
      ? { rows: [{ id: USER_ID, email: "member@example.com", display_name: "Member", role: null }], rowCount: 1 }
      : { rows: [], rowCount: 1 },
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes("FROM audit_events")) {
          return {
            rows: [{
              id: "80000000-0000-4000-8000-000000000001",
              action: "private_resource.created",
              target_type: "private_resource",
              target_id: "70000000-0000-4000-8000-000000000001",
              outcome: "success",
              metadata: {},
              created_at: "2026-11-29T12:00:00Z"
            }],
            rowCount: 1
          };
        }
        return { rows: [], rowCount: 1 };
      },
      release: () => undefined
    })
  } as unknown as Pool;
  const app = await appFor(pool);
  try {
    const res = await app.inject({
      method: "GET",
      url: "/activity-history",
      headers: { cookie: "fc_session=valid-session-token" }
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().events.length, 1);
    const auditQuery = queries.find(q => q.sql.includes("FROM audit_events"));
    assert.ok(auditQuery);
    assert.deepEqual(auditQuery?.params, [USER_ID]);
    assert.match(auditQuery!.sql, /action NOT LIKE 'owner\.%'/);
  } finally {
    await app.close();
  }
});
