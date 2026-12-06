import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IndianPaymentMethod, PaymentProvider } from "@futurechange/shared";

const EPHEMERAL_SANDBOX_SECRET = randomBytes(32).toString("hex");

export interface GatewayOrderDetails {
  providerOrderId: string;
  gatewayMode: "sandbox" | "live";
  liveProviderConfigured: boolean;
  upiIntentUri?: string;
  checkoutInstructions: string;
}

export interface PaymentVerificationInput {
  provider: PaymentProvider;
  providerOrderId: string;
  providerPaymentId: string;
  signature: string;
  amountPaise: number;
}

export interface PaymentVerificationResult {
  valid: boolean;
  reason?: string;
}

export interface PaymentGatewayProvider {
  getGatewayMode(): "sandbox" | "live";
  isLiveProviderConfigured(): boolean;
  isBankVerificationConfigured(): boolean;
  createOrder(params: {
    internalOrderId: string;
    provider: PaymentProvider;
    paymentMethod: IndianPaymentMethod;
    amountPaise: number;
    payerUpiId?: string | null;
  }): GatewayOrderDetails;
  verifyPaymentSignature(input: PaymentVerificationInput): PaymentVerificationResult;
  verifyWebhookSignature(rawPayload: string, providedSignature: string): boolean;
  generateSandboxPaymentProof(params: {
    provider: PaymentProvider;
    providerOrderId: string;
    amountPaise: number;
  }): { providerPaymentId: string; signature: string; utrOrBankRef: string };
}

function resolveGatewaySigningSecret(): {
  secret: string;
  mode: "sandbox" | "live";
  liveConfigured: boolean;
} {
  const modeEnv = process.env.PAYMENT_GATEWAY_MODE?.trim().toLowerCase();
  const razorpaySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  const sandboxSecret = process.env.PAYMENT_SANDBOX_WEBHOOK_SECRET?.trim();
  const liveConfigured = Boolean(razorpaySecret && process.env.RAZORPAY_KEY_ID?.trim());

  if (modeEnv === "live") {
    if (!liveConfigured || !razorpaySecret) {
      throw new Error("PAYMENT_GATEWAY_MODE=live requires RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.");
    }
    return { secret: razorpaySecret, mode: "live", liveConfigured: true };
  }

  if (sandboxSecret && sandboxSecret.length >= 16) {
    return { secret: sandboxSecret, mode: "sandbox", liveConfigured };
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("PAYMENT_SANDBOX_WEBHOOK_SECRET must be configured before starting in production.");
  }
  return { secret: EPHEMERAL_SANDBOX_SECRET, mode: "sandbox", liveConfigured };
}

function safeHexHmacEquals(expectedHex: string, providedHex: string): boolean {
  const cleanProvided = providedHex.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanProvided)) return false;
  const left = Buffer.from(expectedHex, "hex");
  const right = Buffer.from(cleanProvided, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function createPaymentGatewayProvider(): PaymentGatewayProvider {
  return {
    getGatewayMode() {
      return resolveGatewaySigningSecret().mode;
    },
    // Credentials alone do not constitute a working provider adapter.
    isLiveProviderConfigured() {
      return false;
    },
    // URL/key presence is not proof of a working bank-verification adapter.
    isBankVerificationConfigured() {
      return false;
    },
    createOrder({ internalOrderId, provider, paymentMethod, amountPaise, payerUpiId }) {
      const { mode } = resolveGatewaySigningSecret();
      if (mode === "live") {
        throw new Error(
          "Live payment processing is unavailable: a real provider order-creation adapter has not been implemented."
        );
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
      const upiIntentUri =
        paymentMethod === "upi_intent" || paymentMethod === "upi_id"
          ? `upi://pay?pa=${encodeURIComponent(payerUpiId || "futurechange@sandboxupi")}&pn=FutureChange&tr=${encodeURIComponent(providerOrderId)}&am=${amountInr}&cu=INR`
          : undefined;

      return {
        providerOrderId,
        gatewayMode: "sandbox",
        liveProviderConfigured: false,
        upiIntentUri,
        checkoutInstructions:
          `Sandbox checkout order ${providerOrderId} for INR ${amountInr}. Complete sandbox authorization and cryptographic verification; no real money is debited.`
      };
    },
    verifyPaymentSignature({ providerOrderId, providerPaymentId, signature, amountPaise }) {
      if (!providerOrderId || !providerPaymentId || !signature) {
        return { valid: false, reason: "Missing gateway order ID, payment ID, or cryptographic signature." };
      }
      const { secret, mode } = resolveGatewaySigningSecret();
      if (mode === "live") {
        return {
          valid: false,
          reason: "Live payment verification is unavailable until a provider-specific signature verifier is implemented."
        };
      }
      const expected = createHmac("sha256", secret)
        .update(`${providerOrderId}|${providerPaymentId}|${amountPaise}`, "utf8")
        .digest("hex");
      if (!safeHexHmacEquals(expected, signature)) {
        return { valid: false, reason: "Sandbox HMAC signature verification failed." };
      }
      return { valid: true };
    },
    verifyWebhookSignature(rawPayload, providedSignature) {
      const { secret, mode } = resolveGatewaySigningSecret();
      if (mode === "live") return false;
      const webhookSecret = process.env.PAYMENT_SANDBOX_WEBHOOK_SECRET?.trim() || secret;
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
