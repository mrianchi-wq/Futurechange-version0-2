import type { FastifyInstance, FastifyRequest } from "fastify";

export type HttpSecurityOptions = {
  allowedOrigins?: string[];
  nodeEnv?: string;
};

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function normalizeOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function parseTrustProxy(raw: string | undefined): boolean | number | string | string[] {
  const value = raw?.trim();
  if (!value || value === "false") return false;
  if (value === "true") return true;
  if (/^\d+$/.test(value)) return Number(value);
  if (value.includes(",")) {
    return value.split(",").map(item => item.trim()).filter(Boolean);
  }
  return value;
}

export function resolveAllowedOrigins(rawOrigins: string | undefined, nodeEnv: string | undefined): Set<string> {
  const set = new Set<string>();
  if (rawOrigins) {
    for (const part of rawOrigins.split(",")) {
      const normalized = normalizeOrigin(part.trim());
      if (normalized) set.add(normalized);
    }
  }
  if (nodeEnv !== "production") {
    for (const devOrigin of [
      "http://localhost:5173",
      "http://127.0.0.1:5173",
      "http://localhost:3000",
      "http://127.0.0.1:3000"
    ]) {
      set.add(devOrigin);
    }
  }
  return set;
}

function requestSelfOrigin(request: FastifyRequest): string | null {
  const host = typeof request.headers.host === "string" ? request.headers.host.trim() : "";
  if (!host || /[\s\\/@]/.test(host)) return null;
  const protoHeader = request.headers["x-forwarded-proto"];
  const rawProto = Array.isArray(protoHeader) ? protoHeader[0] : protoHeader;
  const proto = rawProto === "https" || request.protocol === "https" ? "https" : "http";
  return normalizeOrigin(`${proto}://${host}`);
}

function isOriginAllowed(origin: string, request: FastifyRequest, allowedOrigins: Set<string>): boolean {
  if (allowedOrigins.has(origin)) return true;
  const selfOrigin = requestSelfOrigin(request);
  return selfOrigin !== null && origin === selfOrigin;
}

export function registerHttpSecurity(app: FastifyInstance, options: HttpSecurityOptions = {}): void {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV;
  const allowedOrigins = options.allowedOrigins
    ? new Set(options.allowedOrigins.map(o => normalizeOrigin(o)).filter((o): o is string => o !== null))
    : resolveAllowedOrigins(process.env.ALLOWED_ORIGINS, nodeEnv);

  app.addHook("onRequest", async (request, reply) => {
    const rawOrigin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
    const parsedOrigin = normalizeOrigin(rawOrigin);

    if (rawOrigin !== undefined) {
      if (!parsedOrigin || !isOriginAllowed(parsedOrigin, request, allowedOrigins)) {
        if (request.method === "OPTIONS" || MUTATING_METHODS.has(request.method)) {
          return reply.code(403).send({ error: "Origin is not authorized for this request." });
        }
      } else {
        reply.header("Access-Control-Allow-Origin", parsedOrigin);
        reply.header("Access-Control-Allow-Credentials", "true");
        reply.header("Vary", "Origin");
      }
    }

    if (request.method === "OPTIONS") {
      if (!parsedOrigin || !isOriginAllowed(parsedOrigin, request, allowedOrigins)) {
        return reply.code(403).send({ error: "Preflight origin is not authorized." });
      }
      reply.header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
      reply.header("Access-Control-Allow-Headers", "Content-Type, X-Requested-With");
      return reply.code(204).send();
    }

    if (MUTATING_METHODS.has(request.method)) {
      const fetchSiteHeader = request.headers["sec-fetch-site"];
      const fetchSite = Array.isArray(fetchSiteHeader) ? fetchSiteHeader[0] : fetchSiteHeader;
      if (fetchSite === "cross-site") {
        return reply.code(403).send({ error: "Cross-site state-changing requests are blocked." });
      }

      if (rawOrigin !== undefined) {
        if (!parsedOrigin || !isOriginAllowed(parsedOrigin, request, allowedOrigins)) {
          return reply.code(403).send({ error: "Origin validation failed." });
        }
      } else {
        const rawReferer = typeof request.headers.referer === "string" ? request.headers.referer : undefined;
        const refererOrigin = normalizeOrigin(rawReferer);
        if (rawReferer !== undefined) {
          if (!refererOrigin || !isOriginAllowed(refererOrigin, request, allowedOrigins)) {
            return reply.code(403).send({ error: "Referer validation failed." });
          }
        } else if (request.headers.cookie) {
          const hasSameOriginFetchSite = fetchSite === "same-origin";
          const requestedWith = request.headers["x-requested-with"];
          const hasRequestedWith = typeof requestedWith === "string" && requestedWith.trim().length > 0;
          if (!hasSameOriginFetchSite && !hasRequestedWith) {
            return reply.code(403).send({ error: "CSRF validation requires an allowed Origin or X-Requested-With header." });
          }
        }
      }
    }
  });

  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (nodeEnv === "production") {
      reply.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }

    const urlPath = request.url.split("?")[0];
    const isApiPath =
      urlPath.startsWith("/health") ||
      urlPath.startsWith("/auth") ||
      urlPath.startsWith("/workspaces") ||
      urlPath.startsWith("/workspace-invitations") ||
      urlPath.startsWith("/organizations") ||
      urlPath.startsWith("/data-access-grants") ||
      urlPath.startsWith("/private-resources") ||
      urlPath.startsWith("/activity-history") ||
      urlPath.startsWith("/job-applications") ||
      urlPath.startsWith("/finance") ||
      urlPath.startsWith("/owner/finance") ||
      urlPath.startsWith("/ai");

    reply.header(
      "Content-Security-Policy",
      isApiPath
        ? "default-src 'none'; frame-ancestors 'none'"
        : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; connect-src 'self' https: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
    );

    if (isApiPath) {
      reply.header("Cache-Control", "no-store, max-age=0");
      reply.header("Pragma", "no-cache");
    }
    return payload;
  });
}
