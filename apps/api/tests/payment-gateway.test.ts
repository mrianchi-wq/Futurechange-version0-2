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

async function withEnv(
  values: Partial<Record<(typeof ENV_KEYS)[number], string>>,
  run: () => void | Promise<void>
): Promise<void> {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  try {
    for (const key of ENV_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined) process.env[key] = value;
    }
    await run();
  } finally {
    for (const key of ENV_KEYS) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("live credentials do not enable bank verification without a real bank adapter", async () => {
  await withEnv({
    PAYMENT_GATEWAY_MODE: "live",
    RAZORPAY_KEY_ID: "rzp_live_key_id",
    RAZORPAY_KEY_SECRET: "test-secret-value",
    RAZORPAY_WEBHOOK_SECRET: "webhook-secret-value",
    BANK_VERIFICATION_WEBHOOK_URL: "https://bank.example/verify",
    BANK_VERIFICATION_API_KEY: "configured-but-not-integrated"
  }, async () => {
    const gateway = createPaymentGatewayProvider();
    assert.equal(gateway.getGatewayMode(), "live");
    assert.equal(gateway.isLiveProviderConfigured(), true);
    assert.equal(gateway.isBankVerificationConfigured(), false);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      id: "order_live_123",
      amount: 10000,
      currency: "INR",
      status: "created"
    }), { status: 200 })) as typeof fetch;
    try {
      const order = await gateway.createOrder({
        internalOrderId: "12345678-1234-1234-1234-123456789012",
        provider: "razorpay_sandbox",
        paymentMethod: "gateway_checkout",
        amountPaise: 10000
      });
      assert.equal(order.providerOrderId, "order_live_123");
      assert.equal(order.gatewayMode, "live");
      assert.equal(order.checkoutKeyId, "rzp_live_key_id");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("live mode requires a configured Razorpay webhook secret", async () => {
  await withEnv({
    PAYMENT_GATEWAY_MODE: "live",
    RAZORPAY_KEY_ID: "rzp_key",
    RAZORPAY_KEY_SECRET: "secret"
  }, async () => {
    assert.throws(() => createPaymentGatewayProvider().getGatewayMode(), /RAZORPAY_WEBHOOK_SECRET/);
    assert.equal(createPaymentGatewayProvider().isLiveProviderConfigured(), false);
  });
});

test("production live mode refuses Razorpay test credentials", async () => {
  await withEnv({
    NODE_ENV: "production",
    PAYMENT_GATEWAY_MODE: "live",
    RAZORPAY_KEY_ID: "rzp_test_key",
    RAZORPAY_KEY_SECRET: "secret",
    RAZORPAY_WEBHOOK_SECRET: "webhook-secret"
  }, async () => {
    assert.throws(() => createPaymentGatewayProvider().getGatewayMode(), /PAYMENT_GATEWAY_MODE=live requires a Razorpay live key ID/);
  });
});

test("Razorpay payment verification checks checkout HMAC and provider captured status", async () => {
  await withEnv({
    PAYMENT_GATEWAY_MODE: "live",
    RAZORPAY_KEY_ID: "rzp_live_key",
    RAZORPAY_KEY_SECRET: "razorpay-api-secret",
    RAZORPAY_WEBHOOK_SECRET: "razorpay-webhook-secret"
  }, async () => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(JSON.stringify({
        id: "pay_123456",
        order_id: "order_123456",
        amount: 49900,
        currency: "INR",
        status: "captured",
        captured: true
      }), { status: 200 });
    }) as typeof fetch;
    try {
      const signature = createHmac("sha256", "razorpay-api-secret")
        .update("order_123456|pay_123456")
        .digest("hex");
      const result = await createPaymentGatewayProvider().verifyPaymentSignature({
        provider: "razorpay_sandbox",
        providerOrderId: "order_123456",
        providerPaymentId: "pay_123456",
        signature,
        amountPaise: 49900
      });
      assert.deepEqual(result, { valid: true });
      assert.deepEqual(calls, ["https://api.razorpay.com/v1/payments/pay_123456"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("Razorpay webhook-linked payment can be confirmed from provider API without browser signature", async () => {
  await withEnv({
    PAYMENT_GATEWAY_MODE: "live",
    RAZORPAY_KEY_ID: "rzp_live_key",
    RAZORPAY_KEY_SECRET: "razorpay-api-secret",
    RAZORPAY_WEBHOOK_SECRET: "razorpay-webhook-secret"
  }, async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      id: "pay_webhook_123",
      order_id: "order_webhook_123",
      amount: 129900,
      currency: "INR",
      status: "captured",
      captured: true
    }), { status: 200 })) as typeof fetch;
    try {
      const result = await createPaymentGatewayProvider().verifyPaymentSignature({
        provider: "razorpay_sandbox",
        providerOrderId: "order_webhook_123",
        providerPaymentId: "pay_webhook_123",
        amountPaise: 129900
      });
      assert.deepEqual(result, { valid: true });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("Razorpay verification rejects a payment that is not captured", async () => {
  await withEnv({
    PAYMENT_GATEWAY_MODE: "live",
    RAZORPAY_KEY_ID: "rzp_live_key",
    RAZORPAY_KEY_SECRET: "razorpay-api-secret",
    RAZORPAY_WEBHOOK_SECRET: "razorpay-webhook-secret"
  }, async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      id: "pay_123456",
      order_id: "order_123456",
      amount: 49900,
      currency: "INR",
      status: "authorized",
      captured: false
    }), { status: 200 })) as typeof fetch;
    try {
      const signature = createHmac("sha256", "razorpay-api-secret")
        .update("order_123456|pay_123456")
        .digest("hex");
      const result = await createPaymentGatewayProvider().verifyPaymentSignature({
        provider: "razorpay_sandbox",
        providerOrderId: "order_123456",
        providerPaymentId: "pay_123456",
        signature,
        amountPaise: 49900
      });
      assert.equal(result.valid, false);
      assert.match(result.reason ?? "", /not captured/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("live Razorpay webhook verification uses the separate webhook secret", async () => {
  await withEnv({
    PAYMENT_GATEWAY_MODE: "live",
    RAZORPAY_KEY_ID: "rzp_live_key",
    RAZORPAY_KEY_SECRET: "razorpay-api-secret",
    RAZORPAY_WEBHOOK_SECRET: "razorpay-webhook-secret"
  }, async () => {
    const payload = '{ "event" : "payment.captured" }';
    const signature = createHmac("sha256", "razorpay-webhook-secret").update(payload).digest("hex");
    assert.equal(createPaymentGatewayProvider().verifyWebhookSignature(payload, signature), true);
    assert.equal(createPaymentGatewayProvider().verifyWebhookSignature(payload, "a".repeat(64)), false);
  });
});

test("Razorpay test credentials work in hosted production runtime while remaining sandbox-labeled", async () => {
  await withEnv({
    NODE_ENV: "production",
    PAYMENT_GATEWAY_MODE: "sandbox",
    RAZORPAY_KEY_ID: "rzp_test_key",
    RAZORPAY_KEY_SECRET: "razorpay-test-secret",
    RAZORPAY_WEBHOOK_SECRET: "razorpay-test-webhook-secret"
  }, async () => {
    const originalFetch = globalThis.fetch;
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      return new Response(JSON.stringify(call === 1
        ? { id: "order_test_123", amount: 10000, currency: "INR", status: "created" }
        : { id: "pay_test_123", order_id: "order_test_123", amount: 10000, currency: "INR", status: "captured", captured: true }
      ), { status: 200 });
    }) as typeof fetch;
    try {
      const gateway = createPaymentGatewayProvider();
      assert.equal(gateway.getGatewayMode(), "sandbox");
      assert.equal(gateway.isLiveProviderConfigured(), false);
      assert.equal(gateway.isSandboxSimulationEnabled(), false);
      const order = await gateway.createOrder({
        internalOrderId: "12345678-1234-1234-1234-123456789012",
        provider: "razorpay_sandbox",
        paymentMethod: "gateway_checkout",
        amountPaise: 10000
      });
      assert.equal(order.gatewayMode, "sandbox");
      assert.equal(order.liveProviderConfigured, false);
      const webhookPayload = '{ "event" : "payment.captured" }';
      const webhookSignature = createHmac("sha256", "razorpay-test-webhook-secret")
        .update(webhookPayload)
        .digest("hex");
      assert.equal(gateway.verifyWebhookSignature(webhookPayload, webhookSignature), true);
      const signature = createHmac("sha256", "razorpay-test-secret")
        .update("order_test_123|pay_test_123")
        .digest("hex");
      const verified = await gateway.verifyPaymentSignature({
        provider: "razorpay_sandbox",
        providerOrderId: "order_test_123",
        providerPaymentId: "pay_test_123",
        signature,
        amountPaise: 10000
      });
      assert.deepEqual(verified, { valid: true });
      assert.equal(call, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("sandbox order and sandbox proof verification continue to work", async () => {
  await withEnv({
    PAYMENT_GATEWAY_MODE: "sandbox",
    PAYMENT_SANDBOX_WEBHOOK_SECRET: "sandbox-secret-at-least-16"
  }, async () => {
    const gateway = createPaymentGatewayProvider();
    const order = await gateway.createOrder({
      internalOrderId: "12345678-1234-1234-1234-123456789012",
      provider: "razorpay_sandbox",
      paymentMethod: "upi_intent",
      amountPaise: 2500,
      payerUpiId: "demo@upi"
    });
    assert.equal(order.gatewayMode, "sandbox");
    assert.equal(order.liveProviderConfigured, false);
    assert.equal(gateway.isSandboxSimulationEnabled(), true);
    assert.match(order.providerOrderId, /^order_sbx_/);

    const proof = gateway.generateSandboxPaymentProof({
      provider: "razorpay_sandbox",
      providerOrderId: order.providerOrderId,
      amountPaise: 2500
    });
    const verified = await gateway.verifyPaymentSignature({
      provider: "razorpay_sandbox",
      providerOrderId: order.providerOrderId,
      providerPaymentId: proof.providerPaymentId,
      signature: proof.signature,
      amountPaise: 2500
    });
    assert.equal(verified.valid, true);
  });
});


test("production refuses synthetic sandbox order creation without a live provider", async () => {
  await withEnv({
    NODE_ENV: "production",
    PAYMENT_GATEWAY_MODE: "sandbox",
    PAYMENT_SANDBOX_WEBHOOK_SECRET: "sandbox-secret-at-least-16"
  }, async () => {
    const gateway = createPaymentGatewayProvider();
    assert.equal(gateway.isSandboxSimulationEnabled(), false);
    await assert.rejects(
      gateway.createOrder({
        internalOrderId: "12345678-1234-1234-1234-123456789012",
        provider: "razorpay_sandbox",
        paymentMethod: "gateway_checkout",
        amountPaise: 2500
      }),
      /Production payment orders require a configured Razorpay live provider/
    );
    const verification = await gateway.verifyPaymentSignature({
      provider: "razorpay_sandbox",
      providerOrderId: "order_sbx_123",
      providerPaymentId: "pay_sbx_123",
      signature: "a".repeat(64),
      amountPaise: 2500
    });
    assert.equal(verification.valid, false);
    assert.match(verification.reason ?? "", /Production payments require independent confirmation/);
  });
});

test("Razorpay refund API is idempotent and validates provider response", async () => {
  await withEnv({
    PAYMENT_GATEWAY_MODE: "sandbox",
    RAZORPAY_KEY_ID: "rzp_test_key",
    RAZORPAY_KEY_SECRET: "razorpay-test-secret",
    RAZORPAY_WEBHOOK_SECRET: "razorpay-test-webhook-secret"
  }, async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string; idempotency: string | null }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        idempotency: new Headers(init?.headers).get("X-Refund-Idempotency")
      });
      return new Response(JSON.stringify({
        id: "rfnd_test123456",
        payment_id: "pay_test_123",
        amount: 10000,
        currency: "INR",
        status: "processed"
      }), { status: 200 });
    }) as typeof fetch;
    try {
      const gateway = createPaymentGatewayProvider();
      const refund = await gateway.refundPayment({
        provider: "razorpay_sandbox",
        providerPaymentId: "pay_test_123",
        amountPaise: 10000,
        idempotencyKey: "fc_refund_order123"
      });
      assert.deepEqual(refund, {
        refundId: "rfnd_test123456",
        paymentId: "pay_test_123",
        amountPaise: 10000,
        status: "processed"
      });
      assert.equal(calls[0]?.url, "https://api.razorpay.com/v1/payments/pay_test_123/refund");
      assert.equal(calls[0]?.method, "POST");
      assert.equal(calls[0]?.idempotency, "fc_refund_order123");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("Razorpay refund adapter rejects invalid idempotency keys and synthetic providers", async () => {
  await withEnv({
    PAYMENT_GATEWAY_MODE: "sandbox",
    RAZORPAY_KEY_ID: "rzp_test_key",
    RAZORPAY_KEY_SECRET: "razorpay-test-secret",
    RAZORPAY_WEBHOOK_SECRET: "razorpay-test-webhook-secret"
  }, async () => {
    const gateway = createPaymentGatewayProvider();
    await assert.rejects(
      gateway.refundPayment({
        provider: "razorpay_sandbox",
        providerPaymentId: "pay_test_123",
        amountPaise: 10000,
        idempotencyKey: "bad:key"
      }),
      /Refund idempotency key/
    );
    await assert.rejects(
      gateway.refundPayment({
        provider: "cashfree_sandbox",
        providerPaymentId: "pay_test_123",
        amountPaise: 10000,
        idempotencyKey: "fc_refund_order123"
      }),
      /unavailable for synthetic or unsupported/
    );
  });
});

test("unknown payment gateway mode is rejected instead of silently falling back to sandbox", async () => {
  await withEnv({ PAYMENT_GATEWAY_MODE: "production-live-ish" }, async () => {
    assert.throws(
      () => createPaymentGatewayProvider().getGatewayMode(),
      /PAYMENT_GATEWAY_MODE must be either sandbox or live/
    );
  });
});
