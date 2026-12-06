import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin, type ProxyOptions } from "vite";
import react from "@vitejs/plugin-react";

const currentDir = dirname(fileURLToPath(import.meta.url));
const repoRootDir = resolve(currentDir, "../..");
const apiTarget = `http://127.0.0.1:${Number(process.env.API_PORT ?? 4000)}`;
const rawPort =
  process.env.WEB_PORT ??
  (process.env.PORT && process.env.PORT !== process.env.NGINX_PORT ? process.env.PORT : undefined) ??
  process.env.DEFAULT_APP_PORT ??
  3000;
const webPort = Number(rawPort);
const disableHmr = Boolean(process.env.APPLET_ID) || process.env.DISABLE_HMR === "true";

const API_ROUTE_PREFIXES = [
  "/auth",
  "/workspaces",
  "/workspace-invitations",
  "/organizations",
  "/data-access-grants",
  "/private-resources",
  "/activity-history",
  "/job-applications",
  "/finance",
  "/owner/finance",
  "/ai"
] as const;

function hasConfiguredDatabaseUrl(): boolean {
  for (const key of ["DATABASE_URL", "DATABASEURL"] as const) {
    const val = process.env[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return true;
    }
  }
  for (const envPath of [resolve(repoRootDir, ".env"), resolve(process.cwd(), ".env")]) {
    if (!existsSync(envPath)) continue;
    const content = readFileSync(envPath, "utf8");
    if (/^(?:DATABASE_URL|DATABASEURL)\s*=\s*\S+/m.test(content)) {
      return true;
    }
  }
  return false;
}

function createApiProxyEntry(): ProxyOptions {
  return {
    target: apiTarget,
    changeOrigin: false,
    configure(proxy) {
      proxy.on("error", (_err, _req, res) => {
        if (res && "writeHead" in res && !res.headersSent) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: "FutureChange API server is currently offline (PostgreSQL / DATABASE_URL not configured)."
            })
          );
        }
      });
    }
  };
}

function createOfflineApiFallbackPlugin(): Plugin {
  return {
    name: "futurechange-offline-api-fallback",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? "/").split("?")[0];
        if (path === "/health") {
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json");
          res.setHeader("Cache-Control", "no-store");
          res.end(
            JSON.stringify({
              status: "offline",
              service: "futurechange-api",
              apiConfigured: false,
              message: "PostgreSQL / DATABASE_URL not configured."
            })
          );
          return;
        }
        if (path === "/health/db") {
          res.statusCode = 503;
          res.setHeader("Content-Type", "application/json");
          res.setHeader("Cache-Control", "no-store");
          res.end(
            JSON.stringify({
              status: "offline",
              database: "unavailable",
              error: "Database connectivity check unavailable while PostgreSQL is not configured."
            })
          );
          return;
        }

        const isApiRoute = API_ROUTE_PREFIXES.some(
          prefix => path === prefix || path.startsWith(`${prefix}/`)
        );
        if (isApiRoute) {
          res.statusCode = 503;
          res.setHeader("Content-Type", "application/json");
          res.setHeader("Cache-Control", "no-store");
          res.end(
            JSON.stringify({
              error: "FutureChange API server is currently offline (PostgreSQL / DATABASE_URL not configured)."
            })
          );
          return;
        }

        next();
      });
    }
  };
}

const apiConfigured = hasConfiguredDatabaseUrl();
const proxyEntries: Record<string, ProxyOptions> = {
  "/health": createApiProxyEntry(),
  "/health/db": createApiProxyEntry(),
  ...Object.fromEntries(API_ROUTE_PREFIXES.map(prefix => [prefix, createApiProxyEntry()]))
};

export default defineConfig({
  plugins: apiConfigured ? [react()] : [react(), createOfflineApiFallbackPlugin()],
  server: {
    host: "0.0.0.0",
    port: webPort,
    allowedHosts: true,
    hmr: disableHmr ? false : undefined,
    proxy: apiConfigured ? proxyEntries : undefined
  }
});
