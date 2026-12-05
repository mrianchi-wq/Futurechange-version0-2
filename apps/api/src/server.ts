import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import { Pool } from "pg";
import { registerAuthRoutes } from "./auth.js";
import { registerTenantRoutes } from "./tenancy.js";
import { registerJobApplicationRoutes } from "./job-applications.js";
import { registerAiAssistantRoutes } from "./ai-assistant.js";
import { parseTrustProxy, registerHttpSecurity } from "./http-security.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_URL must be configured before the API can start.");
}

const sslMode = process.env.PG_SSL_MODE ??
  (process.env.NODE_ENV === "production" ? "verify-full" : "disable");

if (!["disable", "require", "verify-full"].includes(sslMode)) {
  throw new Error("PG_SSL_MODE must be one of: disable, require, verify-full.");
}
if (process.env.NODE_ENV === "production" && sslMode === "disable") {
  throw new Error("PostgreSQL TLS cannot be disabled in production.");
}

const ssl =
  sslMode === "disable"
    ? false
    : sslMode === "require"
      ? { rejectUnauthorized: true }
      : (() => {
          const caPath = process.env.DATABASE_CA_PATH;
          if (!caPath) {
            throw new Error("DATABASE_CA_PATH is required when PG_SSL_MODE=verify-full.");
          }
          return {
            rejectUnauthorized: true,
            ca: readFileSync(caPath, "utf8")
          };
        })();

const pool = new Pool({
  connectionString: databaseUrl,
  ssl,
  max: Number(process.env.PG_POOL_MAX ?? 10),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000
});

const trustProxySetting = parseTrustProxy(process.env.TRUST_PROXY);

const app = Fastify({
  logger: {
    redact: [
      "req.headers.authorization",
      "req.headers.cookie",
      "req.headers.x-owner-setup-token",
      "res.headers.set-cookie"
    ]
  },
  genReqId: () => randomUUID(),
  bodyLimit: 16 * 1024,
  trustProxy:
    typeof trustProxySetting === "number"
      ? (_address: string, hop: number) => hop < trustProxySetting
      : trustProxySetting
});

registerHttpSecurity(app);

app.setErrorHandler((error, request, reply) => {
  const statusCandidate =
    error !== null && typeof error === "object" && "statusCode" in error
      ? (error as { statusCode?: unknown }).statusCode
      : undefined;
  const statusCode =
    typeof statusCandidate === "number" &&
    statusCandidate >= 400 &&
    statusCandidate < 500
      ? statusCandidate
      : 500;
  const safeMessage =
    error instanceof Error ? error.message : "Request failed";

  request.log.error(
    { err: error, requestId: request.id, statusCode },
    "Request failed"
  );

  return reply.code(statusCode).send({
    error: statusCode === 500 ? "Internal server error" : safeMessage,
    requestId: request.id
  });
});

await app.register(rateLimit, {
  global: true,
  max: 120,
  timeWindow: "1 minute",
  hook: "preHandler"
});

// Liveness: confirms that the API process is running.
app.get("/health", async () => ({
  status: "ok",
  service: "futurechange-api",
  version: "0.2.0"
}));

// Readiness: confirms that the API can reach its PostgreSQL database.
app.get("/health/ready", async (_request, reply) => {
  const startedAt = performance.now();
  try {
    await pool.query("SELECT 1");
    return {
      status: "ok",
      database: "connected",
      latencyMs: Math.round(performance.now() - startedAt)
    };
  } catch (error) {
    app.log.error({ err: error }, "Database readiness check failed");
    return reply.code(503).send({
      status: "not_ready",
      database: "unavailable"
    });
  }
});

await registerAuthRoutes(app, pool);
await registerTenantRoutes(app, pool);
await registerJobApplicationRoutes(app, pool);
await registerAiAssistantRoutes(app, pool);

app.addHook("onClose", async () => {
  await pool.end();
});

const port = Number(process.env.API_PORT ?? process.env.PORT ?? 4000);
await app.listen({ port, host: "0.0.0.0" });

let shutdownStarted = false;
async function shutdown(signal: NodeJS.Signals) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  app.log.info({ signal }, "Graceful shutdown started");
  try {
    await app.close();
    app.log.info({ signal }, "Graceful shutdown completed");
  } catch (error) {
    app.log.error({ err: error, signal }, "Graceful shutdown failed");
    process.exitCode = 1;
  }
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
