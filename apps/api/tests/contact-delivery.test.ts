import assert from "node:assert/strict";
import test from "node:test";
import { createEnvContactDeliveryProvider } from "../src/contact-delivery.js";

const envKeys = [
  "NODE_ENV",
  "EMAIL_DELIVERY_WEBHOOK_URL",
  "EMAIL_DELIVERY_API_KEY",
  "SMS_DELIVERY_WEBHOOK_URL",
  "SMS_DELIVERY_API_KEY"
] as const;

async function withEnv(
  values: Partial<Record<(typeof envKeys)[number], string | undefined>>,
  run: () => Promise<void>
): Promise<void> {
  const previous = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  try {
    for (const key of envKeys) {
      const value = values[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await run();
  } finally {
    for (const key of envKeys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    globalThis.fetch = originalFetch;
  }
}

test("production provider rejects non-HTTPS delivery endpoints", async () => {
  await withEnv({
    NODE_ENV: "production",
    EMAIL_DELIVERY_WEBHOOK_URL: "http://email.example.test/send",
    SMS_DELIVERY_WEBHOOK_URL: "http://sms.example.test/send"
  }, async () => {
    const provider = createEnvContactDeliveryProvider();
    assert.equal(provider.isEmailConfigured(), false);
    assert.equal(provider.isSmsConfigured(), false);
    await assert.rejects(
      provider.sendEmailVerification({ to: "person@example.com", code: "123456", purpose: "signup" }),
      /not configured/
    );
    await assert.rejects(
      provider.sendPhoneOtp({ to: "+15551234567", code: "123456", purpose: "login" }),
      /not configured/
    );
  });
});

test("email verification sends the documented webhook payload with bearer authentication", async () => {
  await withEnv({
    NODE_ENV: "production",
    EMAIL_DELIVERY_WEBHOOK_URL: "https://email.example.test/send",
    EMAIL_DELIVERY_API_KEY: "test-email-key"
  }, async () => {
    let captured: { url: string; init?: RequestInit } | undefined;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      captured = { url: String(input), init };
      return new Response(null, { status: 202 });
    }) as typeof fetch;

    const provider = createEnvContactDeliveryProvider();
    assert.equal(provider.isEmailConfigured(), true);
    await provider.sendEmailVerification({
      to: "person@example.com",
      code: "123456",
      purpose: "account_email_verification"
    });

    assert.equal(captured?.url, "https://email.example.test/send");
    assert.equal(captured?.init?.method, "POST");
    assert.equal(new Headers(captured?.init?.headers).get("authorization"), "Bearer test-email-key");
    assert.deepEqual(JSON.parse(String(captured?.init?.body)), {
      channel: "email",
      kind: "verification_code",
      to: "person@example.com",
      code: "123456",
      purpose: "account_email_verification"
    });
  });
});

test("SMS OTP sends the documented payload without requiring an optional API key", async () => {
  await withEnv({
    NODE_ENV: "production",
    SMS_DELIVERY_WEBHOOK_URL: "https://sms.example.test/send"
  }, async () => {
    let capturedBody: unknown;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body));
      return new Response(null, { status: 200 });
    }) as typeof fetch;

    const provider = createEnvContactDeliveryProvider();
    assert.equal(provider.isSmsConfigured(), true);
    await provider.sendPhoneOtp({
      to: "+15551234567",
      code: "654321",
      purpose: "owner_identity"
    });
    assert.deepEqual(capturedBody, {
      channel: "phone",
      kind: "otp_code",
      to: "+15551234567",
      code: "654321",
      purpose: "owner_identity"
    });
  });
});

test("delivery gateway rejection is surfaced to the caller", async () => {
  await withEnv({
    NODE_ENV: "production",
    EMAIL_DELIVERY_WEBHOOK_URL: "https://email.example.test/send"
  }, async () => {
    globalThis.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch;
    const provider = createEnvContactDeliveryProvider();
    await assert.rejects(
      provider.sendEmailVerification({ to: "person@example.com", code: "123456", purpose: "signup" }),
      /rejected request \(503\)/
    );
  });
});

test("localhost HTTP delivery endpoints are accepted only outside production", async () => {
  await withEnv({
    NODE_ENV: "development",
    EMAIL_DELIVERY_WEBHOOK_URL: "http://127.0.0.1:4321/email"
  }, async () => {
    const provider = createEnvContactDeliveryProvider();
    assert.equal(provider.isEmailConfigured(), true);
  });
});
