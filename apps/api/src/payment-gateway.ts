import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IndianPaymentMethod, PaymentProvider } from "@futurechange/shared";

const EPHEMERAL_SANDBOX_SECRET = randomBytes(32).toString("hex");
const RAZORPAY_API_BASE = "https://api.razorpay.com/v1";

export interface GatewayOrderDetails {
  providerOrderId: string;
  gatewayMode: "sandbox" | "live";
  liveProviderConfigured: boolean;
  upiIntentUri?: string;
  checkoutKeyId?: string;
  checkoutInstructions: string;
}

export interface PaymentVerificationInput {
  provider: PaymentProvider;
  providerOrderId: string;
  providerPaymentId: string;
  signature?: string;
  amountPaise: number;
}

export interface PaymentVerificationResult {
  valid: boolean;
  retryable?: boolean;
  reason?: string;
}

export interface ProviderRefundResult {
  refundId: string;
  paymentId: string;
  amountPaise: number;
  status: "processed" | "pending" | "failed";
}

export interface PaymentGatewayProvider {
  getGatewayMode(): "sandbox" | "live";
  isLiveProviderConfigured(): boolean;
  isSandboxSimulationEnabled(): boolean;
  isBankVerificationConfigured(): boolean;
  createOrder(params: {
    internalOrderId: string;
    provider: PaymentProvider;
    paymentMethod: IndianPaymentMethod;
    amountPaise: number;
    payerUpiId?: string | null;
  }): Promise<GatewayOrderDetails>;
  verifyPaymentSignature(input: PaymentVerificationInput): Promise<PaymentVerificationResult>;
  refundPayment(input: {
    provider: PaymentProvider;
    providerPaymentId: string;
    amountPaise: number;
    idempotencyKey: string;
  }): Promise<ProviderRefundResult>;
  fetchRefund(refundId: string): Promise<ProviderRefundResult>;
  verifyWebhookSignature(rawPayload: string, providedSignature: string): boolean;
  generateSandboxPaymentProof(params: {
    provider: PaymentProvider;
    providerOrderId: string;
    amountPaise: number;
  }): { providerPaymentId: string; signature: string; utrOrBankRef: string };
}

type RazorpayOrderResponse = {
  id?: string;
  amount?: number;
  currency?: string;
  status?: string;
  receipt?: string;
};

type RazorpayPaymentResponse = {
  id?: string;
  order_id?: string;
  amount?: number;
  currency?: string;
  status?: string;
  captured?: boolean;
};

type RazorpayRefundResponse = {
  id?: string;
  payment_id?: string;
  amount?: number;
  currency?: string;
  status?: string;
};

function resolveGatewaySigningSecret(): {
  secret: string;
  mode: "sandbox" | "live";
  liveConfigured: boolean;
  razorpayApiMode: "test" | "live" | null;
} {
  const modeEnv = process.env.PAYMENT_GATEWAY_MODE?.trim().toLowerCase();
  const razorpaySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  const razorpayKeyId = process.env.RAZORPAY_KEY_ID?.trim();
  const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim();
  const sandboxSecret = process.env.PAYMENT_SANDBOX_WEBHOOK_SECRET?.trim();
  if (modeEnv && modeEnv !== "live" && modeEnv !== "sandbox") {
    throw new Error("PAYMENT_GATEWAY_MODE must be either sandbox or live.");
  }
  const anyRazorpayCredential = Boolean(razorpaySecret || razorpayKeyId || webhookSecret);
  const allRazorpayCredentials = Boolean(razorpaySecret && razorpayKeyId && webhookSecret);

  if (modeEnv === "live") {
    if (!allRazorpayCredentials || !razorpaySecret || !razorpayKeyId || !webhookSecret) {
      throw new Error(
        "PAYMENT_GATEWAY_MODE=live requires RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, and RAZORPAY_WEBHOOK_SECRET."
      );
    }
    if (!razorpayKeyId.startsWith("rzp_live_")) {
      throw new Error("PAYMENT_GATEWAY_MODE=live requires a Razorpay live key ID (rzp_live_...). Test keys cannot process production payments.");
    }
    return { secret: razorpaySecret, mode: "live", liveConfigured: true, razorpayApiMode: "live" };
  }

  if (anyRazorpayCredential && !allRazorpayCredentials) {
    throw new Error("Razorpay test adapter requires KEY_ID, KEY_SECRET, and WEBHOOK_SECRET together.");
  }
  if (allRazorpayCredentials && !razorpayKeyId?.startsWith("rzp_test_")) {
    throw new Error("Sandbox mode accepts only Razorpay test key IDs (rzp_test_...). Use live mode with an rzp_live_ key for production.");
  }
  // Hosted services run with NODE_ENV=production for secure server defaults.
  // Explicit Razorpay test credentials remain sandbox-only and cannot enable live payments.
  if (allRazorpayCredentials && razorpayKeyId?.startsWith("rzp_test_")) {
    return {
      secret: razorpaySecret!,
      mode: "sandbox",
      liveConfigured: false,
      razorpayApiMode: "test"
    };
  }

  if (sandboxSecret && sandboxSecret.length >= 16) {
    return {
      secret: sandboxSecret,
      mode: "sandbox",
      liveConfigured: false,
      razorpayApiMode: allRazorpayCredentials ? "test" : null
    };
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("PAYMENT_SANDBOX_WEBHOOK_SECRET must be configured before starting in production.");
  }
  return {
    secret: EPHEMERAL_SANDBOX_SECRET,
    mode: "sandbox",
    liveConfigured: false,
    razorpayApiMode: allRazorpayCredentials ? "test" : null
  };
}
function safeHexHmacEquals(expectedHex: string, providedHex: string): boolean {
  const cleanProvided = providedHex.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanProvided)) return false;
  const left = Buffer.from(expectedHex, "hex");
  const right = Buffer.from(cleanProvided, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

function razorpayAuthorization(): string {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim();
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!keyId || !keySecret) throw new Error("Razorpay API credentials are not configured.");
  return `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`;
}

async function razorpayRequest<T>(path: string, init: RequestInit): Promise<T> {
  const response = await fetch(`${RAZORPAY_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: razorpayAuthorization(),
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers
    },
    signal: AbortSignal.timeout(10_000)
  });
  const payload = await response.json().catch(() => null) as (T & { error?: { description?: string } }) | null;
  if (!response.ok || !payload) {
    const providerMessage = payload && "error" in payload ? payload.error?.description : undefined;
    throw new Error(providerMessage || `Razorpay API request failed (HTTP ${response.status}).`);
  }
  return payload;
}

export function createPaymentGatewayProvider(): PaymentGatewayProvider {
  return {
    getGatewayMode() {
      return resolveGatewaySigningSecret().mode;
    },
    isLiveProviderConfigured() {
      try {
        return resolveGatewaySigningSecret().mode === "live";
      } catch {
        return false;
      }
    },
    isSandboxSimulationEnabled() {
      try {
        const settings = resolveGatewaySigningSecret();
        return settings.mode === "sandbox" && settings.razorpayApiMode === null && process.env.NODE_ENV !== "production";
      } catch {
        return false;
      }
    },
    // Bank-account ownership verification is a separate integration and remains disabled.
    isBankVerificationConfigured() {
      return false;
    },
    async createOrder({ internalOrderId, provider, amountPaise }) {
      const { mode, razorpayApiMode } = resolveGatewaySigningSecret();
      if (razorpayApiMode) {
        if (provider !== "razorpay_sandbox") {
          throw new Error("Only Razorpay is available when the Razorpay provider adapter is configured.");
        }
        if (!Number.isSafeInteger(amountPaise) || amountPaise < 100) {
          throw new Error("Razorpay order amount must be a positive integer in paise.");
        }
        const result = await razorpayRequest<RazorpayOrderResponse>("/orders", {
          method: "POST",
          body: JSON.stringify({
            amount: amountPaise,
            currency: "INR",
            receipt: internalOrderId,
            notes: { futurechange_order_id: internalOrderId }
          })
        });
        if (!result.id || result.amount !== amountPaise || result.currency !== "INR" || result.status !== "created") {
          throw new Error("Razorpay returned an order that did not match the requested amount and currency.");
        }
        return {
          providerOrderId: result.id,
          gatewayMode: mode,
          liveProviderConfigured: mode === "live",
          checkoutKeyId: process.env.RAZORPAY_KEY_ID?.trim(),
          checkoutInstructions: "Complete checkout using the Razorpay order ID. FutureChange activates access only after provider-side payment verification."
        };
      }

      if (process.env.NODE_ENV === "production") {
        throw new Error("Production payment orders require a configured Razorpay live provider. Synthetic sandbox orders are disabled.");
      }

      const suffix = randomBytes(6).toString("hex");
      const prefix =
        provider === "indian_bank_neft_imps"
          ? "fc_bank"
          : provider === "upi_collect_sandbox"
            ? "fc_upi"
            : provider === "cashfree_sandbox"
              ? "cf_sbx"
              : "order_sbx";
      const providerOrderId = `${prefix}_${internalOrderId.slice(0, 8)}_${suffix}`;
      const amountInr = (amountPaise / 100).toFixed(2);
      return {
        providerOrderId,
        gatewayMode: "sandbox",
        liveProviderConfigured: false,
        checkoutInstructions:
          `Sandbox checkout order ${providerOrderId} for INR ${amountInr}. Complete sandbox authorization and cryptographic verification; no real money is debited.`
      };
    },
    async verifyPaymentSignature({ provider, providerOrderId, providerPaymentId, signature, amountPaise }) {
      if (!providerOrderId || !providerPaymentId) {
        return { valid: false, reason: "Missing gateway order ID or payment ID." };
      }
      const { secret, mode, razorpayApiMode } = resolveGatewaySigningSecret();
      if (razorpayApiMode) {
        if (provider !== "razorpay_sandbox") {
          return { valid: false, reason: "No live verification adapter exists for the selected provider." };
        }
        if (signature) {
          const razorpaySecret = process.env.RAZORPAY_KEY_SECRET?.trim() ?? "";
          const expected = createHmac("sha256", razorpaySecret)
            .update(`${providerOrderId}|${providerPaymentId}`, "utf8")
            .digest("hex");
          if (!safeHexHmacEquals(expected, signature)) {
            return { valid: false, reason: "Razorpay checkout signature verification failed." };
          }
        }
        // When the payment ID came from an authenticated Razorpay webhook, the provider API
        // lookup is the independent proof; the user does not need to resubmit a browser signature.
        try {
          const payment = await razorpayRequest<RazorpayPaymentResponse>(
            `/payments/${encodeURIComponent(providerPaymentId)}`,
            { method: "GET" }
          );
          if (payment.id !== providerPaymentId || payment.order_id !== providerOrderId) {
            return { valid: false, reason: "Razorpay payment ID or order ID does not match this checkout." };
          }
          if (payment.amount !== amountPaise || payment.currency !== "INR") {
            return { valid: false, reason: "Razorpay payment amount or currency does not match the stored order." };
          }
          if (payment.status === "failed") {
            return { valid: false, reason: "Razorpay confirms that this payment failed." };
          }
          if (payment.status !== "captured" || payment.captured !== true) {
            return {
              valid: false,
              retryable: true,
              reason: "Razorpay has not captured this payment yet. Keep the subscription pending and check again."
            };
          }
          return { valid: true };
        } catch {
          return {
            valid: false,
            retryable: true,
            reason: "Unable to independently confirm the payment with Razorpay. Keep the order pending and retry."
          };
        }
      }
      if (process.env.NODE_ENV === "production") {
        return { valid: false, reason: "Production payments require independent confirmation from a configured Razorpay provider. Sandbox proofs are not accepted." };
      }
      if (!signature) {
        return { valid: false, reason: "Sandbox payment verification requires its cryptographic proof." };
      }
      const expected = createHmac("sha256", secret)
        .update(`${providerOrderId}|${providerPaymentId}|${amountPaise}`, "utf8")
        .digest("hex");
      if (!safeHexHmacEquals(expected, signature)) {
        return { valid: false, reason: "Sandbox HMAC signature verification failed." };
      }
      return { valid: true };
    },
    async refundPayment({ provider, providerPaymentId, amountPaise, idempotencyKey }) {
      const { razorpayApiMode } = resolveGatewaySigningSecret();
      if (!razorpayApiMode || provider !== "razorpay_sandbox") {
        throw new Error("A provider-backed Razorpay refund is unavailable for synthetic or unsupported payment providers.");
      }
      if (!providerPaymentId || !Number.isSafeInteger(amountPaise) || amountPaise < 100) {
        throw new Error("A valid captured Razorpay payment ID and refund amount in paise are required.");
      }
      if (!/^[A-Za-z0-9_-]{10,64}$/.test(idempotencyKey)) {
        throw new Error("Refund idempotency key must contain 10-64 letters, numbers, underscores, or hyphens.");
      }
      const refund = await razorpayRequest<RazorpayRefundResponse>(
        `/payments/${encodeURIComponent(providerPaymentId)}/refund`,
        {
          method: "POST",
          headers: { "X-Refund-Idempotency": idempotencyKey },
          body: JSON.stringify({ amount: amountPaise })
        }
      );
      if (!refund.id || refund.payment_id !== providerPaymentId || refund.amount !== amountPaise || refund.currency !== "INR") {
        throw new Error("Razorpay refund response did not match the requested payment, amount, and currency.");
      }
      const status = refund.status === "processed" ? "processed" : refund.status === "failed" ? "failed" : "pending";
      return { refundId: refund.id, paymentId: providerPaymentId, amountPaise, status };
    },
    async fetchRefund(refundId) {
      const { razorpayApiMode } = resolveGatewaySigningSecret();
      if (!razorpayApiMode) throw new Error("Razorpay refund lookup requires configured Razorpay API credentials.");
      if (!/^rfnd_[A-Za-z0-9]+$/.test(refundId)) throw new Error("Invalid Razorpay refund ID.");
      const refund = await razorpayRequest<RazorpayRefundResponse>(`/refunds/${encodeURIComponent(refundId)}`, { method: "GET" });
      if (!refund.id || !refund.payment_id || typeof refund.amount !== "number" ||
          !Number.isSafeInteger(refund.amount) || refund.amount <= 0 || refund.currency !== "INR") {
        throw new Error("Razorpay returned an incomplete refund record.");
      }
      const status = refund.status === "processed" ? "processed" : refund.status === "failed" ? "failed" : "pending";
      return { refundId: refund.id, paymentId: refund.payment_id, amountPaise: refund.amount, status };
    },
    verifyWebhookSignature(rawPayload, providedSignature) {
      const { secret, razorpayApiMode } = resolveGatewaySigningSecret();
      const webhookSecret = razorpayApiMode
        ? process.env.RAZORPAY_WEBHOOK_SECRET?.trim()
        : process.env.PAYMENT_SANDBOX_WEBHOOK_SECRET?.trim() || secret;
      if (!webhookSecret) return false;
      const expected = createHmac("sha256", webhookSecret).update(rawPayload, "utf8").digest("hex");
      return safeHexHmacEquals(expected, providedSignature);
    },
    generateSandboxPaymentProof({ provider, providerOrderId, amountPaise }) {
      const { secret, mode } = resolveGatewaySigningSecret();
      if (mode !== "sandbox" || process.env.NODE_ENV === "production") {
        throw new Error("Sandbox payment simulation is disabled outside non-production sandbox mode.");
      }
      const prefix = provider === "indian_bank_neft_imps" ? "utr_sbx" : "pay_sbx";
      const providerPaymentId = `${prefix}_${randomBytes(8).toString("hex")}`;
      const signature = createHmac("sha256", secret)
        .update(`${providerOrderId}|${providerPaymentId}|${amountPaise}`, "utf8")
        .digest("hex");
      const utrOrBankRef = `SBXUTR${Date.now()}${randomBytes(2).toString("hex").toUpperCase()}`;
      return { providerPaymentId, signature, utrOrBankRef };
    }
  };
}
