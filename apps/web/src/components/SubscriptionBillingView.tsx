import { useEffect, useState } from "react";
import { apiRequest, type ApiSessionUser, type AppView } from "../lib/api";

type Plan = {
  code: string;
  item_kind: "subscription" | "service";
  name: string;
  description: string;
  duration_days: number;
  duration_months: number | null;
  price_paise: number;
  referral_reward_paise: number;
  currency: "INR";
};

type PlansResponse = {
  plans: Plan[];
  gateway_mode: "sandbox" | "live";
  live_provider_configured: boolean;
  sandbox_simulation_enabled: boolean;
};

type CreatedOrder = {
  order: { id: string; provider_order_id: string; amount_paise: number | string; status: string };
  gatewayDetails: {
    providerOrderId: string;
    gatewayMode: "sandbox" | "live";
    liveProviderConfigured: boolean;
    checkoutKeyId?: string;
    checkoutInstructions: string;
  };
};

type VerifyResponse = {
  verified: boolean;
  pending?: boolean;
  status?: string;
  reason?: string;
  referralCreditedPaise?: number;
};

type RazorpayCheckoutResult = {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
};

type RazorpayOptions = {
  key: string;
  amount: number;
  currency: "INR";
  name: string;
  description: string;
  order_id: string;
  handler: (response: RazorpayCheckoutResult) => void | Promise<void>;
  modal?: { ondismiss?: () => void };
  theme?: { color?: string };
};

declare global {
  interface Window {
    Razorpay?: new (options: RazorpayOptions) => { open: () => void };
  }
}

function formatInr(paise: number): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2
  }).format(paise / 100);
}

async function loadRazorpayCheckout(): Promise<void> {
  if (window.Razorpay) return;
  await new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-razorpay-checkout="true"]');
    if (existing) {
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener("error", () => reject(new Error("Razorpay Checkout could not be loaded.")), { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.async = true;
    script.dataset.razorpayCheckout = "true";
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Razorpay Checkout could not be loaded."));
    document.head.appendChild(script);
  });
  if (!window.Razorpay) throw new Error("Razorpay Checkout is unavailable in this browser.");
}

export default function SubscriptionBillingView({
  user,
  onNavigate
}: {
  user: ApiSessionUser | null;
  onNavigate: (view: AppView) => void;
}) {
  const [catalog, setCatalog] = useState<PlansResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedPlan, setSelectedPlan] = useState("");
  const [referralCode, setReferralCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    apiRequest<PlansResponse>("/finance/plans")
      .then(result => {
        if (!active) return;
        if (result.ok && result.data) {
          setCatalog(result.data);
          const firstPlan = result.data.plans.find(plan => plan.item_kind === "subscription");
          if (firstPlan) setSelectedPlan(firstPlan.code);
        } else {
          setError(result.error ?? "Subscription plans could not be loaded.");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  async function verifyPayment(orderId: string, paymentId?: string, signature?: string) {
    const result = await apiRequest<VerifyResponse>("/finance/payments/verify", {
      body: { orderId, ...(paymentId ? { providerPaymentId: paymentId } : {}), ...(signature ? { signature } : {}) }
    });
    if (result.ok && result.data?.verified) {
      setMessage("Payment independently verified. Your subscription activation has been recorded.");
      setError(null);
      return;
    }
    if (result.status === 202 || result.data?.pending || result.data?.status === "pending_verification") {
      setMessage("Payment received for verification. Your subscription remains pending until the provider confirms capture.");
      setError(null);
      return;
    }
    throw new Error(result.error ?? result.data?.reason ?? "Payment verification could not be completed.");
  }

  async function beginCheckout() {
    if (!user) {
      onNavigate("auth");
      return;
    }
    const plan = catalog?.plans.find(item => item.code === selectedPlan && item.item_kind === "subscription");
    if (!plan) {
      setError("Choose an available subscription plan.");
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    let checkoutOpened = false;
    try {
      const created = await apiRequest<CreatedOrder>("/finance/payments/orders", {
        body: {
          orderKind: "subscription",
          planCode: plan.code,
          provider: "razorpay_sandbox",
          paymentMethod: "gateway_checkout",
          ...(referralCode.trim() ? { referralCode: referralCode.trim() } : {}),
          idempotencyKey: crypto.randomUUID()
        }
      });
      if (!created.ok || !created.data) throw new Error(created.error ?? "Could not create a payment order.");
      const { order, gatewayDetails } = created.data;

      if (catalog?.sandbox_simulation_enabled) {
        const proof = await apiRequest<{ providerPaymentId: string; signature: string }>(
          `/finance/payments/orders/${encodeURIComponent(order.id)}/sandbox-simulate`,
          { body: {} }
        );
        if (!proof.ok || !proof.data) throw new Error(proof.error ?? "Sandbox simulation is unavailable.");
        await verifyPayment(order.id, proof.data.providerPaymentId, proof.data.signature);
        return;
      }

      if (!gatewayDetails.checkoutKeyId) {
        throw new Error("The payment provider checkout key is unavailable. No payment has been attempted.");
      }
      await loadRazorpayCheckout();
      const Checkout = window.Razorpay;
      if (!Checkout) throw new Error("Razorpay Checkout is unavailable.");
      const checkout = new Checkout({
        key: gatewayDetails.checkoutKeyId,
        amount: Number(order.amount_paise),
        currency: "INR",
        name: "FutureChange",
        description: plan.name,
        order_id: gatewayDetails.providerOrderId,
        theme: { color: "#7357d8" },
        handler: async response => {
          setBusy(true);
          try {
            await verifyPayment(order.id, response.razorpay_payment_id, response.razorpay_signature);
          } catch (verificationError) {
            setError(verificationError instanceof Error ? verificationError.message : "Payment verification failed.");
          } finally {
            setBusy(false);
          }
        },
        modal: {
          ondismiss: () => {
            setBusy(false);
            setMessage("Checkout was closed. If you completed payment, refresh or contact support while provider verification is pending.");
          }
        }
      });
      checkoutOpened = true;
      checkout.open();
    } catch (checkoutError) {
      setError(checkoutError instanceof Error ? checkoutError.message : "Checkout could not be started.");
    } finally {
      if (!checkoutOpened) setBusy(false);
    }
  }

  const subscriptionPlans = catalog?.plans.filter(plan => plan.item_kind === "subscription") ?? [];

  return (
    <section className="view-stack">
      <div className="section-heading">
        <div>
          <p className="eyebrow">SUBSCRIPTIONS & PAYMENTS</p>
          <h1>Choose your FutureChange plan</h1>
          <p className="muted-text">Payments are confirmed by the provider before paid access is activated.</p>
        </div>
      </div>

      {!user && (
        <div className="surface-card">
          <h2>Sign in to subscribe</h2>
          <p className="muted-text">Create or sign in to your FutureChange account before purchasing a plan.</p>
          <button className="btn-primary-blue" type="button" onClick={() => onNavigate("auth")}>Sign in or create account</button>
        </div>
      )}

      {loading && <div className="surface-card">Loading available plans…</div>}
      {error && <div className="status-banner status-banner-error" role="alert">{error}</div>}
      {message && <div className="status-banner status-banner-info" role="status">{message}</div>}

      {!loading && subscriptionPlans.length > 0 && (
        <>
          <div className="billing-plan-grid">
            {subscriptionPlans.map(plan => (
              <button
                className={`billing-plan-card ${selectedPlan === plan.code ? "billing-plan-card-selected" : ""}`}
                type="button"
                key={plan.code}
                aria-pressed={selectedPlan === plan.code}
                onClick={() => setSelectedPlan(plan.code)}
              >
                <span className="billing-plan-name">{plan.name}</span>
                <strong className="billing-plan-price">{formatInr(plan.price_paise)}</strong>
                <span className="muted-text">{plan.duration_months ? `${plan.duration_months} month(s)` : `${plan.duration_days} days`}</span>
                <span className="muted-text">{plan.description}</span>
              </button>
            ))}
          </div>

          <div className="surface-card billing-checkout-panel">
            <h2>Secure checkout</h2>
            <label htmlFor="billing-referral-code">Referral code (optional)</label>
            <input
              id="billing-referral-code"
              value={referralCode}
              onChange={event => setReferralCode(event.target.value.toUpperCase())}
              maxLength={20}
              placeholder="Enter referral code"
              autoComplete="off"
            />
            <p className="muted-text">Your subscription is activated only after backend verification confirms the payment is captured.</p>
            <button className="btn-primary-blue" type="button" disabled={!user || busy || !selectedPlan} onClick={beginCheckout}>
              {busy ? "Preparing secure checkout…" : "Continue to payment"}
            </button>
            <p className="muted-text small-text">
              Payment mode: {catalog?.gateway_mode === "live" ? "Live provider" : "Sandbox"}.
              {catalog?.sandbox_simulation_enabled ? " Local sandbox simulation only; no real money is charged." : " Provider checkout required."}
            </p>
          </div>
        </>
      )}

      {!loading && subscriptionPlans.length === 0 && (
        <div className="surface-card">No subscription plans are currently available.</div>
      )}
    </section>
  );
}
