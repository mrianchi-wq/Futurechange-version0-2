import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { createPaymentGatewayProvider } from "../src/payment-gateway.js";

const ENV_KEYS = [
  "PAYMENT_GATEWAY_MODE",
  "RAZORPAY_KEY_ID",
  "RAZORPAY_KEY_SECRET",
  "RAZORPAY_WEBHOOK_SECRET",
  "PAYMENT_SANDBOX_WEBHOOK_SECRET",
  "BANK_VERIFICATION_WEBHOOK_URL",
  "BANK_VERIFICATION_API_KEY",
  "NODE_ENV"
] as const;

function withEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>, run: () => void): void {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  try {
    for (const key of ENV_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined) process.env[key] = value;
    }
    run();
  } finally {
    for (const key of ENV_KEYS) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("live credentials never advertise a live adapter or create synthetic live orders", () => {
  withEnv({
    PAYMENT_GATEWAY_MODE: "live",
    RAZORPAY_KEY_ID: "rzp_test_or_live_key_id",
    RAZORPAY_KEY_SECRET: "test-secret-value",
    BANK_VERIFICATION_WEBHOOK_URL: "https://bank.example/verify",
    BANK_VERIFICATION_API_KEY: "configured-but-not-integrated"
  }, () => {
    const gateway = createPaymentGatewayProvider();
    assert.equal(gateway.getGatewayMode(), "live");
    assert.equal(gateway.isLiveProviderConfigured(), false);
    assert.equal(gateway.isBankVerificationConfigured(), false);
    assert.throws(
      () => gateway.createOrder({
        internalOrderId: "12345678-1234-1234-1234-123456789012",
        provider: "razorpay_sandbox",
        paymentMethod: "gateway_checkout",
        amountPaise: 10000
      }),
      /real provider order-creation adapter has not been implemented/
    );
  });
});

test("live mode rejects the sandbox payment signature format", () => {
  withEnv({
    PAYMENT_GATEWAY_MODE: "live",
    RAZORPAY_KEY_ID: "rzp_configured_key",
    RAZORPAY_KEY_SECRET: "configured-secret"
  }, () => {
    const gateway = createPaymentGatewayProvider();
    const result = gateway.verifyPaymentSignature({
      provider: "razorpay_sandbox",
      providerOrderId: "order_fake",
      providerPaymentId: "pay_fake",
      signature: "a".repeat(64),
      amountPaise: 10000
    });
    assert.equal(result.valid, false);
    assert.match(result.reason ?? "", /provider-specific signature verifier/);
  });
});

test("live mode rejects generic JSON webhook signatures", () => {
  withEnv({
    PAYMENT_GATEWAY_MODE: "live",
    RAZORPAY_KEY_ID: "rzp_configured_key",
    RAZORPAY_KEY_SECRET: "configured-secret",
    RAZORPAY_WEBHOOK_SECRET: "configured-webhook-secret"
  }, () => {
    const payload = JSON.stringify({ event: "payment.captured" });
    const signature = createHmac("sha256", "configured-webhook-secret").update(payload).digest("hex");
    assert.equal(createPaymentGatewayProvider().verifyWebhookSignature(payload, signature), false);
  });
});

test("sandbox order and sandbox proof verification continue to work", () => {
  withEnv({
    PAYMENT_GATEWAY_MODE: "sandbox",
    PAYMENT_SANDBOX_WEBHOOK_SECRET: "sandbox-secret-at-least-16"
  }, () => {
    const gateway = createPaymentGatewayProvider();
    const order = gateway.createOrder({
      internalOrderId: "12345678-1234-1234-1234-123456789012",
      provider: "razorpay_sandbox",
      paymentMethod: "upi_intent",
      amountPaise: 2500,
      payerUpiId: "demo@upi"
    });
    assert.equal(order.gatewayMode, "sandbox");
    assert.equal(order.liveProviderConfigured, false);
    assert.match(order.providerOrderId, /^order_sbx_/);
    assert.match(order.upiIntentUri ?? "", /^upi:\/\//);

    const proof = gateway.generateSandboxPaymentProof({
      provider: "razorpay_sandbox",
      providerOrderId: order.providerOrderId,
      amountPaise: 2500
    });
    const verified = gateway.verifyPaymentSignature({
      provider: "razorpay_sandbox",
      providerOrderId: order.providerOrderId,
      providerPaymentId: proof.providerPaymentId,
      signature: proof.signature,
      amountPaise: 2500
    });
    assert.equal(verified.valid, true);
  });
});
