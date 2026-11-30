import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { parseTrustProxy, registerHttpSecurity } from "../src/http-security.js";

function buildSecuredApp(options: { allowedOrigins?: string[]; nodeEnv?: string } = {}) {
  const app = Fastify({ logger: false });
  registerHttpSecurity(app, options);
  app.post("/auth/login", async () => ({ ok: true }));
  app.get("/auth/me", async () => ({ ok: true }));
  app.get("/health", async () => ({ status: "ok" }));
  return app;
}

test("rejects cross-site and disallowed Origin on state-changing requests", async () => {
  const app = buildSecuredApp({ allowedOrigins: ["https://app.futurechange.example"], nodeEnv: "production" });
  try {
    const evilOrigin = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { origin: "https://evil.example", host: "api.futurechange.example" },
      payload: {}
    });
    assert.equal(evilOrigin.statusCode, 403);

    const crossSiteFetch = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: {
        origin: "https://app.futurechange.example",
        "sec-fetch-site": "cross-site",
        host: "api.futurechange.example"
      },
      payload: {}
    });
    assert.equal(crossSiteFetch.statusCode, 403);

    const badReferer = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { referer: "https://evil.example/form", host: "api.futurechange.example" },
      payload: {}
    });
    assert.equal(badReferer.statusCode, 403);

    const missingOriginWithCookie = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { cookie: "fc_session=abc", host: "api.futurechange.example" },
      payload: {}
    });
    assert.equal(missingOriginWithCookie.statusCode, 403);
  } finally {
    await app.close();
  }
});

test("allows explicit Origin, sets strict CORS/no-store/security headers, and never emits wildcard", async () => {
  const app = buildSecuredApp({ allowedOrigins: ["https://app.futurechange.example"], nodeEnv: "production" });
  try {
    const allowed = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: {
        origin: "https://app.futurechange.example",
        "sec-fetch-site": "same-site",
        host: "api.futurechange.example"
      },
      payload: {}
    });
    assert.equal(allowed.statusCode, 200);
    assert.equal(allowed.headers["access-control-allow-origin"], "https://app.futurechange.example");
    assert.notEqual(allowed.headers["access-control-allow-origin"], "*");
    assert.equal(allowed.headers["access-control-allow-credentials"], "true");
    assert.equal(allowed.headers["cache-control"], "no-store, max-age=0");
    assert.equal(allowed.headers["x-content-type-options"], "nosniff");
    assert.equal(allowed.headers["x-frame-options"], "DENY");
    assert.equal(allowed.headers["referrer-policy"], "no-referrer");
    assert.ok(String(allowed.headers["strict-transport-security"]).includes("max-age=31536000"));

    const preflightBlocked = await app.inject({
      method: "OPTIONS",
      url: "/auth/login",
      headers: { origin: "https://evil.example", host: "api.futurechange.example" }
    });
    assert.equal(preflightBlocked.statusCode, 403);
  } finally {
    await app.close();
  }
});

test("parseTrustProxy defaults to false and parses numeric hop counts and lists safely", () => {
  assert.equal(parseTrustProxy(undefined), false);
  assert.equal(parseTrustProxy("false"), false);
  assert.equal(parseTrustProxy("1"), 1);
  assert.equal(parseTrustProxy("loopback"), "loopback");
  assert.deepEqual(parseTrustProxy("10.0.0.1, 10.0.0.2"), ["10.0.0.1", "10.0.0.2"]);
});
