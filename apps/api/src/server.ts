import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import { registerAiRoutes } from "./ai-routes.js";
import { registerAuthRoutes } from "./auth.js";
import {
  createDatabasePool,
  normalizeServerDatabaseEnv,
  registerHealthRoutes
} from "./db-config.js";
import { registerFinanceRoutes } from "./finance.js";
import { normalizeServerGeminiEnv } from "./gemini.js";
import { registerTenantRoutes } from "./tenancy.js";
import { registerJobApplicationRoutes } from "./job-applications.js";
import { parseTrustProxy, registerHttpSecurity } from "./http-security.js";

normalizeServerGeminiEnv();
normalizeServerDatabaseEnv();

const pool = createDatabasePool();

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

// Preserve the exact JSON bytes so Razorpay webhook HMAC validation is performed
// against the original payload, not a re-serialized JavaScript object.
app.removeContentTypeParser("application/json");
app.addContentTypeParser(
  "application/json",
  { parseAs: "buffer" },
  (request, body, done) => {
    const rawBody = Buffer.isBuffer(body) ? body : Buffer.from(body);
    (request as typeof request & { rawBody?: Buffer }).rawBody = rawBody;
    try {
      done(null, JSON.parse(rawBody.toString("utf8")));
    } catch (error) {
      done(error as Error);
    }
  }
);

registerHttpSecurity(app);

await app.register(rateLimit, {
  global: true,
  max: 120,
  timeWindow: "1 minute",
  hook: "preHandler"
});

registerHealthRoutes(app, pool);

await registerAuthRoutes(app, pool);
await registerTenantRoutes(app, pool);
await registerJobApplicationRoutes(app, pool);
await registerFinanceRoutes(app, pool);
await registerAiRoutes(app, pool);

app.addHook("onClose", async () => {
  await pool.end();
});

const port = Number(process.env.PORT ?? process.env.API_PORT ?? 4000);
await app.listen({ port, host: "0.0.0.0" });

