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

const pool = new Pool({
  connectionString: databaseUrl,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000
});

const trustProxySetting = parseTrustProxy(process.env.TRUST_PROXY);

const app = Fastify({
  logger: {
    redact: ["req.headers.authorization", "req.headers.cookie"]
  },
  bodyLimit: 16 * 1024,
  trustProxy:
    typeof trustProxySetting === "number"
      ? (_address: string, hop: number) => hop < trustProxySetting
      : trustProxySetting
});

registerHttpSecurity(app);

await app.register(rateLimit, {
  global: true,
  max: 120,
  timeWindow: "1 minute",
  hook: "preHandler"
});

app.get("/health", async () => ({
  status: "ok",
  service: "futurechange-api",
  version: "0.2.0"
}));

await registerAuthRoutes(app, pool);
await registerTenantRoutes(app, pool);
await registerJobApplicationRoutes(app, pool);
await registerAiAssistantRoutes(app, pool);

app.addHook("onClose", async () => {
  await pool.end();
});

const port = Number(process.env.PORT ?? process.env.API_PORT ?? 4000);
await app.listen({ port, host: "0.0.0.0" });

