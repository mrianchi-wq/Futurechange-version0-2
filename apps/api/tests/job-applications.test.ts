import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import type { Pool, PoolClient } from "pg";
import { JOB_AGENT_CONSENT_VERSION, registerJobApplicationRoutes } from "../src/job-applications.js";

const USER_ID = "00000000-0000-4000-8000-000000000001";
const PERMISSION_ID = "10000000-0000-4000-8000-000000000001";

function fixture(options: { authenticated?: boolean; permissionFound?: boolean } = {}) {
  const statements: Array<{ sql: string; params?: unknown[] }> = [];
  const pool = {
    query: async (sql: string) => {
      if (sql.includes("FROM auth_sessions s")) {
        return options.authenticated === false
          ? { rows: [], rowCount: 0 }
          : { rows: [{ id: USER_ID, email: "person@example.com", display_name: "Person", role: null }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        statements.push({ sql, params });
        if (sql.includes("SELECT id FROM job_application_records")) {
          // No matching row means this application does not belong to the authenticated applicant.
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("INSERT INTO applicant_automation_permissions")) {
          return { rows: [{
            id: PERMISSION_ID, status: "active", consent_version: JOB_AGENT_CONSENT_VERSION,
            max_applications_per_day: 3, max_applications_per_week: 10
          }], rowCount: 1 };
        }
        if (sql.includes("UPDATE applicant_automation_permissions")) {
          return options.permissionFound === false
            ? { rows: [], rowCount: 0 }
            : { rows: [{ id: PERMISSION_ID, status: sql.includes("status = 'paused'") ? "paused" : "revoked" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
      release: () => undefined
    })
  } as unknown as Pool;
  return { pool, statements };
}

async function appFor(pool: Pool) {
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerJobApplicationRoutes(app, pool);
  return app;
}

const permissionPayload = {
  consentVersion: JOB_AGENT_CONSENT_VERSION,
  consentConfirmed: true,
  scope: {
    jobTitles: ["Recruitment Coordinator"],
    keywords: ["recruitment", "HR"],
    locations: ["Remote"],
    workModes: ["remote"],
    employmentTypes: ["full-time"],
    excludedEmployers: [],
    approvedSources: ["partner-board"],
    approvedProfileVersion: "profile-v3"
  },
  maxApplicationsPerDay: 3,
  maxApplicationsPerWeek: 10
};

test("applicant must be authenticated to grant automation permission", async () => {
  const stub = fixture({ authenticated: false });
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({ method: "POST", url: "/job-applications/automation-permissions", payload: permissionPayload });
    assert.equal(response.statusCode, 401);
    assert.equal(stub.statements.length, 0);
  } finally { await app.close(); }
});

test("advance permission requires explicit current consent and bounded scope", async () => {
  const stub = fixture();
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "POST",
      url: "/job-applications/automation-permissions",
      headers: { cookie: "fc_session=valid-session" },
      payload: permissionPayload
    });
    assert.equal(response.statusCode, 201);
    const insert = stub.statements.find(x => x.sql.includes("INSERT INTO applicant_automation_permissions"));
    assert.ok(insert);
    assert.equal(insert?.params?.[0], USER_ID, "applicant ownership must come from the verified session");
    assert.equal(insert?.params?.[1], JOB_AGENT_CONSENT_VERSION);
    assert.deepEqual(JSON.parse(String(insert?.params?.[2])), permissionPayload.scope);
    assert.ok(stub.statements.some(x => x.sql.includes("job_agent.permission.granted")));
  } finally { await app.close(); }
});

test("permission rejects daily limits greater than weekly limits", async () => {
  const stub = fixture();
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "POST",
      url: "/job-applications/automation-permissions",
      headers: { cookie: "fc_session=valid-session" },
      payload: { ...permissionPayload, maxApplicationsPerDay: 11, maxApplicationsPerWeek: 10 }
    });
    assert.equal(response.statusCode, 400);
    assert.equal(stub.statements.some(x => x.sql.includes("INSERT INTO applicant_automation_permissions")), false);
  } finally { await app.close(); }
});

test("permission pause and revoke are scoped to the authenticated applicant", async () => {
  const stub = fixture();
  const app = await appFor(stub.pool);
  try {
    const pause = await app.inject({
      method: "POST",
      url: `/job-applications/automation-permissions/${PERMISSION_ID}/pause`,
      headers: { cookie: "fc_session=valid-session" }
    });
    const revoke = await app.inject({
      method: "POST",
      url: `/job-applications/automation-permissions/${PERMISSION_ID}/revoke`,
      headers: { cookie: "fc_session=valid-session" }
    });
    assert.equal(pause.statusCode, 200);
    assert.equal(revoke.statusCode, 200);
    const updates = stub.statements.filter(x => x.sql.includes("UPDATE applicant_automation_permissions"));
    assert.equal(updates.length, 2);
    for (const update of updates) assert.deepEqual(update.params, [PERMISSION_ID, USER_ID]);
    assert.ok(stub.statements.some(x => x.sql.includes("job_agent.permission.paused")));
    assert.ok(stub.statements.some(x => x.sql.includes("job_agent.permission.revoked")));
  } finally { await app.close(); }
});

test("applicant cannot pause another account's permission", async () => {
  const stub = fixture({ permissionFound: false });
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "POST",
      url: `/job-applications/automation-permissions/${PERMISSION_ID}/pause`,
      headers: { cookie: "fc_session=valid-session" }
    });
    assert.equal(response.statusCode, 404);
    const update = stub.statements.find(x => x.sql.includes("UPDATE applicant_automation_permissions"));
    assert.deepEqual(update?.params, [PERMISSION_ID, USER_ID]);
  } finally { await app.close(); }
});

test("granting a fresh permission expires stale active permissions first", async () => {
  const stub = fixture();
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "POST",
      url: "/job-applications/automation-permissions",
      headers: { cookie: "fc_session=valid-session" },
      payload: permissionPayload
    });
    assert.equal(response.statusCode, 201);
    const expireIndex = stub.statements.findIndex(x => x.sql.includes("SET status = 'expired'"));
    const insertIndex = stub.statements.findIndex(x => x.sql.includes("INSERT INTO applicant_automation_permissions"));
    assert.ok(expireIndex >= 0);
    assert.ok(insertIndex > expireIndex, "stale active permission must be expired before the new active permission is inserted");
  } finally { await app.close(); }
});

test("application history is available only to an authenticated applicant", async () => {
  const unauthenticated = fixture({ authenticated: false });
  const deniedApp = await appFor(unauthenticated.pool);
  try {
    const denied = await deniedApp.inject({ method: "GET", url: "/job-applications" });
    assert.equal(denied.statusCode, 401);
  } finally { await deniedApp.close(); }

  const authenticated = fixture();
  const app = await appFor(authenticated.pool);
  try {
    const response = await app.inject({
      method: "GET",
      url: "/job-applications",
      headers: { cookie: "fc_session=valid-session" }
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().applications, []);
    const query = authenticated.statements.find(x => x.sql.includes("FROM job_application_records"));
    assert.ok(query);
    assert.equal(query?.params?.[0], USER_ID, "history must be scoped to the authenticated applicant");
  } finally { await app.close(); }
});

test("application event history does not reveal another applicant's application", async () => {
  const stub = fixture();
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "GET",
      url: `/job-applications/${PERMISSION_ID}/events`,
      headers: { cookie: "fc_session=valid-session" }
    });
    assert.equal(response.statusCode, 404);
    const ownershipCheck = stub.statements.find(x => x.sql.includes("SELECT id FROM job_application_records"));
    assert.deepEqual(ownershipCheck?.params, [PERMISSION_ID, USER_ID]);
  } finally { await app.close(); }
});

test("job matching requires an authenticated applicant and active permission", async () => {
  const unauthenticated = fixture({ authenticated: false });
  const deniedApp = await appFor(unauthenticated.pool);
  try {
    const denied = await deniedApp.inject({ method: "GET", url: "/job-applications/matches" });
    assert.equal(denied.statusCode, 401);
  } finally { await deniedApp.close(); }

  const authenticated = fixture();
  const app = await appFor(authenticated.pool);
  try {
    const response = await app.inject({
      method: "GET",
      url: "/job-applications/matches",
      headers: { cookie: "fc_session=valid-session" }
    });
    assert.equal(response.statusCode, 409);
    assert.match(response.json().error, /active advance-application permission/i);
  } finally { await app.close(); }
});

test("GET /job-applications/automation-permissions is read-only and performs no UPDATEs", async () => {
  const stub = fixture();
  const app = await appFor(stub.pool);
  try {
    const response = await app.inject({
      method: "GET",
      url: "/job-applications/automation-permissions",
      headers: { cookie: "fc_session=valid-session" }
    });
    assert.equal(response.statusCode, 200);
    assert.equal(stub.statements.some(s => s.sql.includes("UPDATE applicant_automation_permissions")), false);
  } finally { await app.close(); }
});
