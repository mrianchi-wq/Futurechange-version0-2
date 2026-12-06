import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import testCase from "node:test";
import {
  createRazorpayXPayout,
  createRazorpayXBankValidation,
  isRazorpayXConfigured,
  verifyRazorpayXWebhookSignature
} from "../src/razorpayx-provider.js";

const KEYS = ["RAZORPAYX_KEY_ID","RAZORPAYX_KEY_SECRET","RAZORPAYX_SOURCE_ACCOUNT_NUMBER","RAZORPAYX_WEBHOOK_SECRET","RAZORPAYX_LIVE_PAYOUTS_ENABLED","RAZORPAYX_LIVE_VALIDATION_ENABLED","RAZORPAYX_ACCOUNT_VALIDATION_PRODUCT"] as const;
async function withRazorpayXEnv(values: Partial<Record<(typeof KEYS)[number], string>>, run: () => Promise<void>) {
  const previous = Object.fromEntries(KEYS.map(key => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  try {
    for (const key of KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(values)) if (value !== undefined) process.env[key] = value;
    await run();
  } finally {
    for (const key of KEYS) {
      const value = previous[key];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    globalThis.fetch = originalFetch;
  }
}

testCase("RazorpayX stays disabled until all server credentials are present", async () => {
  await withRazorpayXEnv({ RAZORPAYX_KEY_ID: "placeholder" }, async () => {
    assert.equal(isRazorpayXConfigured(), false);
  });
});

testCase("RazorpayX refuses payout requests unless the separate live payout gate is enabled", async () => {
  await withRazorpayXEnv({
    RAZORPAYX_KEY_ID: "placeholder",
    RAZORPAYX_KEY_SECRET: "placeholder",
    RAZORPAYX_SOURCE_ACCOUNT_NUMBER: "source-placeholder",
    RAZORPAYX_WEBHOOK_SECRET: "placeholder"
  }, async () => {
    let networkCalled = false;
    globalThis.fetch = (async () => {
      networkCalled = true;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    await assert.rejects(createRazorpayXPayout({
      fundAccountId: "fa_123456789", amountPaise: 12500, mode: "UPI",
      referenceId: "FC-WITHDRAWAL-123", idempotencyKey: "fcw_123456789"
    }), /not been explicitly enabled/);
    assert.equal(networkCalled, false);
  });
});

testCase("RazorpayX creates a payout with provider idempotency and validates its response", async () => {
  await withRazorpayXEnv({
    RAZORPAYX_KEY_ID: "placeholder",
    RAZORPAYX_KEY_SECRET: "placeholder",
    RAZORPAYX_SOURCE_ACCOUNT_NUMBER: "source-placeholder",
    RAZORPAYX_WEBHOOK_SECRET: "placeholder",
    RAZORPAYX_LIVE_PAYOUTS_ENABLED: "true"
  }, async () => {
    let requestUrl = "";
    let requestHeaders = new Headers();
    let requestBody: Record<string, unknown> = {};
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requestUrl = String(input);
      requestHeaders = new Headers(init?.headers);
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ id: "pout_123456789", status: "processing", amount: 12500, currency: "INR", utr: null }), { status: 200 });
    }) as typeof fetch;
    const result = await createRazorpayXPayout({
      fundAccountId: "fa_123456789", amountPaise: 12500, mode: "UPI",
      referenceId: "FC-WITHDRAWAL-123", idempotencyKey: "fcw_123456789"
    });
    assert.equal(requestUrl, "https://api.razorpay.com/v1/payouts");
    assert.equal(requestHeaders.get("X-Payout-Idempotency"), "fcw_123456789");
    assert.equal(requestBody.account_number, "source-placeholder");
    assert.equal(requestBody.fund_account_id, "fa_123456789");
    assert.equal(result.status, "processing");
    assert.equal(result.utr, null);
  });
});

testCase("RazorpayX rejects invalid payout amounts and idempotency keys before network calls", async () => {
  await withRazorpayXEnv({
    RAZORPAYX_KEY_ID: "placeholder", RAZORPAYX_KEY_SECRET: "placeholder",
    RAZORPAYX_SOURCE_ACCOUNT_NUMBER: "source-placeholder", RAZORPAYX_WEBHOOK_SECRET: "placeholder",
    RAZORPAYX_LIVE_PAYOUTS_ENABLED: "true"
  }, async () => {
    await assert.rejects(createRazorpayXPayout({ fundAccountId: "fa_123456789", amountPaise: 99, mode: "UPI", referenceId: "FC-1", idempotencyKey: "fcw_1234" }), /at least ₹1/);
    await assert.rejects(createRazorpayXPayout({ fundAccountId: "fa_123456789", amountPaise: 100, mode: "UPI", referenceId: "FC-1", idempotencyKey: "bad:key" }), /idempotency key/);
  });
});

testCase("RazorpayX validation only returns provider-supplied beneficiary status", async () => {
  await withRazorpayXEnv({
    RAZORPAYX_KEY_ID: "placeholder", RAZORPAYX_KEY_SECRET: "placeholder",
    RAZORPAYX_SOURCE_ACCOUNT_NUMBER: "source-placeholder", RAZORPAYX_WEBHOOK_SECRET: "placeholder",
    RAZORPAYX_LIVE_VALIDATION_ENABLED: "true", RAZORPAYX_ACCOUNT_VALIDATION_PRODUCT: "razorpayx_lite"
  }, async () => {
    let body: Record<string, unknown> = {};
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        id: "fav_123456789", status: "completed", fund_account: { id: "fa_123456789" },
        validation_results: { account_status: "active", registered_name: "Test Beneficiary", name_match_score: 98, details: "valid" },
        utr: "TEST-REFERENCE"
      }), { status: 200 });
    }) as typeof fetch;
    const result = await createRazorpayXBankValidation("fa_123456789", "FC-BENEFICIARY-123");
    assert.equal(body.source_account_number, "source-placeholder");
    assert.deepEqual(body.fund_account, { id: "fa_123456789" });
    assert.equal(result.status, "completed");
    assert.equal(result.accountStatus, "active");
    assert.equal(result.nameMatchScore, 98);
  });
});

testCase("RazorpayX webhook signature verification checks HMAC", async () => {
  await withRazorpayXEnv({ RAZORPAYX_WEBHOOK_SECRET: "webhook-placeholder" }, async () => {
    const payload = '{"event":"payout.processed"}';
    const signature = createHmac("sha256", "webhook-placeholder").update(payload).digest("hex");
    assert.equal(verifyRazorpayXWebhookSignature(payload, signature), true);
    assert.equal(verifyRazorpayXWebhookSignature(payload, "a".repeat(64)), false);
  });
});
