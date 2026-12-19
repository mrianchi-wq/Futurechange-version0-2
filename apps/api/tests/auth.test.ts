import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import argon2 from "argon2";
import type { Pool } from "pg";
import { consumeOwnerActionGrant, isValidOwnerSecurityPin, registerAuthRoutes } from "../src/auth.js";

const hashOptions = {
  type: argon2.argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1
};

async function buildApp(account: Record<string, unknown> | null) {
  const statements: Array<{ sql: string; params?: unknown[] }> = [];
  const poolStub = {
    query: async (sql: string, params?: unknown[]) => {
      statements.push({ sql, params });
      if (sql.includes("FROM app_users u") && sql.includes("JOIN user_credentials")) {
        return { rows: account ? [account] : [], rowCount: account ? 1 : 0 };
      }
      return { rows: [], rowCount: 1 };
    }
  } as unknown as Pool;

  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);
  return { app, statements };
}

test("unknown-account login performs dummy verification and returns generic failure", async () => {
  const { app, statements } = await buildApp(null);
  try {
    const response = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "unknown@example.com", password: "long-enough-password" }
    });

    assert.equal(response.statusCode, 401);
    assert.deepEqual(response.json(), { error: "Invalid email or password." });
    const audit = statements.find(({ sql }) => sql.includes("auth.login.failed"));
    assert.ok(audit, "unknown-account failure should be audited");
    assert.equal(audit?.params, undefined, "submitted email must not be stored in the audit event");
  } finally {
    await app.close();
  }
});

test("incorrect password increments a rolling counter and applies the lockout threshold", async () => {
  const passwordHash = await argon2.hash("a-different-correct-password", hashOptions);
  const account = {
    id: "00000000-0000-4000-8000-000000000001",
    email: "member@example.com",
    display_name: "Member",
    password_hash: passwordHash,
    failed_login_count: 9,
    role: null
  };
  const { app, statements } = await buildApp(account);
  try {
    const response = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: account.email, password: "incorrect-password-value" }
    });

    assert.equal(response.statusCode, 401);
    const counterUpdate = statements.find(({ sql }) => sql.includes("UPDATE user_credentials"));
    assert.ok(counterUpdate, "failed login should update the counter");
    assert.match(counterUpdate!.sql, /updated_at < now\(\) - interval '15 minutes'/);
    assert.match(counterUpdate!.sql, /locked_until = CASE/);
    assert.match(counterUpdate!.sql, />=\s*10/);
    assert.match(counterUpdate!.sql, /interval '15 minutes'/);
  } finally {
    await app.close();
  }
});


test("Master Owner Security PIN accepts only 6 to 12 decimal digits", () => {
  assert.equal(isValidOwnerSecurityPin("123456"), true);
  assert.equal(isValidOwnerSecurityPin("012345678901"), true);
  assert.equal(isValidOwnerSecurityPin("12345"), false);
  assert.equal(isValidOwnerSecurityPin("1234567890123"), false);
  assert.equal(isValidOwnerSecurityPin("12a456"), false);
  assert.equal(isValidOwnerSecurityPin("123 56"), false);
  assert.equal(isValidOwnerSecurityPin(""), false);
});


test("Owner action grant is bound to its scope and consumed once", async () => {
  let consumed = false;
  const grantParams: unknown[][] = [];
  const query = async (sql: string, params?: unknown[]) => {
    if (sql.includes("FROM auth_sessions s")) {
      return { rows: [{ id: "owner-1", email: "owner@example.com", display_name: "Owner", role: "master_owner" }], rowCount: 1 };
    }
    if (sql.includes("SELECT id FROM auth_sessions")) return { rows: [{ id: "session-1" }], rowCount: 1 };
    if (sql.includes("UPDATE owner_action_grants")) {
      grantParams.push(params ?? []);
      if (consumed) return { rows: [], rowCount: 0 };
      consumed = true;
      return { rows: [{ id: "grant-1" }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  const poolStub = {
    query,
    connect: async () => ({ query, release: () => undefined })
  } as unknown as Pool;
  const request = {
    headers: { cookie: "fc_session=session-token; fc_owner_action=one-time-token" }
  } as unknown as import("fastify").FastifyRequest;
  const reply = { header: () => undefined } as unknown as import("fastify").FastifyReply;

  assert.equal(await consumeOwnerActionGrant(poolStub, request, reply, "platform.settings.manage"), true);
  assert.equal(await consumeOwnerActionGrant(poolStub, request, reply, "platform.settings.manage"), false);
  assert.equal(grantParams.length, 2);
  assert.equal(grantParams[0][3], "platform.settings.manage");
  assert.equal(typeof grantParams[0][1], "string", "grant must be bound to the active session digest");
});

test("Owner action grant cannot be consumed for a different scope", async () => {
  const query = async (sql: string) => {
    if (sql.includes("FROM auth_sessions s")) {
      return { rows: [{ id: "owner-1", email: "owner@example.com", display_name: "Owner", role: "master_owner" }], rowCount: 1 };
    }
    if (sql.includes("SELECT id FROM auth_sessions")) return { rows: [{ id: "session-1" }], rowCount: 1 };
    if (sql.includes("UPDATE owner_action_grants")) return { rows: [], rowCount: 0 };
    return { rows: [], rowCount: 1 };
  };
  const poolStub = {
    query,
    connect: async () => ({ query, release: () => undefined })
  } as unknown as Pool;
  const request = {
    headers: { cookie: "fc_session=session-token; fc_owner_action=one-time-token" }
  } as unknown as import("fastify").FastifyRequest;
  const reply = { header: () => undefined } as unknown as import("fastify").FastifyReply;

  assert.equal(await consumeOwnerActionGrant(poolStub, request, reply, "billing.manage"), false);
});


test("successful Owner PIN verification issues only a hashed, scoped, session-bound grant", async () => {
  const pinHash = await argon2.hash("246810", hashOptions);
  const statements: Array<{ sql: string; params?: unknown[] }> = [];
  const owner = {
    id: "00000000-0000-4000-8000-000000000001",
    email: "owner@example.com",
    display_name: "Owner",
    role: "master_owner"
  };
  const poolQuery = async (sql: string, params?: unknown[]) => {
    statements.push({ sql, params });
    if (sql.includes("FROM auth_sessions s")) return { rows: [owner], rowCount: 1 };
    if (sql.includes("SELECT pin_hash, failed_attempts, locked_until")) {
      return { rows: [{ pin_hash: pinHash, failed_attempts: 0, locked_until: null }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  const poolStub = {
    query: poolQuery,
    connect: async () => ({ query: poolQuery, release: () => undefined })
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    const response = await app.inject({
      method: "POST",
      url: "/auth/owner/security-pin/verify",
      headers: { cookie: "fc_session=active-session-token" },
      payload: { pin: "246810", scope: "platform.settings.manage" }
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), {
      verified: true,
      scope: "platform.settings.manage",
      expiresInSeconds: 300
    });
    const cookie = response.headers["set-cookie"];
    assert.ok(String(cookie).includes("fc_owner_action="));
    assert.ok(String(cookie).includes("HttpOnly"));
    assert.ok(String(cookie).includes("Max-Age=300"));
    assert.ok(statements.some(({ sql }) =>
      sql.includes("DELETE FROM owner_action_grants") && sql.includes("session_token_hash")
    ), "a new PIN verification replaces any outstanding grant for this session");
    const grantInsert = statements.find(({ sql }) => sql.includes("INSERT INTO owner_action_grants"));
    assert.ok(grantInsert);
    assert.equal(grantInsert?.params?.[3], "platform.settings.manage");
    assert.match(String(grantInsert?.params?.[1]), /^[a-f0-9]{64}$/);
    assert.match(String(grantInsert?.params?.[2]), /^[a-f0-9]{64}$/);
    assert.equal(response.body.includes(String(grantInsert?.params?.[2])), false);
  } finally {
    await app.close();
  }
});


test("ordinary user cannot access Master Owner PIN status or verification", async () => {
  const statements: string[] = [];
  const poolStub = {
    query: async (sql: string) => {
      statements.push(sql);
      if (sql.includes("FROM auth_sessions s")) {
        return { rows: [{
          id: "00000000-0000-4000-8000-000000000002",
          email: "member@example.com",
          display_name: "Member",
          role: null
        }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    const status = await app.inject({
      method: "GET",
      url: "/auth/owner/security-pin/status",
      headers: { cookie: "fc_session=member-session" }
    });
    const verify = await app.inject({
      method: "POST",
      url: "/auth/owner/security-pin/verify",
      headers: { cookie: "fc_session=member-session" },
      payload: { pin: "246810", scope: "platform.settings.manage" }
    });
    assert.equal(status.statusCode, 403);
    assert.equal(verify.statusCode, 403);
    assert.equal(statements.some(sql => sql.includes("owner_security_credentials")), false);
  } finally {
    await app.close();
  }
});


test("Owner PIN setup stores only an Argon2id hash and never persists the submitted password", async () => {
  const ownerPassword = "owner-password-used-only-for-this-test";
  const pin = "864209";
  const passwordHash = await argon2.hash(ownerPassword, hashOptions);
  const storedValues: unknown[][] = [];
  const poolQuery = async (sql: string, params?: unknown[]) => {
    if (sql.includes("FROM auth_sessions s")) {
      return { rows: [{
        id: "00000000-0000-4000-8000-000000000001",
        email: "owner@example.com",
        display_name: "Owner",
        role: "master_owner"
      }], rowCount: 1 };
    }
    if (sql.includes("SELECT password_hash FROM user_credentials")) {
      return { rows: [{ password_hash: passwordHash }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  const clientQuery = async (sql: string, params?: unknown[]) => {
    if (sql.includes("INSERT INTO owner_security_credentials")) {
      storedValues.push(params ?? []);
      return { rows: [{ user_id: "00000000-0000-4000-8000-000000000001" }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  const poolStub = {
    query: poolQuery,
    connect: async () => ({ query: clientQuery, release: () => undefined })
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    const response = await app.inject({
      method: "POST",
      url: "/auth/owner/security-pin/setup",
      headers: { cookie: "fc_session=active-session-token" },
      payload: { pin, confirmPin: pin, password: ownerPassword }
    });
    assert.equal(response.statusCode, 201);
    assert.deepEqual(response.json(), { configured: true });
    assert.equal(storedValues.length, 1);
    const persistedPinHash = String(storedValues[0][1]);
    assert.notEqual(persistedPinHash, pin);
    assert.equal(persistedPinHash.startsWith("$argon2id$"), true);
    assert.equal(await argon2.verify(persistedPinHash, pin), true);
    assert.equal(JSON.stringify(storedValues).includes(ownerPassword), false);
    assert.equal(JSON.stringify(storedValues).includes(pin), false);
  } finally {
    await app.close();
  }
});


test("Owner action grant is rejected when the underlying login session is revoked or expired", async () => {
  const statements: string[] = [];
  const poolQuery = async (sql: string) => {
    statements.push(sql);
    if (sql.includes("FROM auth_sessions s")) {
      return { rows: [{
        id: "owner-1",
        email: "owner@example.com",
        display_name: "Owner",
        role: "master_owner"
      }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  const clientQuery = async (sql: string) => {
    statements.push(sql);
    if (sql.includes("SELECT id FROM auth_sessions")) {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 1 };
  };
  const poolStub = {
    query: poolQuery,
    connect: async () => ({ query: clientQuery, release: () => undefined })
  } as unknown as Pool;
  const request = {
    headers: { cookie: "fc_session=revoked-session; fc_owner_action=one-time-token" }
  } as unknown as import("fastify").FastifyRequest;
  const reply = { header: () => undefined } as unknown as import("fastify").FastifyReply;

  assert.equal(await consumeOwnerActionGrant(poolStub, request, reply, "platform.settings.manage"), false);
  assert.equal(statements.some(sql => sql.includes("UPDATE owner_action_grants")), false);
  assert.ok(statements.some(sql => sql.includes("ROLLBACK")));
});

test("ordinary users cannot consume Master Owner action grants", async () => {
  let connected = false;
  const poolStub = {
    query: async (sql: string) => {
      if (sql.includes("FROM auth_sessions s")) {
        return { rows: [{
          id: "member-1",
          email: "member@example.com",
          display_name: "Member",
          role: null
        }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    connect: async () => {
      connected = true;
      throw new Error("ordinary users must not reach grant storage");
    }
  } as unknown as Pool;
  const request = {
    headers: { cookie: "fc_session=member-session; fc_owner_action=one-time-token" }
  } as unknown as import("fastify").FastifyRequest;
  const reply = { header: () => undefined } as unknown as import("fastify").FastifyReply;

  assert.equal(await consumeOwnerActionGrant(poolStub, request, reply, "platform.settings.manage"), false);
  assert.equal(connected, false);
});


test("Master Owner PIN change requires a scoped PIN grant and password reauthentication", async () => {
  const ownerPassword = "owner-password-for-pin-rotation-test";
  const newPin = "753159";
  const passwordHash = await argon2.hash(ownerPassword, hashOptions);
  const writes: Array<{ sql: string; params?: unknown[] }> = [];
  const poolQuery = async (sql: string, params?: unknown[]) => {
    if (sql.includes("FROM auth_sessions s")) {
      return { rows: [{
        id: "00000000-0000-4000-8000-000000000001",
        email: "owner@example.com", display_name: "Owner", role: "master_owner"
      }], rowCount: 1 };
    }
    if (sql.includes("SELECT password_hash FROM user_credentials")) {
      return { rows: [{ password_hash: passwordHash }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  const clientQuery = async (sql: string, params?: unknown[]) => {
    writes.push({ sql, params });
    if (sql.includes("SELECT id FROM auth_sessions")) {
      return { rows: [{ id: "session-1" }], rowCount: 1 };
    }
    if (sql.includes("UPDATE owner_action_grants")) {
      return { rows: [{ id: "grant-1" }], rowCount: 1 };
    }
    if (sql.includes("UPDATE owner_security_credentials")) {
      return { rows: [{ user_id: "00000000-0000-4000-8000-000000000001" }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  const poolStub = {
    query: poolQuery,
    connect: async () => ({ query: clientQuery, release: () => undefined })
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    const response = await app.inject({
      method: "POST",
      url: "/auth/owner/security-pin/change",
      headers: { cookie: "fc_session=active-owner-session; fc_owner_action=single-use-grant" },
      payload: { pin: newPin, confirmPin: newPin, password: ownerPassword }
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { changed: true });
    const update = writes.find(item => item.sql.includes("UPDATE owner_security_credentials"));
    assert.ok(update);
    const storedHash = String(update?.params?.[1]);
    assert.ok(storedHash.startsWith("$argon2id$"));
    assert.equal(await argon2.verify(storedHash, newPin), true);
    assert.equal(JSON.stringify(writes).includes(ownerPassword), false);
    assert.ok(writes.some(item => item.sql.includes("DELETE FROM owner_action_grants")));
  } finally {
    await app.close();
  }
});


test("Owner security session inventory is restricted to Master Owner accounts", async () => {
  const poolStub = {
    query: async (sql: string) => {
      if (sql.includes("FROM auth_sessions s")) {
        return { rows: [{
          id: "member-1", email: "member@example.com",
          display_name: "Member", role: null
        }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);
  try {
    const response = await app.inject({
      method: "GET", url: "/auth/owner/security/sessions",
      headers: { cookie: "fc_session=member-session" }
    });
    assert.equal(response.statusCode, 403);
  } finally {
    await app.close();
  }
});

test("Owner session revocation cannot proceed without a fresh security grant", async () => {
  const owner = {
    id: "00000000-0000-4000-8000-000000000001",
    email: "owner@example.com", display_name: "Owner", role: "master_owner"
  };
  const poolQuery = async (sql: string) => {
    if (sql.includes("FROM auth_sessions s")) return { rows: [owner], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  };
  const clientQuery = async (sql: string) => {
    if (sql.includes("SELECT id FROM auth_sessions")) return { rows: [{ id: "session-1" }], rowCount: 1 };
    if (sql.includes("UPDATE owner_action_grants")) return { rows: [], rowCount: 0 };
    if (sql.includes("SELECT token_hash FROM auth_sessions")) {
      throw new Error("session revocation must not run without a grant");
    }
    return { rows: [], rowCount: 1 };
  };
  const poolStub = {
    query: poolQuery,
    connect: async () => ({ query: clientQuery, release: () => undefined })
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);
  try {
    const response = await app.inject({
      method: "POST",
      url: "/auth/owner/security/sessions/00000000-0000-4000-8000-000000000002/revoke",
      headers: { cookie: "fc_session=active-owner-session; fc_owner_action=missing-grant" },
      payload: {}
    });
    assert.equal(response.statusCode, 403);
    assert.match(response.json().error, /Security PIN/);
  } finally {
    await app.close();
  }
});


test("login enforces an active account lockout and records the denial", async () => {
  const passwordHash = await argon2.hash("correct-password-for-locked-account", hashOptions);
  const account = {
    id: "00000000-0000-4000-8000-000000000009",
    email: "locked@example.com",
    display_name: "Locked",
    password_hash: passwordHash,
    failed_login_count: 10,
    locked_until: new Date(Date.now() + 60_000),
    role: null
  };
  const { app, statements } = await buildApp(account);
  try {
    const response = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: account.email, password: "correct-password-for-locked-account" }
    });
    assert.equal(response.statusCode, 401);
    assert.deepEqual(response.json(), { error: "Invalid email or password." });
    assert.ok(statements.some(({ sql }) => sql.includes("auth.login.locked")));
    assert.equal(statements.some(({ sql }) => sql.includes("INSERT INTO auth_sessions")), false);
  } finally {
    await app.close();
  }
});

test("sensitive Owner credential mutations reject requests without a fresh Security PIN grant", async () => {
  const statements: string[] = [];
  const owner = {
    id: "00000000-0000-4000-8000-000000000001",
    email: "owner@example.com",
    display_name: "Owner",
    role: "master_owner"
  };
  const poolStub = {
    query: async (sql: string) => {
      statements.push(sql);
      if (sql.includes("FROM auth_sessions s")) return { rows: [owner], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    }
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  const cases = [
    {
      url: "/auth/owner/security-pin/change",
      payload: { pin: "123456", confirmPin: "123456", password: "owner-password-long-enough" }
    },
    {
      url: "/auth/owner/password/change",
      payload: {
        currentPassword: "owner-password-long-enough",
        newPassword: "new-owner-password-long-enough",
        confirmPassword: "new-owner-password-long-enough"
      }
    },
    {
      url: "/auth/owner/recovery-codes/regenerate",
      payload: { currentPassword: "owner-password-long-enough" }
    }
  ];

  try {
    for (const item of cases) {
      const response = await app.inject({
        method: "POST",
        url: item.url,
        headers: { cookie: "fc_session=active-owner-session" },
        payload: item.payload
      });
      assert.equal(response.statusCode, 403, item.url + " must require a PIN grant");
      assert.match(response.json().error, /Security PIN/, item.url + " should explain the step-up requirement");
    }

    assert.equal(
      statements.some(sql =>
        sql.includes("UPDATE user_credentials") ||
        sql.includes("UPDATE owner_security_credentials") ||
        sql.includes("INSERT INTO owner_password_recovery_codes")
      ),
      false,
      "credential and recovery-code mutations must not run when PIN authorization is missing"
    );
  } finally {
    await app.close();
  }
});

test("Master Owner password change consumes a PIN grant and revokes previous sessions", async () => {
  const ownerId = "00000000-0000-4000-8000-000000000001";
  const currentPassword = "current-owner-password-for-test";
  const newPassword = "replacement-owner-password-for-test";
  const currentHash = await argon2.hash(currentPassword, hashOptions);
  const writes: Array<{ sql: string; params?: unknown[] }> = [];
  const owner = { id: ownerId, email: "owner@example.com", display_name: "Owner", role: "master_owner" };
  const poolQuery = async (sql: string) => {
    if (sql.includes("FROM auth_sessions s")) return { rows: [owner], rowCount: 1 };
    if (sql.includes("SELECT password_hash FROM user_credentials")) {
      return { rows: [{ password_hash: currentHash }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  const clientQuery = async (sql: string, params?: unknown[]) => {
    writes.push({ sql, params });
    if (sql.includes("SELECT id FROM auth_sessions")) return { rows: [{ id: "session-1" }], rowCount: 1 };
    if (sql.includes("UPDATE owner_action_grants")) return { rows: [{ id: "grant-1" }], rowCount: 1 };
    if (sql.includes("UPDATE user_credentials")) return { rows: [{ user_id: ownerId }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  };
  const poolStub = {
    query: poolQuery,
    connect: async () => ({ query: clientQuery, release: () => undefined })
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    const response = await app.inject({
      method: "POST",
      url: "/auth/owner/password/change",
      headers: { cookie: "fc_session=active-owner-session; fc_owner_action=password-change-grant" },
      payload: { currentPassword, newPassword, confirmPassword: newPassword }
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { changed: true, sessionsRevoked: true });
    const passwordUpdate = writes.find(item => item.sql.includes("UPDATE user_credentials"));
    assert.ok(passwordUpdate);
    const storedHash = String(passwordUpdate?.params?.[1]);
    assert.ok(storedHash.startsWith("$argon2id$"));
    assert.equal(await argon2.verify(storedHash, newPassword), true);
    assert.equal(JSON.stringify(writes).includes(currentPassword), false);
    assert.equal(JSON.stringify(writes).includes(newPassword), false);
    assert.ok(writes.some(item => item.sql.includes("UPDATE auth_sessions SET revoked_at")));
    assert.ok(writes.some(item => item.sql.includes("INSERT INTO auth_sessions")));
    assert.ok(writes.some(item => item.sql.includes("DELETE FROM owner_action_grants")));
  } finally {
    await app.close();
  }
});


test("Owner recovery-code regeneration consumes a PIN grant and stores only digests", async () => {
  const ownerId = "00000000-0000-4000-8000-000000000001";
  const currentPassword = "owner-password-for-recovery-codes-test";
  const currentHash = await argon2.hash(currentPassword, hashOptions);
  const writes: Array<{ sql: string; params?: unknown[] }> = [];
  const storedHashes: string[] = [];
  const owner = { id: ownerId, email: "owner@example.com", display_name: "Owner", role: "master_owner" };
  const poolQuery = async (sql: string) => {
    if (sql.includes("FROM auth_sessions s")) return { rows: [owner], rowCount: 1 };
    if (sql.includes("SELECT password_hash FROM user_credentials")) {
      return { rows: [{ password_hash: currentHash }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  const clientQuery = async (sql: string, params?: unknown[]) => {
    writes.push({ sql, params });
    if (sql.includes("SELECT id FROM auth_sessions")) return { rows: [{ id: "session-1" }], rowCount: 1 };
    if (sql.includes("UPDATE owner_action_grants")) return { rows: [{ id: "grant-1" }], rowCount: 1 };
    if (sql.includes("INSERT INTO owner_password_recovery_codes")) storedHashes.push(String(params?.[1]));
    return { rows: [], rowCount: 1 };
  };
  const poolStub = {
    query: poolQuery,
    connect: async () => ({ query: clientQuery, release: () => undefined })
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    const response = await app.inject({
      method: "POST",
      url: "/auth/owner/recovery-codes/regenerate",
      headers: { cookie: "fc_session=active-owner-session; fc_owner_action=recovery-code-grant" },
      payload: { currentPassword }
    });
    assert.equal(response.statusCode, 200);
    const codes = response.json().recoveryCodes as string[];
    assert.equal(codes.length, 10);
    assert.equal(storedHashes.length, 10);
    const expectedHashes = codes.map(code => createHash("sha256").update(code, "utf8").digest("hex"));
    assert.deepEqual(storedHashes, expectedHashes);
    assert.equal(JSON.stringify(writes).includes(currentPassword), false);
    assert.equal(expectedHashes.some(hash => codes.includes(hash)), false);
    assert.ok(writes.some(item => item.sql.includes("DELETE FROM owner_password_recovery_codes")));
  } finally {
    await app.close();
  }
});

test("a concurrent failed-login lockout blocks session creation after a valid password check", async () => {
  const password = "correct-password-for-login-race-test";
  const passwordHash = await argon2.hash(password, hashOptions);
  const account = {
    id: "00000000-0000-4000-8000-000000000011",
    email: "racing-owner@example.com",
    display_name: "Racing account",
    password_hash: passwordHash,
    failed_login_count: 9,
    locked_until: null,
    role: null
  };
  const statements: string[] = [];
  let sessionsCreated = 0;
  const poolStub = {
    query: async (sql: string) => {
      statements.push(sql);
      if (sql.includes("FROM app_users u") && sql.includes("JOIN user_credentials")) {
        return { rows: [account], rowCount: 1 };
      }
      if (sql.includes("UPDATE user_credentials") && sql.includes("RETURNING user_id")) {
        // Simulate another request setting locked_until after this request's
        // initial account read but before it can issue a session.
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("INSERT INTO auth_sessions")) sessionsCreated += 1;
      return { rows: [], rowCount: 1 };
    }
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    const response = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: account.email, password }
    });
    assert.equal(response.statusCode, 401);
    assert.deepEqual(response.json(), { error: "Invalid email or password." });
    assert.equal(sessionsCreated, 0, "a stale unlocked account snapshot must not create a session");
    assert.ok(statements.some(sql => sql.includes("auth.login.locked")));
    assert.ok(statements.some(sql => sql.includes("locked_until <= now()") && sql.includes("RETURNING user_id")));
  } finally {
    await app.close();
  }
});

test("Master Owner offline recovery code is consumed once and rejects replay", async () => {
  const ownerId = "00000000-0000-4000-8000-000000000001";
  const recoveryCode = "a".repeat(48);
  let consumed = false;
  let passwordUpdates = 0;
  let sessionsCreated = 0;
  const writes: string[] = [];
  const clientQuery = async (sql: string) => {
    writes.push(sql);
    if (sql.includes("SELECT rc.id, rc.user_id")) {
      return consumed
        ? { rows: [], rowCount: 0 }
        : { rows: [{ id: "recovery-code-1", user_id: ownerId }], rowCount: 1 };
    }
    if (sql.includes("UPDATE owner_password_recovery_codes SET used_at = now() WHERE id = $1")) {
      if (consumed) return { rows: [], rowCount: 0 };
      consumed = true;
      return { rows: [{ id: "recovery-code-1" }], rowCount: 1 };
    }
    if (sql.includes("UPDATE user_credentials")) passwordUpdates += 1;
    if (sql.includes("INSERT INTO auth_sessions")) sessionsCreated += 1;
    return { rows: [], rowCount: 1 };
  };
  const poolStub = {
    query: async () => ({ rows: [], rowCount: 1 }),
    connect: async () => ({ query: clientQuery, release: () => undefined })
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  const payload = {
    email: "owner@example.com",
    recoveryCode,
    newPassword: "recovered-owner-password-value",
    confirmPassword: "recovered-owner-password-value"
  };
  try {
    const first = await app.inject({ method: "POST", url: "/auth/owner/password/recover", payload });
    assert.equal(first.statusCode, 200);
    assert.deepEqual(first.json(), { recovered: true, sessionsRevoked: true });

    const replay = await app.inject({ method: "POST", url: "/auth/owner/password/recover", payload });
    assert.equal(replay.statusCode, 400);
    assert.deepEqual(replay.json(), { error: "Recovery could not be completed. Check the supplied details." });
    assert.equal(passwordUpdates, 1, "replayed recovery code must not change the password again");
    assert.equal(sessionsCreated, 1, "replayed recovery code must not create another session");
    assert.equal(writes.filter(sql => sql.includes("SELECT rc.id, rc.user_id")).length, 2);
  } finally {
    await app.close();
  }
});

test("Owner setup rejects short or mismatched setup tokens without creating an account", async () => {
  const prevToken = process.env.OWNER_SETUP_TOKEN;
  process.env.OWNER_SETUP_TOKEN = "x".repeat(40);
  let writes = 0;
  const poolStub = {
    query: async () => ({ rows: [], rowCount: 1 }),
    connect: async () => ({
      query: async () => { writes += 1; return { rows: [], rowCount: 1 }; },
      release: () => undefined
    })
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    const response = await app.inject({
      method: "POST",
      url: "/auth/owner/setup",
      payload: {
        email: "Owner@Example.com",
        password: "owner-chosen-strong-password",
        displayName: "Master Owner",
        setupToken: "y".repeat(32)
      }
    });
    assert.equal(response.statusCode, 403);
    assert.equal(writes, 0);
  } finally {
    if (prevToken === undefined) delete process.env.OWNER_SETUP_TOKEN;
    else process.env.OWNER_SETUP_TOKEN = prevToken;
    await app.close();
  }
});

test("PIN verification locks out concurrently and refuses grant issuance when locked", async () => {
  const pin = "246810";
  const pinHash = await argon2.hash(pin, hashOptions);
  const owner = {
    id: "00000000-0000-4000-8000-000000000001",
    email: "owner@example.com",
    display_name: "Owner",
    role: "master_owner"
  };
  const statements: string[] = [];
  const query = async (sql: string) => {
    statements.push(sql);
    if (sql.includes("FROM auth_sessions s")) return { rows: [owner], rowCount: 1 };
    if (sql.includes("SELECT pin_hash, failed_attempts, locked_until")) {
      return { rows: [{ pin_hash: pinHash, failed_attempts: 4, locked_until: null }], rowCount: 1 };
    }
    if (sql.includes("UPDATE owner_security_credentials") && sql.includes("RETURNING user_id")) {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 1 };
  };
  const poolStub = {
    query,
    connect: async () => ({ query, release: () => undefined })
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    const response = await app.inject({
      method: "POST",
      url: "/auth/owner/security-pin/verify",
      headers: { cookie: "fc_session=active-session" },
      payload: { pin, scope: "owner.security.manage" }
    });
    assert.equal(response.statusCode, 429);
    assert.equal(statements.some(sql => sql.includes("FOR UPDATE")), true);
    assert.equal(statements.some(sql => sql.includes("INSERT INTO owner_action_grants")), false);
  } finally {
    await app.close();
  }
});

test("Owner security audit uses POST and requires a valid PIN grant", async () => {
  const owner = {
    id: "00000000-0000-4000-8000-000000000001",
    email: "owner@example.com",
    display_name: "Owner",
    role: "master_owner"
  };
  const poolStub = {
    query: async (sql: string) => {
      if (sql.includes("FROM auth_sessions s")) return { rows: [owner], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
    connect: async () => ({
      query: async (sql: string) => {
        if (sql.includes("SELECT id FROM auth_sessions")) return { rows: [{ id: "s1" }], rowCount: 1 };
        if (sql.includes("UPDATE owner_action_grants")) return { rows: [], rowCount: 0 };
        return { rows: [], rowCount: 1 };
      },
      release: () => undefined
    })
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    const getResp = await app.inject({ method: "GET", url: "/auth/owner/security/audit" });
    assert.equal(getResp.statusCode, 404);
    const postDenied = await app.inject({
      method: "POST",
      url: "/auth/owner/security/audit",
      headers: { cookie: "fc_session=active-session" }
    });
    assert.equal(postDenied.statusCode, 403);
  } finally {
    await app.close();
  }
});

test("logout revokes current session, clears cookies, and scopes grant cleanup to current session", async () => {
  const owner = {
    id: "00000000-0000-4000-8000-000000000001",
    email: "owner@example.com",
    display_name: "Owner",
    role: "master_owner"
  };
  const writes: Array<{ sql: string; params?: unknown[] }> = [];
  const poolStub = {
    query: async (sql: string, params?: unknown[]) => {
      writes.push({ sql, params });
      if (sql.includes("FROM auth_sessions s")) return { rows: [owner], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    }
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    const response = await app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: { cookie: "fc_session=device-a-session" }
    });
    assert.equal(response.statusCode, 204);
    const grantDelete = writes.find(w => w.sql.includes("DELETE FROM owner_action_grants"));
    assert.ok(grantDelete);
    assert.match(grantDelete!.sql, /session_token_hash = \$2/);
    assert.ok(writes.some(w => w.sql.includes("auth.logout")));
  } finally {
    await app.close();
  }
});

test("recovery throttles after repeated denials while keeping responses generic", async () => {
  let matchedRecoveryQuery = false;
  const clientQuery = async (sql: string) => {
    if (sql.includes("FROM app_users u") && sql.includes("platform_roles pr")) {
      return { rows: [{ id: "owner-1" }], rowCount: 1 };
    }
    if (sql.includes("owner.password.recovery_denied")) {
      return { rows: [{ count: "10" }], rowCount: 1 };
    }
    if (sql.includes("SELECT rc.id, rc.user_id")) matchedRecoveryQuery = true;
    return { rows: [], rowCount: 1 };
  };
  const poolStub = {
    query: async () => ({ rows: [], rowCount: 1 }),
    connect: async () => ({ query: clientQuery, release: () => undefined })
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    const response = await app.inject({
      method: "POST",
      url: "/auth/owner/password/recover",
      payload: {
        email: "owner@example.com",
        recoveryCode: "b".repeat(48),
        newPassword: "new-recovered-password-123",
        confirmPassword: "new-recovered-password-123"
      }
    });
    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json(), { error: "Recovery could not be completed. Check the supplied details." });
    assert.equal(matchedRecoveryQuery, false);
  } finally {
    await app.close();
  }
});

test("account registration hashes password with Argon2id, creates personal workspace, and assigns no platform role", async () => {
  const writes: Array<{ sql: string; params?: unknown[] }> = [];
  const clientQuery = async (sql: string, params?: unknown[]) => {
    writes.push({ sql, params });
    if (sql.includes("SELECT 1 FROM app_users WHERE lower(email)")) return { rows: [], rowCount: 0 };
    if (sql.includes("INSERT INTO app_users")) return { rows: [{ id: "00000000-0000-4000-8000-000000000044" }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  };
  const poolStub = {
    query: async () => ({ rows: [], rowCount: 1 }),
    connect: async () => ({ query: clientQuery, release: () => undefined })
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    const rawPassword = "Candidate-Strong-Password!2026";
    const response = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: {
        email: "New.Talent@Example.com",
        displayName: "New Talent",
        password: rawPassword,
        confirmPassword: rawPassword,
        accountType: "individual"
      }
    });
    assert.equal(response.statusCode, 201);
    assert.equal(response.json().user.email, "new.talent@example.com");
    assert.equal(response.json().user.role, null);
    assert.ok(String(response.headers["set-cookie"]).includes("fc_session="));
    const credInsert = writes.find(w => w.sql.includes("INSERT INTO user_credentials"));
    assert.ok(credInsert);
    assert.ok(String(credInsert!.params?.[1]).startsWith("$argon2id$"));
    assert.equal(JSON.stringify(writes).includes(rawPassword), false);
    assert.equal(writes.some(w => w.sql.includes("INSERT INTO workspaces") && w.sql.includes("'personal'")), true);
    assert.equal(writes.some(w => w.sql.includes("platform_roles")), false);
  } finally {
    await app.close();
  }
});

test("account registration rejects duplicate email addresses case-insensitively", async () => {
  const clientQuery = async (sql: string) => {
    if (sql.includes("SELECT 1 FROM app_users WHERE lower(email)")) return { rows: [{ "?column?": 1 }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  };
  const poolStub = {
    query: async () => ({ rows: [], rowCount: 1 }),
    connect: async () => ({ query: clientQuery, release: () => undefined })
  } as unknown as Pool;
  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    const response = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: {
        email: "EXISTING@Example.com",
        displayName: "Existing User",
        password: "Candidate-Strong-Password!2026",
        confirmPassword: "Candidate-Strong-Password!2026"
      }
    });
    assert.equal(response.statusCode, 409);
  } finally {
    await app.close();
  }
});

function createSpyDeliveryProvider(options: { emailConfigured?: boolean; smsConfigured?: boolean } = {}) {
  const emailVerifications: Array<{ to: string; code: string; purpose: string }> = [];
  const emailNotices: Array<{ to: string; subject: string; eventSummary: string }> = [];
  const phoneOtps: Array<{ to: string; code: string; purpose: string }> = [];
  const phoneNotices: Array<{ to: string; message: string }> = [];

  const provider: import("../src/contact-delivery.js").ContactDeliveryProvider = {
    isEmailConfigured: () => options.emailConfigured ?? true,
    isSmsConfigured: () => options.smsConfigured ?? true,
    async sendEmailVerification(payload) {
      emailVerifications.push(payload);
    },
    async sendEmailSecurityNotice(payload) {
      emailNotices.push(payload);
    },
    async sendPhoneOtp(payload) {
      phoneOtps.push(payload);
    },
    async sendPhoneSecurityNotice(payload) {
      phoneNotices.push(payload);
    }
  };
  return { provider, emailVerifications, emailNotices, phoneOtps, phoneNotices };
}

test("ordinary /auth/login rejects Master Owner accounts while /auth/owner/login signs them in", async () => {
  const ownerPassword = "MasterOwner-Strong-Password!2026";
  const passwordHash = await argon2.hash(ownerPassword, hashOptions);
  const ownerAccount = {
    id: "00000000-0000-4000-8000-000000000001",
    email: "owner@example.com",
    display_name: "Master Owner",
    password_hash: passwordHash,
    failed_login_count: 0,
    locked_until: null,
    role: "master_owner"
  };
  const statements: Array<{ sql: string; params?: unknown[] }> = [];
  const poolStub = {
    query: async (sql: string, params?: unknown[]) => {
      statements.push({ sql, params });
      if (sql.includes("FROM app_users u") && sql.includes("JOIN user_credentials")) {
        return { rows: [ownerAccount], rowCount: 1 };
      }
      if (sql.includes("UPDATE user_credentials") && sql.includes("RETURNING user_id")) {
        return { rows: [{ user_id: ownerAccount.id }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }
  } as unknown as Pool;

  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    const genericLogin = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: ownerAccount.email, password: ownerPassword }
    });
    assert.equal(genericLogin.statusCode, 401);
    assert.deepEqual(genericLogin.json(), { error: "Invalid email or password." });
    assert.ok(statements.some(s => s.sql.includes("auth.login.owner_route_required")));

    const ownerLogin = await app.inject({
      method: "POST",
      url: "/auth/owner/login",
      payload: { email: "OWNER@EXAMPLE.COM", password: ownerPassword }
    });
    assert.equal(ownerLogin.statusCode, 200);
    assert.equal(ownerLogin.json().user.role, "master_owner");
    assert.ok(String(ownerLogin.headers["set-cookie"]).includes("fc_session="));
    assert.ok(statements.some(s => s.sql.includes("owner.login.succeeded")));
  } finally {
    await app.close();
  }
});

test("Master Owner enrollment verifies initial email OTP when configured and blocks duplicate enrollment", async () => {
  const prevToken = process.env.OWNER_SETUP_TOKEN;
  process.env.OWNER_SETUP_TOKEN = "z".repeat(40);
  const delivery = createSpyDeliveryProvider({ emailConfigured: true, smsConfigured: false });

  let ownerCreated = false;
  let storedChallengeHash = "";
  let challengeConsumed = false;
  let emailVerifiedOnInsert = false;
  let pinInserted = false;
  let recoveryCodeInserts = 0;

  const clientQuery = async (sql: string, params?: unknown[]) => {
    if (sql.includes("SELECT 1 FROM platform_roles WHERE role = 'master_owner'")) {
      return ownerCreated ? { rows: [{ "?column?": 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.includes("SELECT 1 FROM app_users WHERE lower(email)")) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("INSERT INTO owner_identity_challenges")) {
      storedChallengeHash = String(params?.[1] ?? "");
      challengeConsumed = false;
      return { rows: [{ id: "ch-enroll-1" }], rowCount: 1 };
    }
    if (sql.includes("FROM owner_identity_challenges") && sql.includes("owner_enrollment_email")) {
      return challengeConsumed
        ? { rows: [], rowCount: 0 }
        : {
            rows: [{ id: "ch-enroll-1", code_hash: storedChallengeHash, failed_attempts: 0, max_attempts: 5 }],
            rowCount: 1
          };
    }
    if (sql.includes("UPDATE owner_identity_challenges SET verified_at = now()")) {
      challengeConsumed = true;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO app_users")) {
      ownerCreated = true;
      emailVerifiedOnInsert = sql.includes("email_verified_at");
      return { rows: [{ id: "00000000-0000-4000-8000-000000000001" }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO owner_security_credentials")) {
      pinInserted = true;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO owner_password_recovery_codes")) {
      recoveryCodeInserts += 1;
      assert.match(String(params?.[1]), /^[a-f0-9]{64}$/);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  const poolStub = {
    query: async () => ({ rows: [], rowCount: 1 }),
    connect: async () => ({ query: clientQuery, release: () => undefined })
  } as unknown as Pool;

  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub, { contactDelivery: delivery.provider });

  try {
    const reqCode = await app.inject({
      method: "POST",
      url: "/auth/owner/enrollment/request-code",
      payload: { email: "Owner.Enroll@Example.com", setupToken: process.env.OWNER_SETUP_TOKEN }
    });
    assert.equal(reqCode.statusCode, 200);
    assert.equal(delivery.emailVerifications.length, 1);
    const otp = delivery.emailVerifications[0].code;
    assert.match(otp, /^\d{6}$/);
    assert.equal(reqCode.body.includes(otp), false, "plaintext OTP must never be returned in API response");

    const setupMissingCode = await app.inject({
      method: "POST",
      url: "/auth/owner/setup",
      payload: {
        email: "Owner.Enroll@Example.com",
        displayName: "Master Owner",
        password: "Owner-Enrollment-Password!2026",
        setupToken: process.env.OWNER_SETUP_TOKEN
      }
    });
    assert.equal(setupMissingCode.statusCode, 400);

    const setupOk = await app.inject({
      method: "POST",
      url: "/auth/owner/setup",
      payload: {
        email: "Owner.Enroll@Example.com",
        displayName: "Master Owner",
        password: "Owner-Enrollment-Password!2026",
        setupToken: process.env.OWNER_SETUP_TOKEN,
        initialPin: "246810",
        confirmInitialPin: "246810",
        emailVerificationCode: otp
      }
    });
    assert.equal(setupOk.statusCode, 201);
    assert.equal(setupOk.json().emailVerified, true);
    assert.equal(setupOk.json().pinConfigured, true);
    assert.equal(setupOk.json().recoveryCodes.length, 10);
    assert.equal(recoveryCodeInserts, 10);
    assert.equal(emailVerifiedOnInsert, true);
    assert.equal(pinInserted, true);

    const duplicate = await app.inject({
      method: "POST",
      url: "/auth/owner/setup",
      payload: {
        email: "another@example.com",
        displayName: "Second Owner",
        password: "Second-Owner-Password!2026",
        setupToken: process.env.OWNER_SETUP_TOKEN,
        emailVerificationCode: otp
      }
    });
    assert.equal(duplicate.statusCode, 409);
  } finally {
    if (prevToken === undefined) delete process.env.OWNER_SETUP_TOKEN;
    else process.env.OWNER_SETUP_TOKEN = prevToken;
    await app.close();
  }
});

test("Owner email and phone changes require PIN grant, reauth, OTP confirmation, old-contact notice, and reject replay", async () => {
  const ownerId = "00000000-0000-4000-8000-000000000001";
  const ownerPassword = "Owner-Identity-Password!2026";
  const passwordHash = await argon2.hash(ownerPassword, hashOptions);
  const delivery = createSpyDeliveryProvider({ emailConfigured: true, smsConfigured: true });

  let currentEmail = "owner@example.com";
  let currentPhone: string | null = "+14155550100";
  let grantAvailable = true;
  const challenges = new Map<
    string,
    { id: string; type: string; channel: string; target: string; codeHash: string; attempts: number; consumed: boolean }
  >();
  let challengeSeq = 0;

  const poolQuery = async (sql: string) => {
    if (sql.includes("FROM auth_sessions s")) {
      return { rows: [{ id: ownerId, email: currentEmail, display_name: "Owner", role: "master_owner" }], rowCount: 1 };
    }
    if (sql.includes("SELECT password_hash FROM user_credentials")) {
      return { rows: [{ password_hash: passwordHash }], rowCount: 1 };
    }
    if (sql.includes("SELECT phone_number FROM app_users")) {
      return { rows: [{ phone_number: currentPhone }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };

  const clientQuery = async (sql: string, params?: unknown[]) => {
    if (sql.includes("SELECT id FROM auth_sessions")) return { rows: [{ id: "sess-1" }], rowCount: 1 };
    if (sql.includes("UPDATE owner_action_grants")) {
      if (!grantAvailable) return { rows: [], rowCount: 0 };
      grantAvailable = false;
      return { rows: [{ id: "grant-1" }], rowCount: 1 };
    }
    if (sql.includes("SELECT 1 FROM app_users WHERE")) return { rows: [], rowCount: 0 };
    if (sql.includes("INSERT INTO owner_identity_challenges")) {
      challengeSeq += 1;
      const id = `00000000-0000-4000-8000-00000000010${challengeSeq}`;
      const type = sql.includes("'email_change'") ? "email_change" : "phone_change";
      const channel = type === "email_change" ? "email" : "phone";
      challenges.set(id, {
        id,
        type,
        channel,
        target: String(params?.[1]),
        codeHash: String(params?.[2]),
        attempts: 0,
        consumed: false
      });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (sql.includes("FROM owner_identity_challenges") && sql.includes("FOR UPDATE")) {
      const ch = challenges.get(String(params?.[0]));
      if (!ch || ch.consumed) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          id: ch.id,
          target_value: ch.target,
          code_hash: ch.codeHash,
          failed_attempts: ch.attempts,
          max_attempts: 5
        }],
        rowCount: 1
      };
    }
    if (sql.includes("UPDATE owner_identity_challenges") && sql.includes("failed_attempts")) {
      const ch = challenges.get(String(params?.[0]));
      if (ch) ch.attempts = Number(params?.[1] ?? ch.attempts + 1);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("UPDATE owner_identity_challenges SET verified_at = now()")) {
      const ch = challenges.get(String(params?.[0]));
      if (ch) ch.consumed = true;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("UPDATE app_users SET email = $2")) {
      currentEmail = String(params?.[1]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("UPDATE app_users SET phone_number = $2")) {
      currentPhone = String(params?.[1]);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };

  const poolStub = {
    query: poolQuery,
    connect: async () => ({ query: clientQuery, release: () => undefined })
  } as unknown as Pool;

  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub, { contactDelivery: delivery.provider });

  try {
    // Request email change
    const reqEmail = await app.inject({
      method: "POST",
      url: "/auth/owner/identity/email/request-change",
      headers: { cookie: "fc_session=owner-sess; fc_owner_action=grant-1" },
      payload: { currentPassword: ownerPassword, newEmail: "new-owner@example.com" }
    });
    assert.equal(reqEmail.statusCode, 200);
    const emailChallengeId = reqEmail.json().challengeId as string;
    assert.equal(currentEmail, "owner@example.com", "email must not update before OTP confirmation");
    assert.equal(delivery.emailVerifications.length, 1);
    assert.equal(delivery.emailVerifications[0].to, "new-owner@example.com");
    assert.equal(delivery.emailNotices.some(n => n.to === "owner@example.com"), true);

    // Wrong OTP rejected and email stays unchanged
    const badOtp = await app.inject({
      method: "POST",
      url: "/auth/owner/identity/email/confirm-change",
      headers: { cookie: "fc_session=owner-sess" },
      payload: { challengeId: emailChallengeId, code: "000000" }
    });
    assert.equal(badOtp.statusCode, 400);
    assert.equal(currentEmail, "owner@example.com");

    // Valid OTP activates new email
    const confirmEmail = await app.inject({
      method: "POST",
      url: "/auth/owner/identity/email/confirm-change",
      headers: { cookie: "fc_session=owner-sess" },
      payload: { challengeId: emailChallengeId, code: delivery.emailVerifications[0].code }
    });
    assert.equal(confirmEmail.statusCode, 200);
    assert.equal(currentEmail, "new-owner@example.com");

    // Replay rejected
    const replayEmail = await app.inject({
      method: "POST",
      url: "/auth/owner/identity/email/confirm-change",
      headers: { cookie: "fc_session=owner-sess" },
      payload: { challengeId: emailChallengeId, code: delivery.emailVerifications[0].code }
    });
    assert.equal(replayEmail.statusCode, 400);

    // Request phone change
    grantAvailable = true;
    const reqPhone = await app.inject({
      method: "POST",
      url: "/auth/owner/identity/phone/request-change",
      headers: { cookie: "fc_session=owner-sess; fc_owner_action=grant-2" },
      payload: { currentPassword: ownerPassword, newPhone: "+14155550999" }
    });
    assert.equal(reqPhone.statusCode, 200);
    const phoneChallengeId = reqPhone.json().challengeId as string;
    assert.equal(currentPhone, "+14155550100", "phone must not change before OTP confirmation");
    assert.equal(delivery.phoneOtps.length, 1);
    assert.equal(delivery.phoneOtps[0].to, "+14155550999");
    assert.equal(delivery.phoneNotices.some(n => n.to === "+14155550100"), true);

    const confirmPhone = await app.inject({
      method: "POST",
      url: "/auth/owner/identity/phone/confirm-change",
      headers: { cookie: "fc_session=owner-sess" },
      payload: { challengeId: phoneChallengeId, code: delivery.phoneOtps[0].code }
    });
    assert.equal(confirmPhone.statusCode, 200);
    assert.equal(currentPhone, "+14155550999");
  } finally {
    await app.close();
  }
});

test("Lost-contact recovery consumes offline recovery code, revokes other sessions, and verifies replacement contact", async () => {
  const ownerId = "00000000-0000-4000-8000-000000000001";
  const ownerPassword = "Owner-Lost-Contact-Pass!2026";
  const passwordHash = await argon2.hash(ownerPassword, hashOptions);
  const recoveryCode = "c".repeat(48);
  const delivery = createSpyDeliveryProvider({ emailConfigured: true, smsConfigured: true });

  let recoveryUsed = false;
  let ownerEmail = "lost-mailbox@example.com";
  let challengeCodeHash = "";
  let challengeConsumed = false;
  let otherSessionsRevoked = false;

  const poolQuery = async (sql: string) => {
    if (sql.includes("FROM auth_sessions s")) {
      return { rows: [{ id: ownerId, email: ownerEmail, display_name: "Owner", role: "master_owner" }], rowCount: 1 };
    }
    if (sql.includes("SELECT password_hash FROM user_credentials")) {
      return { rows: [{ password_hash: passwordHash }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };

  const clientQuery = async (sql: string, params?: unknown[]) => {
    if (sql.includes("SELECT id FROM auth_sessions")) return { rows: [{ id: "sess-1" }], rowCount: 1 };
    if (sql.includes("UPDATE owner_action_grants")) return { rows: [{ id: "grant-1" }], rowCount: 1 };
    if (sql.includes("FROM owner_password_recovery_codes")) {
      return recoveryUsed ? { rows: [], rowCount: 0 } : { rows: [{ id: "rc-1" }], rowCount: 1 };
    }
    if (sql.includes("UPDATE owner_password_recovery_codes SET used_at = now()")) {
      recoveryUsed = true;
      return { rows: [{ id: "rc-1" }], rowCount: 1 };
    }
    if (sql.includes("SELECT 1 FROM app_users WHERE")) return { rows: [], rowCount: 0 };
    if (sql.includes("INSERT INTO owner_identity_challenges")) {
      challengeCodeHash = String(params?.[3]);
      return { rows: [{ id: "00000000-0000-4000-8000-000000000999" }], rowCount: 1 };
    }
    if (sql.includes("UPDATE auth_sessions SET revoked_at = now()")) {
      otherSessionsRevoked = true;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("FROM owner_identity_challenges") && sql.includes("lost_contact_recovery")) {
      return challengeConsumed
        ? { rows: [], rowCount: 0 }
        : {
            rows: [{
              id: "00000000-0000-4000-8000-000000000999",
              target_channel: "email",
              target_value: "recovered-owner@example.com",
              code_hash: challengeCodeHash,
              failed_attempts: 0,
              max_attempts: 5
            }],
            rowCount: 1
          };
    }
    if (sql.includes("UPDATE app_users SET email = $2")) {
      ownerEmail = String(params?.[1]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("UPDATE owner_identity_challenges SET verified_at = now()")) {
      challengeConsumed = true;
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };

  const poolStub = {
    query: poolQuery,
    connect: async () => ({ query: clientQuery, release: () => undefined })
  } as unknown as Pool;

  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub, { contactDelivery: delivery.provider });

  try {
    const req = await app.inject({
      method: "POST",
      url: "/auth/owner/identity/lost-contact/request",
      headers: { cookie: "fc_session=owner-sess; fc_owner_action=grant-1" },
      payload: {
        currentPassword: ownerPassword,
        recoveryCode,
        targetChannel: "email",
        newContact: "recovered-owner@example.com"
      }
    });
    assert.equal(req.statusCode, 200);
    assert.equal(recoveryUsed, true);
    assert.equal(otherSessionsRevoked, true);
    assert.equal(ownerEmail, "lost-mailbox@example.com", "recovery must verify new contact before activating");

    const confirm = await app.inject({
      method: "POST",
      url: "/auth/owner/identity/lost-contact/confirm",
      headers: { cookie: "fc_session=owner-sess" },
      payload: {
        challengeId: "00000000-0000-4000-8000-000000000999",
        code: delivery.emailVerifications[0].code
      }
    });
    assert.equal(confirm.statusCode, 200);
    assert.equal(ownerEmail, "recovered-owner@example.com");
  } finally {
    await app.close();
  }
});

test("Owner contact-change endpoints return 503 honestly when email or SMS delivery is unconfigured", async () => {
  const ownerId = "00000000-0000-4000-8000-000000000001";
  const delivery = createSpyDeliveryProvider({ emailConfigured: false, smsConfigured: false });
  const clientQuery = async (sql: string) => {
    if (sql.includes("SELECT id FROM auth_sessions")) return { rows: [{ id: "sess-1" }], rowCount: 1 };
    if (sql.includes("UPDATE owner_action_grants")) return { rows: [{ id: "grant-1" }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  };
  const poolStub = {
    query: async (sql: string) => {
      if (sql.includes("FROM auth_sessions s")) {
        return { rows: [{ id: ownerId, email: "owner@example.com", display_name: "Owner", role: "master_owner" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    connect: async () => ({ query: clientQuery, release: () => undefined })
  } as unknown as Pool;

  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub, { contactDelivery: delivery.provider });

  try {
    const emailRes = await app.inject({
      method: "POST",
      url: "/auth/owner/identity/email/request-change",
      headers: { cookie: "fc_session=owner-sess; fc_owner_action=grant-1" },
      payload: { currentPassword: "Owner-Password-12345", newEmail: "next@example.com" }
    });
    assert.equal(emailRes.statusCode, 503);

    const smsRes = await app.inject({
      method: "POST",
      url: "/auth/owner/identity/phone/request-change",
      headers: { cookie: "fc_session=owner-sess; fc_owner_action=grant-1" },
      payload: { currentPassword: "Owner-Password-12345", newPhone: "+14155550111" }
    });
    assert.equal(smsRes.statusCode, 503);
  } finally {
    await app.close();
  }
});

test("Tokenless preview enrollment requires PIN + generates 10 recovery codes, locks afterward, and stays blocked in production", async () => {
  const prevToken = process.env.OWNER_SETUP_TOKEN;
  const prevTokenAlt = process.env.OWNERSETUPTOKEN;
  const prevEnv = process.env.NODE_ENV;
  delete process.env.OWNER_SETUP_TOKEN;
  delete process.env.OWNERSETUPTOKEN;
  process.env.NODE_ENV = "development";

  let ownerCreated = false;
  let workspaceCreated = false;
  const insertedRecoveryHashes: string[] = [];

  const poolStub = {
    query: async (sql: string) => {
      if (sql.includes("AS enrolled")) {
        return { rows: [{ enrolled: ownerCreated }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes("SELECT 1 FROM platform_roles WHERE role = 'master_owner'")) {
          return ownerCreated ? { rows: [{ "?column?": 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
        }
        if (sql.includes("SELECT 1 FROM app_users WHERE lower(email)")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("INSERT INTO workspaces")) {
          workspaceCreated = true;
        }
        if (sql.includes("INSERT INTO app_users")) {
          ownerCreated = true;
          return { rows: [{ id: "00000000-0000-4000-8000-000000000099" }], rowCount: 1 };
        }
        if (sql.includes("INSERT INTO owner_password_recovery_codes")) {
          insertedRecoveryHashes.push(String(params?.[1]));
        }
        return { rows: [], rowCount: 1 };
      },
      release: () => undefined
    })
  } as unknown as Pool;

  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    const beforeStatus = await app.inject({ method: "GET", url: "/auth/owner/enrollment/status" });
    assert.equal(beforeStatus.statusCode, 200);
    assert.deepEqual(beforeStatus.json(), {
      ownerEnrolled: false,
      ownerEmailMasked: null,
      setupTokenRequired: false,
      enrollmentAvailable: true,
      emailDeliveryConfigured: false,
      smsDeliveryConfigured: false
    });

    // Missing PIN must be rejected
    const missingPin = await app.inject({
      method: "POST",
      url: "/auth/owner/setup",
      payload: {
        email: "owner.preview@example.com",
        displayName: "Master Owner",
        password: "Owner-Preview-Strong-Password!2026"
      }
    });
    assert.equal(missingPin.statusCode, 400);

    // Valid tokenless preview enrollment succeeds and creates 10 recovery codes without any customer workspace
    const ok = await app.inject({
      method: "POST",
      url: "/auth/owner/setup",
      payload: {
        email: "owner.preview@example.com",
        displayName: "Master Owner",
        password: "Owner-Preview-Strong-Password!2026",
        initialPin: "654321",
        confirmInitialPin: "654321"
      }
    });
    assert.equal(ok.statusCode, 201);
    assert.equal(ok.json().user.role, "master_owner");
    assert.equal(ok.json().pinConfigured, true);
    assert.equal(ok.json().recoveryCodes.length, 10);
    assert.equal(insertedRecoveryHashes.length, 10);
    assert.equal(workspaceCreated, false);

    // Status reflects permanently locked enrollment
    const afterStatus = await app.inject({ method: "GET", url: "/auth/owner/enrollment/status" });
    assert.equal(afterStatus.statusCode, 200);
    assert.equal(afterStatus.json().ownerEnrolled, true);
    assert.equal(afterStatus.json().enrollmentAvailable, false);

    // Further enrollment is blocked with 409
    const secondAttempt = await app.inject({
      method: "POST",
      url: "/auth/owner/setup",
      payload: {
        email: "second@example.com",
        displayName: "Second",
        password: "Another-Strong-Password!2026",
        initialPin: "112233",
        confirmInitialPin: "112233"
      }
    });
    assert.equal(secondAttempt.statusCode, 409);

    // Production without OWNER_SETUP_TOKEN must return 503
    ownerCreated = false;
    process.env.NODE_ENV = "production";
    const prodBlocked = await app.inject({
      method: "POST",
      url: "/auth/owner/setup",
      remoteAddress: "198.51.100.2",
      payload: {
        email: "prod.owner@example.com",
        displayName: "Master Owner",
        password: "Owner-Prod-Strong-Password!2026",
        initialPin: "654321",
        confirmInitialPin: "654321"
      }
    });
    assert.equal(prodBlocked.statusCode, 503);
  } finally {
    if (prevToken === undefined) delete process.env.OWNER_SETUP_TOKEN;
    else process.env.OWNER_SETUP_TOKEN = prevToken;
    if (prevTokenAlt === undefined) delete process.env.OWNERSETUPTOKEN;
    else process.env.OWNERSETUPTOKEN = prevTokenAlt;
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    await app.close();
  }
});

test("Customer and Master Owner sessions cannot be mixed on owner or customer auth endpoints", async () => {
  const prevToken = process.env.OWNER_SETUP_TOKEN;
  process.env.OWNER_SETUP_TOKEN = "k".repeat(40);
  let activeRole: string | null = null;
  const poolStub = {
    query: async (sql: string) => {
      if (sql.includes("FROM auth_sessions s")) {
        return {
          rows: [{ id: "user-1", email: "user@example.com", display_name: "User", role: activeRole }],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 1 };
    },
    connect: async () => ({
      query: async (sql: string) => {
        if (sql.includes("SELECT 1 FROM platform_roles WHERE role = 'master_owner'")) return { rows: [], rowCount: 0 };
        if (sql.includes("SELECT 1 FROM app_users WHERE lower(email)")) return { rows: [{ "?column?": 1 }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      },
      release: () => undefined
    })
  } as unknown as Pool;

  const app = Fastify({ logger: false });
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  await registerAuthRoutes(app, poolStub);

  try {
    // Customer session cannot call owner setup or owner login
    activeRole = null;
    const ownerLoginWithCustomerCookie = await app.inject({
      method: "POST",
      url: "/auth/owner/login",
      headers: { cookie: "fc_session=customer-session" },
      payload: { email: "owner@example.com", password: "MasterOwner-Password!2026" }
    });
    assert.equal(ownerLoginWithCustomerCookie.statusCode, 403);

    const ownerSetupWithCustomerCookie = await app.inject({
      method: "POST",
      url: "/auth/owner/setup",
      headers: { cookie: "fc_session=customer-session" },
      payload: {
        email: "owner@example.com",
        displayName: "Owner",
        password: "MasterOwner-Password!2026",
        setupToken: process.env.OWNER_SETUP_TOKEN,
        initialPin: "246810",
        confirmInitialPin: "246810"
      }
    });
    assert.equal(ownerSetupWithCustomerCookie.statusCode, 403);

    // Customer email cannot be reused for Master Owner enrollment
    const existingCustomerEmail = await app.inject({
      method: "POST",
      url: "/auth/owner/setup",
      payload: {
        email: "customer@example.com",
        displayName: "Owner",
        password: "MasterOwner-Password!2026",
        setupToken: process.env.OWNER_SETUP_TOKEN,
        initialPin: "246810",
        confirmInitialPin: "246810"
      }
    });
    assert.equal(existingCustomerEmail.statusCode, 409);

    // Master Owner session cannot call ordinary customer register or login
    activeRole = "master_owner";
    const customerRegWithOwnerCookie = await app.inject({
      method: "POST",
      url: "/auth/register",
      headers: { cookie: "fc_session=owner-session" },
      payload: {
        email: "new.customer@example.com",
        displayName: "Customer",
        password: "Customer-Password!2026",
        confirmPassword: "Customer-Password!2026"
      }
    });
    assert.equal(customerRegWithOwnerCookie.statusCode, 403);
  } finally {
    if (prevToken === undefined) delete process.env.OWNER_SETUP_TOKEN;
    else process.env.OWNER_SETUP_TOKEN = prevToken;
    await app.close();
  }
});

