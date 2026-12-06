import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import {
  DATABASE_CONNECTION_TIMEOUT_MS,
  DATABASE_IDLE_TIMEOUT_MS,
  DATABASE_POOL_MAX,
  buildPoolConfig,
  checkDatabaseHealth,
  normalizeServerDatabaseEnv,
  registerHealthRoutes,
  resolveDatabaseUrlWithSource,
  type QueryablePool
} from "../src/db-config.js";
import { registerHttpSecurity } from "../src/http-security.js";
import {
  REMOTE_DISPOSABLE_CONFIRMATION_VALUE,
  assertDisposableTestDatabase
} from "./pg-safety.js";

test("resolveDatabaseUrlWithSource supports DATABASE_URL and AI Studio DATABASEURL fallback, preferring DATABASE_URL", () => {
  const preferred = resolveDatabaseUrlWithSource({
    DATABASE_URL: "postgresql://primary:secret@localhost:5432/futurechange",
    DATABASEURL: "postgresql://fallback:secret@localhost:5432/futurechange"
  });
  assert.equal(preferred.source, "DATABASE_URL");
  assert.ok(preferred.databaseUrl?.includes("primary"));

  const mapped = resolveDatabaseUrlWithSource({
    DATABASE_URL: "   ",
    DATABASEURL: "  postgresql://runtime:secret@ep-demo-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require  "
  });
  assert.equal(mapped.source, "DATABASEURL");
  assert.equal(
    mapped.databaseUrl,
    "postgresql://runtime:secret@ep-demo-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require"
  );

  const missing = resolveDatabaseUrlWithSource({});
  assert.deepEqual(missing, { databaseUrl: null, source: "unconfigured" });
});

test("normalizeServerDatabaseEnv maps DATABASEURL to DATABASE_URL strictly on server env", () => {
  const env: NodeJS.ProcessEnv = {
    DATABASEURL: "postgresql://runtime:secret@ep-demo-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require"
  };
  const source = normalizeServerDatabaseEnv(env);
  assert.equal(source, "DATABASEURL");
  assert.equal(
    env.DATABASE_URL,
    "postgresql://runtime:secret@ep-demo-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require"
  );
});

test("buildPoolConfig sets 15000ms cold-start timeout, preserves pooling, and enforces TLS certificate verification on Neon URLs", () => {
  const neonPool = buildPoolConfig(
    "postgresql://futurechange_runtime:s3cr3t@ep-icy-star-123456-pooler.ap-south-1.aws.neon.tech/futurechange?sslmode=require&channel_binding=require"
  );

  assert.equal(neonPool.max, DATABASE_POOL_MAX);
  assert.equal(neonPool.idleTimeoutMillis, DATABASE_IDLE_TIMEOUT_MS);
  assert.equal(neonPool.connectionTimeoutMillis, 15_000);
  assert.equal(DATABASE_CONNECTION_TIMEOUT_MS, 15_000);
  assert.deepEqual(neonPool.ssl, {
    rejectUnauthorized: true,
    minVersion: "TLSv1.2"
  });
  assert.ok(neonPool.connectionString?.includes("channel_binding=require"));
  assert.equal(neonPool.connectionString?.includes("sslmode="), false);
});

test("buildPoolConfig refuses disabling certificate verification or insecure remote SSL modes", () => {
  assert.throws(
    () =>
      buildPoolConfig(
        "postgresql://user:pass@ep-demo.us-east-2.aws.neon.tech/neondb?sslmode=disable"
      ),
    /prohibited/i
  );
  assert.throws(
    () =>
      buildPoolConfig(
        "postgresql://user:pass@ep-demo.us-east-2.aws.neon.tech/neondb?sslmode=no-verify"
      ),
    /prohibited/i
  );
  assert.throws(
    () =>
      buildPoolConfig(
        "postgresql://user:pass@ep-demo.us-east-2.aws.neon.tech/neondb?uselibpqcompat=true&sslmode=require"
      ),
    /prohibited/i
  );
  assert.throws(
    () => buildPoolConfig("postgresql://not-valid-url-with-pass:secret"),
    error => {
      const msg = error instanceof Error ? error.message : String(error);
      return !msg.includes("secret");
    }
  );
});

test("buildPoolConfig preserves non-TLS local localhost development while blocking sslmode=disable in production", () => {
  const localPool = buildPoolConfig(
    "postgresql://futurechange:local@localhost:5432/futurechange_test"
  );
  assert.equal(localPool.ssl, undefined);
  assert.equal(localPool.connectionTimeoutMillis, 15_000);

  const localTlsPool = buildPoolConfig(
    "postgresql://futurechange:local@127.0.0.1:5432/futurechange_test?sslmode=verify-full"
  );
  assert.deepEqual(localTlsPool.ssl, {
    rejectUnauthorized: true,
    minVersion: "TLSv1.2"
  });

  assert.throws(
    () =>
      buildPoolConfig(
        "postgresql://futurechange:local@localhost:5432/futurechange?sslmode=disable",
        { NODE_ENV: "production" }
      ),
    /prohibited/i
  );
});

test("health check endpoints verify database connectivity and never expose credentials or internal errors", async () => {
  const healthyPool: QueryablePool = {
    query: (async () => ({ rows: [{ ok: 1 }], rowCount: 1 })) as QueryablePool["query"]
  };

  const failingPool: QueryablePool = {
    query: (async () => {
      throw new Error(
        "password authentication failed for postgresql://futurechange_runtime:TopSecret123@ep-secret.neon.tech/futurechange_prod"
      );
    }) as QueryablePool["query"]
  };

  const healthyApp = Fastify({ logger: false });
  registerHttpSecurity(healthyApp);
  registerHealthRoutes(healthyApp, healthyPool);

  const failingApp = Fastify({ logger: false });
  registerHttpSecurity(failingApp);
  registerHealthRoutes(failingApp, failingPool);

  try {
    const resHealthOk = await healthyApp.inject({ method: "GET", url: "/health" });
    assert.equal(resHealthOk.statusCode, 200);
    assert.equal(resHealthOk.headers["cache-control"], "no-store, max-age=0");
    assert.deepEqual(resHealthOk.json(), {
      status: "ok",
      database: "connected",
      service: "futurechange-api",
      version: "0.2.0"
    });

    const resDbOk = await healthyApp.inject({ method: "GET", url: "/health/db" });
    assert.equal(resDbOk.statusCode, 200);
    assert.equal(resDbOk.headers["cache-control"], "no-store, max-age=0");
    assert.equal(resDbOk.json().status, "ok");
    assert.equal(resDbOk.json().database, "connected");
    assert.equal(typeof resDbOk.json().latencyMs, "number");

    const resHealthFail = await failingApp.inject({ method: "GET", url: "/health" });
    assert.equal(resHealthFail.statusCode, 503);
    assert.deepEqual(resHealthFail.json(), {
      status: "degraded",
      database: "unavailable",
      service: "futurechange-api",
      version: "0.2.0"
    });

    const resDbFail = await failingApp.inject({ method: "GET", url: "/health/db" });
    assert.equal(resDbFail.statusCode, 503);
    assert.deepEqual(resDbFail.json(), {
      status: "error",
      database: "unavailable",
      error: "Database connectivity check failed."
    });

    const rawBody = `${resHealthFail.body}\n${resDbFail.body}`;
    assert.equal(rawBody.includes("TopSecret123"), false);
    assert.equal(rawBody.includes("ep-secret.neon.tech"), false);
    assert.equal(rawBody.includes("password authentication failed"), false);

    const directFailure = await checkDatabaseHealth(failingPool);
    assert.deepEqual(directFailure, { ok: false, database: "unavailable" });
  } finally {
    await healthyApp.close();
    await failingApp.close();
  }
});

test("assertDisposableTestDatabase prevents destructive integration tests against Neon production or ambiguous DBs", () => {
  // Rejects Neon production URLs
  assert.throws(
    () =>
      assertDisposableTestDatabase(
        "postgresql://neondb_owner:SuperSecretPass@ep-bright-shadow-123456-pooler.ap-south-1.aws.neon.tech/neondb?sslmode=require",
        { NODE_ENV: "development" }
      ),
    err => {
      const msg = err instanceof Error ? err.message : String(err);
      return /protected or production/i.test(msg) && !msg.includes("SuperSecretPass");
    }
  );

  // Rejects production database names even on localhost
  assert.throws(
    () =>
      assertDisposableTestDatabase(
        "postgresql://futurechange:local@localhost:5432/futurechange",
        { NODE_ENV: "development" }
      ),
    /protected or production/i
  );

  // Rejects NODE_ENV=production even with _test DB name
  assert.throws(
    () =>
      assertDisposableTestDatabase(
        "postgresql://futurechange:local@localhost:5432/futurechange_test",
        { NODE_ENV: "production" }
      ),
    /NODE_ENV=production/i
  );

  // Rejects remote host with _test database unless explicitly confirmed disposable
  assert.throws(
    () =>
      assertDisposableTestDatabase(
        "postgresql://ci:pass@ep-ci-branch.ap-south-1.aws.neon.tech/futurechange_test",
        { NODE_ENV: "test" }
      ),
    /remote host/i
  );

  // Accepts remote disposable test branch only with explicit confirmation and non-prod naming
  const remoteConfirmed = assertDisposableTestDatabase(
    "postgresql://ci:pass@ep-ci-branch.ap-south-1.aws.neon.tech/futurechange_test",
    {
      NODE_ENV: "test",
      ALLOW_DESTRUCTIVE_REMOTE_TEST_DB: REMOTE_DISPOSABLE_CONFIRMATION_VALUE
    }
  );
  assert.equal(remoteConfirmed.database, "futurechange_test");
  assert.equal(remoteConfirmed.isLocal, false);

  // Accepts standard local CI / Docker disposable test DB
  const localSafe = assertDisposableTestDatabase(
    "postgresql://futurechange:futurechange_test_only@localhost:5432/futurechange_test",
    { NODE_ENV: "test" }
  );
  assert.deepEqual(localSafe, {
    hostname: "localhost",
    database: "futurechange_test",
    isLocal: true
  });
});
