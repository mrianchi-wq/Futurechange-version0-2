import Fastify from "fastify";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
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

// Serve the production Vite build from the same HTTPS origin as the API.
// Render builds apps/web/dist before starting this API process.
const webDistDir = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../web/dist");
const contentTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};
const apiPathPrefixes = [
  "/health", "/auth", "/workspaces", "/workspace-invitations", "/organizations",
  "/data-access-grants", "/private-resources", "/activity-history",
  "/job-applications", "/finance", "/owner", "/ai"
];

app.setNotFoundHandler(async (request, reply) => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return reply.code(404).send({ error: "Route not found." });
  }

  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
  } catch {
    return reply.code(400).send({ error: "Invalid request path." });
  }

  if (apiPathPrefixes.some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
    return reply.code(404).send({ error: "API route not found." });
  }

  const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\\/+/, "");
  const candidate = resolve(webDistDir, relativePath);
  if (candidate !== webDistDir && !candidate.startsWith(`${webDistDir}${sep}`)) {
    return reply.code(400).send({ error: "Invalid request path." });
  }

  let filePath = candidate;
  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error("Not a file");
  } catch {
    // Extensionless paths are client-side React routes; missing asset files stay 404.
    if (extname(pathname)) {
      return reply.code(404).send({ error: "File not found." });
    }
    filePath = resolve(webDistDir, "index.html");
  }

  try {
    const body = await readFile(filePath);
    const extension = extname(filePath).toLowerCase();
    reply
      .type(contentTypes[extension] ?? "application/octet-stream")
      .header("Cache-Control", extension === ".html" ? "no-cache" : "public, max-age=3600")
      .header(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; connect-src 'self' https: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
      );
    return reply.send(body);
  } catch {
    request.log.error({ path: pathname }, "Unable to serve the built FutureChange web application");
    return reply.code(503).send({ error: "FutureChange web application is not available." });
  }
});

const port = Number(process.env.PORT ?? process.env.API_PORT ?? 4000);
await app.listen({ port, host: "0.0.0.0" });

