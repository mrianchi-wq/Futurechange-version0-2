import { defineConfig, type ProxyOptions } from "vite";
import react from "@vitejs/plugin-react";

const apiTarget = `http://127.0.0.1:${Number(process.env.API_PORT ?? 4000)}`;
const rawPort =
  process.env.WEB_PORT ??
  (process.env.PORT && process.env.PORT !== process.env.NGINX_PORT ? process.env.PORT : undefined) ??
  process.env.DEFAULT_APP_PORT ??
  3000;
const webPort = Number(rawPort);
const disableHmr = Boolean(process.env.APPLET_ID) || process.env.DISABLE_HMR === "true";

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

export default defineConfig({
  plugins: [react()],
  server: {
    host: "0.0.0.0",
    port: webPort,
    allowedHosts: true,
    hmr: disableHmr ? false : undefined,
    proxy: {
      "/auth": createApiProxyEntry(),
      "/workspaces": createApiProxyEntry(),
      "/workspace-invitations": createApiProxyEntry(),
      "/organizations": createApiProxyEntry(),
      "/data-access-grants": createApiProxyEntry(),
      "/private-resources": createApiProxyEntry(),
      "/activity-history": createApiProxyEntry(),
      "/job-applications": createApiProxyEntry(),
      "/ai": createApiProxyEntry(),
      "/health": createApiProxyEntry()
    }
  }
});
