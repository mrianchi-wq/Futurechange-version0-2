import type { FastifyInstance } from "fastify";
import { Pool, type PoolConfig } from "pg";
import type { ConnectionOptions } from "node:tls";

export const DATABASE_POOL_MAX = 10;
export const DATABASE_IDLE_TIMEOUT_MS = 30_000;
export const DATABASE_CONNECTION_TIMEOUT_MS = 15_000;
const HEALTH_QUERY_TIMEOUT_MS = 15_500;

const SERVER_DATABASE_ENV_KEYS = ["DATABASE_URL", "DATABASEURL"] as const;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const INSECURE_REMOTE_SSL_MODES = new Set(["disable", "allow", "no-verify"]);
const VERIFIED_SSL_MODES = new Set(["require", "verify-ca", "verify-full", "prefer"]);

export type DatabaseSecretSource = "DATABASE_URL" | "DATABASEURL" | "unconfigured";

export type QueryablePool = Pick<Pool, "query">;

export type DatabaseHealthResult =
  | {
      ok: true;
      database: "connected";
      latencyMs: number;
    }
  | {
      ok: false;
      database: "unavailable";
    };

function trimNonEmpty(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function resolveDatabaseUrlWithSource(env: NodeJS.ProcessEnv = process.env): {
  databaseUrl: string | null;
  source: DatabaseSecretSource;
} {
  const primary = trimNonEmpty(env.DATABASE_URL);
  if (primary) {
    return { databaseUrl: primary, source: "DATABASE_URL" };
  }

  for (const fallbackKey of SERVER_DATABASE_ENV_KEYS.slice(1)) {
    const candidate = trimNonEmpty(env[fallbackKey]);
    if (candidate) {
      return { databaseUrl: candidate, source: fallbackKey };
    }
  }

  return { databaseUrl: null, source: "unconfigured" };
}

export function normalizeServerDatabaseEnv(env: NodeJS.ProcessEnv = process.env): DatabaseSecretSource {
  const resolved = resolveDatabaseUrlWithSource(env);
  if (resolved.source === "DATABASEURL" && resolved.databaseUrl) {
    env.DATABASE_URL = resolved.databaseUrl;
  }
  return resolved.source;
}

export function isLoopbackDatabaseHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

function parseValidatedDatabaseUrl(rawDatabaseUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawDatabaseUrl);
  } catch {
    throw new Error("Database connection URL is malformed.");
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("Database URL must use the postgres:// or postgresql:// scheme.");
  }

  if (!parsed.hostname) {
    throw new Error("Database URL must include a hostname.");
  }

  const databaseName = parsed.pathname.replace(/^\//, "").trim();
  if (!databaseName) {
    throw new Error("Database URL must specify a database name.");
  }

  return parsed;
}

export function buildPoolConfig(
  rawDatabaseUrl: string,
  env: NodeJS.ProcessEnv = process.env
): PoolConfig {
  const parsed = parseValidatedDatabaseUrl(rawDatabaseUrl);
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = isLoopbackDatabaseHost(hostname);
  const sslmode = parsed.searchParams.get("sslmode")?.trim().toLowerCase();
  const useLibpqCompat = parsed.searchParams.get("uselibpqcompat")?.trim().toLowerCase();

  if (sslmode === "no-verify") {
    throw new Error("sslmode=no-verify is prohibited because TLS certificate verification must remain enabled.");
  }

  if (useLibpqCompat === "true") {
    throw new Error("uselibpqcompat=true is prohibited because it weakens TLS hostname verification.");
  }

  let ssl: ConnectionOptions | undefined;

  if (!isLoopback) {
    if (sslmode && INSECURE_REMOTE_SSL_MODES.has(sslmode)) {
      throw new Error(
        `Insecure PostgreSQL SSL mode "${sslmode}" is prohibited for remote databases.`
      );
    }
    if (sslmode && !VERIFIED_SSL_MODES.has(sslmode)) {
      throw new Error(`Unsupported PostgreSQL SSL mode "${sslmode}" for remote database.`);
    }

    // Remove sslmode before passing connectionString so pg-connection-string cannot overwrite PoolConfig.ssl.
    parsed.searchParams.delete("sslmode");
    parsed.searchParams.delete("uselibpqcompat");
    ssl = {
      rejectUnauthorized: true,
      minVersion: "TLSv1.2"
    };
  } else {
    if (env.NODE_ENV === "production" && sslmode === "disable") {
      throw new Error("sslmode=disable is prohibited when NODE_ENV=production.");
    }
    if (sslmode && VERIFIED_SSL_MODES.has(sslmode)) {
      parsed.searchParams.delete("sslmode");
      parsed.searchParams.delete("uselibpqcompat");
      ssl = {
        rejectUnauthorized: true,
        minVersion: "TLSv1.2"
      };
    }
  }

  return {
    connectionString: parsed.toString(),
    max: DATABASE_POOL_MAX,
    idleTimeoutMillis: DATABASE_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: DATABASE_CONNECTION_TIMEOUT_MS,
    ...(ssl ? { ssl } : {})
  };
}

export function createDatabasePool(env: NodeJS.ProcessEnv = process.env): Pool {
  normalizeServerDatabaseEnv(env);
  const { databaseUrl } = resolveDatabaseUrlWithSource(env);
  if (!databaseUrl) {
    throw new Error("DATABASE_URL (or AI Studio secret DATABASEURL) must be configured before the API can start.");
  }
  return new Pool(buildPoolConfig(databaseUrl, env));
}

export async function checkDatabaseHealth(pool: QueryablePool): Promise<DatabaseHealthResult> {
  const startedAt = Date.now();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  try {
    const queryPromise = pool.query("SELECT 1 AS ok");
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutId = setTimeout(() => {
        reject(new Error("Database health check timed out."));
      }, HEALTH_QUERY_TIMEOUT_MS);
    });

    await Promise.race([queryPromise, timeoutPromise]);
    return {
      ok: true,
      database: "connected",
      latencyMs: Math.max(0, Date.now() - startedAt)
    };
  } catch {
    return {
      ok: false,
      database: "unavailable"
    };
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}

export function registerHealthRoutes(app: FastifyInstance, pool: QueryablePool): void {
  app.get("/health", async (_request, reply) => {
    const db = await checkDatabaseHealth(pool);
    if (!db.ok) {
      return reply.code(503).send({
        status: "degraded",
        database: "unavailable",
        service: "futurechange-api",
        version: "0.2.0"
      });
    }
    return reply.code(200).send({
      status: "ok",
      database: "connected",
      service: "futurechange-api",
      version: "0.2.0"
    });
  });

  app.get("/health/db", async (_request, reply) => {
    const db = await checkDatabaseHealth(pool);
    if (!db.ok) {
      return reply.code(503).send({
        status: "error",
        database: "unavailable",
        error: "Database connectivity check failed."
      });
    }
    return reply.code(200).send({
      status: "ok",
      database: "connected",
      latencyMs: db.latencyMs
    });
  });
}
