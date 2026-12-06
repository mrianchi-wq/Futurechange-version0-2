import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import type {
  BankAccountSummary,
  IndianPaymentMethod,
  OwnerFinanceOverview,
  PaymentOrderKind,
  PaymentProvider,
  UpiAccountSummary
} from "@futurechange/shared";
import { consumeOwnerActionGrant, loadSession } from "./auth.js";
import {
  encryptBankAccountNumber,
  hashFinancialIdentifier,
  isValidBankAccountNumber,
  isValidIfscCode,
  isValidUpiId,
  maskBankAccountNumber,
  maskEmailForReferral,
  normalizeBankAccountNumber,
  normalizeIfscCode,
  normalizeUpiId,
  resolveIndianBankFromIfsc
} from "./financial-crypto.js";
import { createPaymentGatewayProvider, type PaymentGatewayProvider, type ProviderRefundResult } from "./payment-gateway.js";
import { withUserTransaction } from "./tenant-context.js";
import { createRazorpayXPayout, fetchRazorpayXPayout, getRazorpayXReadiness, isRazorpayXConfigured, verifyRazorpayXWebhookSignature, type RazorpayXPayoutMode } from "./razorpayx-provider.js";

const PAYMENT_PROVIDERS: readonly PaymentProvider[] = [
  "razorpay_sandbox",
  "cashfree_sandbox",
  "upi_collect_sandbox",
  "indian_bank_neft_imps"
];

const PAYMENT_METHODS: readonly IndianPaymentMethod[] = [
  "upi_intent",
  "upi_id",
  "netbanking",
  "imps_neft_rtgs",
  "card_domestic",
  "gateway_checkout"
];

type LedgerLegInput = {
  accountId: string;
  userId: string | null;
  entrySide: "debit" | "credit";
  amountPaise: number;
};

type AccountRow = {
  id: string;
  account_code: string;
  account_category: "asset" | "liability" | "revenue" | "expense" | "clearing";
  sub_type: string;
  current_balance_paise: string | number;
};

function isDebitNormalAccount(row: Pick<AccountRow, "account_category" | "sub_type">): boolean {
  if (row.sub_type === "refund_contra_revenue") return true;
  return row.account_category === "asset" || row.account_category === "expense";
}

function signedDeltaForEntry(
  account: Pick<AccountRow, "account_category" | "sub_type">,
  entrySide: "debit" | "credit",
  amountPaise: number
): number {
  const debitNormal = isDebitNormalAccount(account);
  if (debitNormal) {
    return entrySide === "debit" ? amountPaise : -amountPaise;
  }
  return entrySide === "credit" ? amountPaise : -amountPaise;
}

export async function postDoubleEntryTransaction(
  client: PoolClient,
  params: {
    txType: string;
    referenceType: string;
    referenceId: string;
    idempotencyKey: string;
    description: string;
    createdByUserId: string | null;
    metadata?: Record<string, unknown>;
    legs: LedgerLegInput[];
  }
): Promise<string> {
  if (params.legs.length < 2) {
    throw new Error("Double-entry ledger transaction requires at least two legs.");
  }
  let debits = 0;
  let credits = 0;
  for (const leg of params.legs) {
    if (!Number.isInteger(leg.amountPaise) || leg.amountPaise <= 0) {
      throw new Error("Ledger entry amount must be a positive integer in paise.");
    }
    if (leg.entrySide === "debit") debits += leg.amountPaise;
    else credits += leg.amountPaise;
  }
  if (debits !== credits) {
    throw new Error(`Unbalanced ledger transaction (${debits} debits vs ${credits} credits).`);
  }

  const txResult = await client.query<{ id: string }>(
    `INSERT INTO financial_ledger_transactions (
       tx_type, reference_type, reference_id, idempotency_key, description, created_by_user_id, metadata
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
     RETURNING id`,
    [
      params.txType,
      params.referenceType,
      params.referenceId,
      params.idempotencyKey,
      params.description,
      params.createdByUserId,
      JSON.stringify(params.metadata ?? {})
    ]
  );
  const transactionId = txResult.rows[0].id;

  const sortedLegs = [...params.legs].sort((a, b) => a.accountId.localeCompare(b.accountId));
  const accountIds = Array.from(new Set(sortedLegs.map(l => l.accountId)));
  const accRows = await client.query<AccountRow>(
    `SELECT id, account_code, account_category, sub_type, current_balance_paise
       FROM financial_accounts
      WHERE id = ANY($1::uuid[])
      ORDER BY id ASC`,
    [accountIds]
  );
  const accountById = new Map(accRows.rows.map(r => [r.id, r]));

  for (const leg of sortedLegs) {
    const account = accountById.get(leg.accountId);
    if (!account) {
      throw new Error(`Missing financial account ${leg.accountId}`);
    }
    const delta = signedDeltaForEntry(account, leg.entrySide, leg.amountPaise);
    await client.query(
      `INSERT INTO financial_ledger_entries (
         transaction_id, account_id, user_id, entry_side, amount_paise, signed_delta_paise, opening_balance_paise, closing_balance_paise
       )
       VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL)`,
      [transactionId, leg.accountId, leg.userId, leg.entrySide, leg.amountPaise, delta]
    );
  }

  return transactionId;
}

async function getSystemAccounts(client: PoolClient): Promise<Record<string, string>> {
  const rows = await client.query<{ id: string; account_code: string }>(
    "SELECT id, account_code FROM financial_accounts WHERE owner_user_id IS NULL"
  );
  const map: Record<string, string> = {};
  for (const row of rows.rows) {
    map[row.account_code] = row.id;
  }
  return map;
}

async function ensureUserWalletIds(
  client: PoolClient,
  userId: string
): Promise<{ availableId: string; pendingId: string }> {
  const res = await client.query<{ available_id: string; pending_id: string }>(
    `SELECT
       public.ensure_user_wallet_account($1, 'user_available_wallet') AS available_id,
       public.ensure_user_wallet_account($1, 'user_pending_wallet') AS pending_id`,
    [userId]
  );
  return {
    availableId: res.rows[0].available_id,
    pendingId: res.rows[0].pending_id
  };
}

async function ensureUserReferralCode(client: PoolClient, userId: string): Promise<string> {
  const existing = await client.query<{ code: string }>(
    "SELECT code FROM referral_codes WHERE user_id = $1 LIMIT 1",
    [userId]
  );
  if (existing.rows[0]) return existing.rows[0].code;

  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = `FC${randomBytes(4).toString("hex").toUpperCase()}`;
    const inserted = await client.query<{ code: string }>(
      `INSERT INTO referral_codes (user_id, code)
       VALUES ($1, $2)
       ON CONFLICT DO NOTHING
       RETURNING code`,
      [userId, candidate]
    );
    if (inserted.rows[0]) return inserted.rows[0].code;
    const retryExisting = await client.query<{ code: string }>(
      "SELECT code FROM referral_codes WHERE user_id = $1 LIMIT 1",
      [userId]
    );
    if (retryExisting.rows[0]) return retryExisting.rows[0].code;
  }
  throw new Error("Unable to generate a unique referral code.");
}

async function recordFraudAlert(
  client: PoolClient,
  params: {
    userId: string | null;
    severity: "low" | "medium" | "high" | "critical";
    alertType: string;
    referenceType?: string | null;
    referenceId?: string | null;
    summary: string;
    details?: Record<string, unknown>;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO financial_fraud_alerts (user_id, severity, alert_type, reference_type, reference_id, summary, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      params.userId,
      params.severity,
      params.alertType,
      params.referenceType ?? null,
      params.referenceId ?? null,
      params.summary,
      JSON.stringify(params.details ?? {})
    ]
  );
}

export async function registerFinanceRoutes(
  app: FastifyInstance,
  pool: Pool,
  options: { gateway?: PaymentGatewayProvider } = {}
): Promise<void> {
  const gateway = options.gateway ?? createPaymentGatewayProvider();

  // 1. Public/authenticated plans & services catalog + gateway mode status
  app.get(
    "/finance/plans",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (_request, reply) => {
      const result = await pool.query(
        `SELECT code, item_kind, name, description, duration_days, duration_months,
                price_paise::int AS price_paise, referral_reward_paise::int AS referral_reward_paise, currency
           FROM subscription_plans
          WHERE active = true
          ORDER BY item_kind DESC, price_paise ASC`
      );
      return reply.send({
        plans: result.rows,
        gateway_mode: gateway.getGatewayMode(),
        live_provider_configured: gateway.isLiveProviderConfigured(),
        bank_verification_configured: gateway.isBankVerificationConfigured(),
        sandbox_simulation_enabled: gateway.isSandboxSimulationEnabled()
      });
    }
  );

  // 2. Complete user wallet, subscriptions, bank/UPI accounts, referrals, withdrawals, and double-entry ledger history
  app.get(
    "/finance/dashboard",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const dashboard = await withUserTransaction(pool, user.id, async client => {
        const walletIds = await ensureUserWalletIds(client, user.id);
        const referralCode = await ensureUserReferralCode(client, user.id);

        const [
          accountRows,
          ledgerStats,
          subRows,
          bankRows,
          upiRows,
          orderRows,
          referralRows,
          withdrawalRows,
          ledgerRows
        ] = await Promise.all([
          client.query<{ id: string; sub_type: string; current_balance_paise: string }>(
            `SELECT id, sub_type, current_balance_paise::text
               FROM financial_accounts
              WHERE owner_user_id = $1`,
            [user.id]
          ),
          client.query<{
            referral_earnings_paise: string;
            other_earnings_paise: string;
          }>(
            `SELECT
               coalesce(sum(CASE
                 WHEN tx.tx_type = 'referral_reward_credit' AND e.entry_side = 'credit' THEN e.amount_paise
                 WHEN tx.tx_type IN ('refund', 'payment_reversal') AND e.entry_side = 'debit' THEN -e.amount_paise
                 ELSE 0 END), 0)::text AS referral_earnings_paise,
               coalesce(sum(CASE
                 WHEN tx.tx_type = 'earning_credit' AND e.entry_side = 'credit' THEN e.amount_paise
                 WHEN tx.tx_type = 'manual_adjustment' THEN e.signed_delta_paise
                 ELSE 0 END), 0)::text AS other_earnings_paise
             FROM financial_ledger_entries e
             JOIN financial_ledger_transactions tx ON tx.id = e.transaction_id
            WHERE e.user_id = $1
              AND e.account_id IN ($2, $3)`,
            [user.id, walletIds.availableId, walletIds.pendingId]
          ),
          client.query(
            `SELECT s.id, s.plan_code, p.name AS plan_name, p.duration_months, s.status, s.started_at, s.expires_at
               FROM user_subscriptions s
               JOIN subscription_plans p ON p.code = s.plan_code
              WHERE s.user_id = $1
              ORDER BY s.started_at DESC`,
            [user.id]
          ),
          client.query<{
            id: string;
            account_holder_name: string;
            ifsc_code: string;
            bank_name: string;
            branch_name: string | null;
            account_number_last4: string;
            verification_status: string;
            verification_mode: "sandbox" | "live";
            verification_ref: string | null;
            verified_holder_name: string | null;
            verified_at: string | null;
            is_primary: boolean;
            created_at: string;
          }>(
            `SELECT id, account_holder_name, ifsc_code, bank_name, branch_name, account_number_last4,
                    verification_status, verification_mode, verification_ref, verified_holder_name, verified_at,
                    is_primary, created_at
               FROM user_bank_accounts
              WHERE user_id = $1 AND revoked_at IS NULL
              ORDER BY is_primary DESC, created_at DESC`,
            [user.id]
          ),
          client.query(
            `SELECT id, upi_id, account_holder_name, verification_status, verification_mode, verification_ref,
                    verified_at, is_primary, created_at
               FROM user_upi_accounts
              WHERE user_id = $1 AND revoked_at IS NULL
              ORDER BY is_primary DESC, created_at DESC`,
            [user.id]
          ),
          client.query(
            `SELECT id, order_kind, plan_code, provider, payment_method, gateway_mode,
                    amount_paise::int AS amount_paise, currency, provider_order_id, provider_payment_id,
                    utr_or_bank_ref, payer_upi_id, status, referral_code_used, verification_signature_valid,
                    verified_at, refunded_at, failure_reason, created_at
               FROM payment_orders
              WHERE user_id = $1
              ORDER BY created_at DESC
              LIMIT 50`,
            [user.id]
          ),
          client.query<{
            id: string;
            referred_email: string;
            referral_code: string;
            plan_code: string | null;
            reward_paise: number;
            status: string;
            credited_at: string | null;
            reversed_at: string | null;
            created_at: string;
          }>(
            `SELECT ra.id, u.email AS referred_email, ra.referral_code, ra.plan_code,
                    ra.reward_paise::int AS reward_paise, ra.status, ra.credited_at, ra.reversed_at, ra.created_at
               FROM referral_attributions ra
               JOIN app_users u ON u.id = ra.referred_user_id
              WHERE ra.referrer_user_id = $1
              ORDER BY ra.created_at DESC
              LIMIT 50`,
            [user.id]
          ),
          client.query<{
            id: string;
            payout_channel: "bank_transfer" | "upi";
            bank_account_id: string | null;
            upi_account_id: string | null;
            amount_paise: number;
            currency: "INR";
            status: string;
            payout_reference: string;
            receipt_number: string;
            utr_number: string | null;
            failure_reason: string | null;
            requested_at: string;
            processed_at: string | null;
            settled_at: string | null;
            failed_at: string | null;
            bank_name: string | null;
            bank_last4: string | null;
            upi_id: string | null;
          }>(
            `SELECT w.id, w.payout_channel, w.bank_account_id, w.upi_account_id,
                    w.amount_paise::int AS amount_paise, w.currency, w.status,
                    w.payout_reference, w.receipt_number, w.utr_number, w.failure_reason,
                    w.requested_at, w.processed_at, w.settled_at, w.failed_at,
                    b.bank_name, b.account_number_last4 AS bank_last4, u.upi_id
               FROM withdrawal_requests w
               LEFT JOIN user_bank_accounts b ON b.id = w.bank_account_id
               LEFT JOIN user_upi_accounts u ON u.id = w.upi_account_id
              WHERE w.user_id = $1
              ORDER BY w.requested_at DESC
              LIMIT 50`,
            [user.id]
          ),
          client.query(
            `SELECT e.id AS entry_id, e.transaction_id, tx.tx_type, tx.reference_type, tx.reference_id,
                    tx.description, e.entry_side, e.amount_paise::int AS amount_paise,
                    e.signed_delta_paise::int AS signed_delta_paise,
                    e.opening_balance_paise::int AS opening_balance_paise,
                    e.closing_balance_paise::int AS closing_balance_paise,
                    fa.sub_type AS account_sub_type, e.created_at
               FROM financial_ledger_entries e
               JOIN financial_ledger_transactions tx ON tx.id = e.transaction_id
               JOIN financial_accounts fa ON fa.id = e.account_id
              WHERE e.user_id = $1
              ORDER BY e.created_at DESC, e.id DESC
              LIMIT 100`,
            [user.id]
          )
        ]);

        const availableAccount = accountRows.rows.find(a => a.sub_type === "user_available_wallet");
        const pendingAccount = accountRows.rows.find(a => a.sub_type === "user_pending_wallet");
        const availablePaise = Number(availableAccount?.current_balance_paise ?? 0);
        const pendingPaise = Number(pendingAccount?.current_balance_paise ?? 0);
        const referralEarningsPaise = Math.max(0, Number(ledgerStats.rows[0]?.referral_earnings_paise ?? 0));
        const otherEarningsPaise = Math.max(0, Number(ledgerStats.rows[0]?.other_earnings_paise ?? 0));
        const totalWithdrawnPaise = withdrawalRows.rows
          .filter(w => w.status === "succeeded")
          .reduce((sum, w) => sum + Number(w.amount_paise), 0);

        const bankAccounts: BankAccountSummary[] = bankRows.rows.map(b => ({
          id: b.id,
          account_holder_name: b.account_holder_name,
          ifsc_code: b.ifsc_code,
          bank_name: b.bank_name,
          branch_name: b.branch_name,
          masked_account_number: maskBankAccountNumber(b.account_number_last4),
          account_number_last4: b.account_number_last4,
          verification_status: b.verification_status as BankAccountSummary["verification_status"],
          verification_mode: b.verification_mode,
          verification_ref: b.verification_ref,
          verified_holder_name: b.verified_holder_name,
          verified_at: b.verified_at,
          is_primary: b.is_primary,
          created_at: b.created_at
        }));

        const withdrawals = withdrawalRows.rows.map(w => ({
          id: w.id,
          payout_channel: w.payout_channel,
          bank_account_id: w.bank_account_id,
          upi_account_id: w.upi_account_id,
          target_label:
            w.payout_channel === "bank_transfer"
              ? `${w.bank_name ?? "Bank"} ${w.bank_last4 ? maskBankAccountNumber(w.bank_last4) : ""}`.trim()
              : w.upi_id ?? "UPI",
          amount_paise: w.amount_paise,
          currency: w.currency,
          status: w.status,
          payout_reference: w.payout_reference,
          receipt_number: w.receipt_number,
          utr_number: w.utr_number,
          failure_reason: w.failure_reason,
          requested_at: w.requested_at,
          processed_at: w.processed_at,
          settled_at: w.settled_at,
          failed_at: w.failed_at
        }));

        const activeSub =
          subRows.rows.find(s => s.status === "active" && Date.parse(s.expires_at) > Date.now()) ?? null;

        return {
          gateway_mode: gateway.getGatewayMode(),
          live_provider_configured: gateway.isLiveProviderConfigured(),
          bank_verification_configured: gateway.isBankVerificationConfigured(),
          wallet: {
            available_paise: availablePaise,
            pending_paise: pendingPaise,
            referral_earnings_paise: referralEarningsPaise,
            other_earnings_paise: otherEarningsPaise,
            total_withdrawn_paise: totalWithdrawnPaise,
            lifetime_earnings_paise: referralEarningsPaise + otherEarningsPaise,
            currency: "INR"
          },
          active_subscription: activeSub,
          subscriptions: subRows.rows,
          bank_accounts: bankAccounts,
          upi_accounts: upiRows.rows as UpiAccountSummary[],
          payment_orders: orderRows.rows,
          referral_code: referralCode,
          referral_eligible: Boolean(activeSub),
          referrals: referralRows.rows.map(r => ({
            id: r.id,
            referred_email_masked: maskEmailForReferral(r.referred_email),
            referral_code: r.referral_code,
            plan_code: r.plan_code,
            reward_paise: r.reward_paise,
            status: r.status,
            credited_at: r.credited_at,
            reversed_at: r.reversed_at,
            created_at: r.created_at
          })),
          withdrawals,
          transactions: ledgerRows.rows
        };
      });

      return reply.send(dashboard);
    }
  );

  // 3. Create payment order for subscription, paid service, or wallet deposit
  app.post<{
    Body: {
      orderKind: PaymentOrderKind;
      planCode?: string;
      amountPaise?: number;
      provider: PaymentProvider;
      paymentMethod: IndianPaymentMethod;
      payerUpiId?: string;
      referralCode?: string;
      idempotencyKey?: string;
    };
  }>(
    "/finance/payments/orders",
    {
      config: { rateLimit: { max: 25, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["orderKind", "provider", "paymentMethod"],
          properties: {
            orderKind: { type: "string", enum: ["subscription", "paid_service", "wallet_deposit"] },
            planCode: { type: "string", minLength: 3, maxLength: 40 },
            amountPaise: { type: "integer", minimum: 10000, maximum: 10000000 },
            provider: { type: "string", enum: [...PAYMENT_PROVIDERS] },
            paymentMethod: { type: "string", enum: [...PAYMENT_METHODS] },
            payerUpiId: { type: "string", minLength: 4, maxLength: 120 },
            referralCode: { type: "string", minLength: 4, maxLength: 20 },
            idempotencyKey: { type: "string", minLength: 4, maxLength: 120 }
          }
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const { orderKind, provider, paymentMethod } = request.body;
      const idempotencyKey = request.body.idempotencyKey?.trim() || `ord_${randomUUID()}`;
      const normalizedUpi = request.body.payerUpiId ? normalizeUpiId(request.body.payerUpiId) : null;
      if (normalizedUpi && !isValidUpiId(normalizedUpi)) {
        return reply.code(400).send({ error: "Invalid Indian UPI ID format (expected name@handle)." });
      }
      const normalizedReferralCode = request.body.referralCode?.trim().toUpperCase() || null;

      try {
        const result = await withUserTransaction(pool, user.id, async client => {
          const existing = await client.query(
            "SELECT * FROM payment_orders WHERE user_id = $1 AND idempotency_key = $2 LIMIT 1",
            [user.id, idempotencyKey]
          );
          if (existing.rows[0]) {
            return {
              order: existing.rows[0],
              gatewayDetails: {
                providerOrderId: existing.rows[0].provider_order_id,
                gatewayMode: existing.rows[0].gateway_mode,
                liveProviderConfigured: gateway.isLiveProviderConfigured(),
                ...(process.env.RAZORPAY_KEY_ID?.trim() ? { checkoutKeyId: process.env.RAZORPAY_KEY_ID.trim() } : {}),
                checkoutInstructions: `Existing order ${existing.rows[0].provider_order_id} (${existing.rows[0].gateway_mode} mode).`
              },
              idempotentReplay: true
            };
          }

          let amountPaise = 0;
          let resolvedPlanCode: string | null = null;

          if (orderKind === "subscription" || orderKind === "paid_service") {
            if (!request.body.planCode) {
              throw Object.assign(new Error("Plan or service code is required."), { statusCode: 400 });
            }
            const planRes = await client.query<{
              code: string;
              item_kind: string;
              price_paise: string;
            }>(
              "SELECT code, item_kind, price_paise::text FROM subscription_plans WHERE code = $1 AND active = true LIMIT 1",
              [request.body.planCode]
            );
            const plan = planRes.rows[0];
            const expectedKind = orderKind === "subscription" ? "subscription" : "service";
            if (!plan || plan.item_kind !== expectedKind) {
              throw Object.assign(new Error("Selected plan or service does not exist."), { statusCode: 400 });
            }
            resolvedPlanCode = plan.code;
            amountPaise = Number(plan.price_paise);
          } else {
            if (!request.body.amountPaise) {
              throw Object.assign(new Error("Deposit amount in paise is required (minimum ₹100)."), { statusCode: 400 });
            }
            amountPaise = request.body.amountPaise;
          }

          if (normalizedReferralCode) {
            if (orderKind !== "subscription") {
              throw Object.assign(new Error("Referral codes apply only to subscription plans."), { statusCode: 400 });
            }
            const refRow = await client.query<{ user_id: string }>(
              "SELECT user_id FROM referral_codes WHERE code = $1 LIMIT 1",
              [normalizedReferralCode]
            );
            if (!refRow.rows[0]) {
              throw Object.assign(new Error("Referral code was not recognized."), { statusCode: 400 });
            }
            const referrerId = refRow.rows[0].user_id;
            if (referrerId === user.id) {
              await recordFraudAlert(client, {
                userId: user.id,
                severity: "medium",
                alertType: "self_referral_attempt",
                summary: "Blocked user attempt to apply own referral code at checkout.",
                details: { referralCode: normalizedReferralCode }
              });
              throw Object.assign(new Error("Self-referrals are not allowed."), { statusCode: 400 });
            }
            const conflicts = await client.query<{ conflict_kind: string }>(
              "SELECT conflict_kind FROM public.detect_shared_financial_identity($1, $2, NULL, NULL)",
              [user.id, referrerId]
            );
            if (conflicts.rows.length > 0) {
              await recordFraudAlert(client, {
                userId: user.id,
                severity: "high",
                alertType: "duplicate_account_referral",
                summary: "Blocked referral code linked across accounts sharing phone, bank account, or UPI.",
                details: { referralCode: normalizedReferralCode, conflicts: conflicts.rows.map(r => r.conflict_kind) }
              });
              throw Object.assign(new Error("Referral blocked due to linked-account fraud controls."), { statusCode: 400 });
            }
            const existingAttrib = await client.query(
              "SELECT id FROM referral_attributions WHERE referred_user_id = $1 LIMIT 1",
              [user.id]
            );
            if (existingAttrib.rowCount) {
              throw Object.assign(new Error("Only one direct referral attribution is permitted per account."), { statusCode: 400 });
            }
          }

          const internalId = randomUUID();
          const gatewayDetails = await gateway.createOrder({
            internalOrderId: internalId,
            provider,
            paymentMethod,
            amountPaise,
            payerUpiId: normalizedUpi
          });

          const inserted = await client.query(
            `INSERT INTO payment_orders (
               id, user_id, order_kind, plan_code, provider, payment_method, gateway_mode,
               amount_paise, provider_order_id, payer_upi_id, status, idempotency_key, referral_code_used
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'created', $11, $12)
             RETURNING *`,
            [
              internalId,
              user.id,
              orderKind,
              resolvedPlanCode,
              provider,
              paymentMethod,
              gatewayDetails.gatewayMode,
              amountPaise,
              gatewayDetails.providerOrderId,
              normalizedUpi,
              idempotencyKey,
              normalizedReferralCode
            ]
          );

          await client.query(
            `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
             VALUES ($1, 'finance.payment_order.created', 'payment_order', $2, 'success', $3::jsonb)`,
            [user.id, internalId, JSON.stringify({ orderKind, provider, paymentMethod, amountPaise })]
          );

          return { order: inserted.rows[0], gatewayDetails, idempotentReplay: false };
        });

        return reply.code(result.idempotentReplay ? 200 : 201).send(result);
      } catch (err) {
        const statusCode = (err as { statusCode?: number }).statusCode;
        if (statusCode === 400) {
          return reply.code(400).send({ error: (err as Error).message });
        }
        throw err;
      }
    }
  );

  // 4. Sandbox-only payment authorization proof generator (disabled in live/production mode)
  app.post<{ Params: { orderId: string } }>(
    "/finance/payments/orders/:orderId/sandbox-simulate",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });
      if (!gateway.isSandboxSimulationEnabled()) {
        return reply.code(403).send({ error: "Sandbox payment simulation is unavailable in live/production mode." });
      }

      const orderRes = await withUserTransaction(pool, user.id, async client => {
        const res = await client.query<{
          id: string;
          provider: PaymentProvider;
          provider_order_id: string;
          amount_paise: string;
          status: string;
        }>(
          "SELECT id, provider, provider_order_id, amount_paise::text, status FROM payment_orders WHERE id = $1 AND user_id = $2 LIMIT 1",
          [request.params.orderId, user.id]
        );
        return res.rows[0] ?? null;
      });
      if (!orderRes) return reply.code(404).send({ error: "Payment order not found." });
      if (orderRes.status === "verified") {
        return reply.code(409).send({ error: "Payment order is already verified." });
      }

      const proof = gateway.generateSandboxPaymentProof({
        provider: orderRes.provider,
        providerOrderId: orderRes.provider_order_id,
        amountPaise: Number(orderRes.amount_paise)
      });
      return reply.send({ sandboxMode: true, ...proof });
    }
  );

  // 5. Cryptographic payment verification -> double-entry posting -> subscription & direct referral reward credit
  app.post<{
    Body: {
      orderId: string;
      providerPaymentId?: string;
      signature?: string;
      utrOrBankRef?: string;
    };
  }>(
    "/finance/payments/verify",
    {
      config: { rateLimit: { max: 25, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["orderId"],
          properties: {
            orderId: { type: "string", format: "uuid" },
            providerPaymentId: { type: "string", minLength: 6, maxLength: 120 },
            signature: { type: "string", minLength: 16, maxLength: 200 },
            utrOrBankRef: { type: "string", minLength: 6, maxLength: 80 }
          }
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      try {
        const outcome = await withUserTransaction(pool, user.id, async client => {
          const orderRes = await client.query<{
            id: string;
            user_id: string;
            order_kind: PaymentOrderKind;
            plan_code: string | null;
            provider: PaymentProvider;
            amount_paise: string;
            provider_order_id: string;
            status: string;
            referral_code_used: string | null;
            ledger_transaction_id: string | null;
            provider_payment_id: string | null;
          }>(
            "SELECT * FROM payment_orders WHERE id = $1 AND user_id = $2 FOR UPDATE",
            [request.body.orderId, user.id]
          );
          const order = orderRes.rows[0];
          if (!order) {
            throw Object.assign(new Error("Payment order not found."), { statusCode: 404 });
          }
          if (order.status === "verified") {
            return { verified: true, alreadyVerified: true, orderId: order.id, referralCreditedPaise: 0 };
          }
          if (order.status === "refunded" || order.status === "reversed") {
            throw Object.assign(new Error("Cannot verify a refunded or reversed payment order."), { statusCode: 409 });
          }

          const amountPaise = Number(order.amount_paise);
          const providerPaymentId = request.body.providerPaymentId?.trim() || order.provider_payment_id;
          if (!providerPaymentId) {
            throw Object.assign(new Error("Payment confirmation has not arrived from the provider yet. Keep the subscription pending and retry after checkout confirmation."), { statusCode: 409 });
          }
          const check = await gateway.verifyPaymentSignature({
            provider: order.provider,
            providerOrderId: order.provider_order_id,
            providerPaymentId,
            signature: request.body.signature?.trim(),
            amountPaise
          });

          if (!check.valid && check.retryable) {
            await client.query(
              `UPDATE payment_orders
                  SET status = 'pending_verification',
                      provider_payment_id = $2,
                      failure_reason = $3,
                      updated_at = now()
                WHERE id = $1`,
              [order.id, providerPaymentId, check.reason ?? "Provider confirmation is pending."]
            );
            return {
              verified: false,
              pending: true,
              reason: check.reason ?? "Provider confirmation is pending."
            };
          }

          if (!check.valid) {
            await client.query(
              `UPDATE payment_orders
                  SET status = 'failed', failure_reason = $2, updated_at = now()
                WHERE id = $1`,
              [order.id, check.reason ?? "Signature verification failed."]
            );
            await recordFraudAlert(client, {
              userId: user.id,
              severity: "high",
              alertType: "fake_payment_signature",
              referenceType: "payment_order",
              referenceId: order.id,
              summary: "Rejected payment confirmation with invalid cryptographic gateway signature.",
              details: { provider: order.provider, providerOrderId: order.provider_order_id }
            });
            await client.query(
              `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome)
               VALUES ($1, 'finance.payment.verify_failed', 'payment_order', $2, 'denied')`,
              [user.id, order.id]
            );
            return { verified: false, reason: check.reason ?? "Signature verification failed." };
          }

          const sysAccounts = await getSystemAccounts(client);
          const walletIds = await ensureUserWalletIds(client, user.id);

          let txType = "subscription_payment";
          let creditAccountId = sysAccounts.SYS_SUBSCRIPTION_REVENUE;
          let creditUserId: string | null = null;
          if (order.order_kind === "paid_service") {
            txType = "service_payment";
            creditAccountId = sysAccounts.SYS_SERVICE_REVENUE;
          } else if (order.order_kind === "wallet_deposit") {
            txType = "wallet_deposit";
            creditAccountId = walletIds.availableId;
            creditUserId = user.id;
          }

          const ledgerTxId = await postDoubleEntryTransaction(client, {
            txType,
            referenceType: "payment_order",
            referenceId: order.id,
            idempotencyKey: `payment_verify:${order.id}`,
            description: `Verified ${order.order_kind} payment (${order.provider_order_id})`,
            createdByUserId: user.id,
            metadata: { provider: order.provider, planCode: order.plan_code },
            legs: [
              { accountId: sysAccounts.SYS_GATEWAY_CLEARING, userId: null, entrySide: "debit", amountPaise },
              { accountId: creditAccountId, userId: creditUserId, entrySide: "credit", amountPaise }
            ]
          });

          await client.query(
            `UPDATE payment_orders
                SET status = 'verified',
                    failure_reason = NULL,
                    provider_payment_id = $2,
                    utr_or_bank_ref = $3,
                    verification_signature_valid = true,
                    ledger_transaction_id = $4,
                    verified_at = now(),
                    updated_at = now()
              WHERE id = $1`,
            [order.id, providerPaymentId, request.body.utrOrBankRef?.trim() ?? null, ledgerTxId]
          );

          let referralCreditedPaise = 0;

          if (order.order_kind === "subscription" && order.plan_code) {
            const planRes = await client.query<{
              code: string;
              duration_days: number;
              referral_reward_paise: string;
            }>(
              "SELECT code, duration_days, referral_reward_paise::text FROM subscription_plans WHERE code = $1",
              [order.plan_code]
            );
            const plan = planRes.rows[0];
            if (plan) {
              await client.query(
                `INSERT INTO user_subscriptions (user_id, plan_code, payment_order_id, status, started_at, expires_at)
                 VALUES ($1, $2, $3, 'active', now(), now() + make_interval(days => $4))
                 ON CONFLICT (payment_order_id) DO NOTHING`,
                [user.id, plan.code, order.id, plan.duration_days]
              );

              if (order.referral_code_used) {
                const refRow = await client.query<{ user_id: string }>(
                  "SELECT user_id FROM referral_codes WHERE code = $1 LIMIT 1",
                  [order.referral_code_used]
                );
                const referrerId = refRow.rows[0]?.user_id;
                const rewardPaise = Number(plan.referral_reward_paise);

                if (referrerId && referrerId !== user.id && rewardPaise > 0) {
                  const alreadyReferred = await client.query(
                    "SELECT id FROM referral_attributions WHERE referred_user_id = $1 LIMIT 1",
                    [user.id]
                  );
                  if (!alreadyReferred.rowCount) {
                    const conflicts = await client.query<{ conflict_kind: string }>(
                      "SELECT conflict_kind FROM public.detect_shared_financial_identity($1, $2, NULL, NULL)",
                      [user.id, referrerId]
                    );
                    const referrerActiveSub = await client.query<{ active: boolean }>(
                      "SELECT public.user_has_active_subscription($1) AS active",
                      [referrerId]
                    );

                    if (conflicts.rows.length > 0) {
                      await client.query(
                        `INSERT INTO referral_attributions (
                           referrer_user_id, referred_user_id, referral_code, source_payment_id, plan_code, reward_paise, status, notes
                         )
                         VALUES ($1, $2, $3, $4, $5, 0, 'blocked_fraud', 'Linked phone/bank/UPI fraud signal')`,
                        [referrerId, user.id, order.referral_code_used, order.id, plan.code]
                      );
                      await recordFraudAlert(client, {
                        userId: referrerId,
                        severity: "high",
                        alertType: "duplicate_account_referral",
                        referenceType: "payment_order",
                        referenceId: order.id,
                        summary: "Referral reward blocked due to shared phone, bank account, or UPI identity.",
                        details: { referredUserId: user.id, conflicts: conflicts.rows.map(c => c.conflict_kind) }
                      });
                    } else if (!referrerActiveSub.rows[0]?.active) {
                      await client.query(
                        `INSERT INTO referral_attributions (
                           referrer_user_id, referred_user_id, referral_code, source_payment_id, plan_code, reward_paise, status, notes
                         )
                         VALUES ($1, $2, $3, $4, $5, 0, 'ineligible_referrer_inactive', 'Referrer does not hold an active paid subscription')`,
                        [referrerId, user.id, order.referral_code_used, order.id, plan.code]
                      );
                    } else {
                      const attribRes = await client.query<{ id: string }>(
                        `INSERT INTO referral_attributions (
                           referrer_user_id, referred_user_id, referral_code, source_payment_id, plan_code, reward_paise, status, credited_at
                         )
                         VALUES ($1, $2, $3, $4, $5, $6, 'pending_payment', NULL)
                         RETURNING id`,
                        [referrerId, user.id, order.referral_code_used, order.id, plan.code, rewardPaise]
                      );
                      const attribId = attribRes.rows[0].id;
                      const refWalletRes = await client.query<{ acc_id: string }>(
                        "SELECT public.ensure_user_wallet_account($1, 'user_available_wallet') AS acc_id",
                        [referrerId]
                      );
                      const referrerWalletId = refWalletRes.rows[0].acc_id;
                      const rewardTxId = await postDoubleEntryTransaction(client, {
                        txType: "referral_reward_credit",
                        referenceType: "referral_attribution",
                        referenceId: attribId,
                        idempotencyKey: `referral:${order.id}`,
                        description: `Direct referral reward (${plan.code}) credited after verified subscription payment`,
                        createdByUserId: user.id,
                        metadata: { planCode: plan.code, referrerId },
                        legs: [
                          { accountId: sysAccounts.SYS_REFERRAL_EXPENSE, userId: null, entrySide: "debit", amountPaise: rewardPaise },
                          { accountId: referrerWalletId, userId: referrerId, entrySide: "credit", amountPaise: rewardPaise }
                        ]
                      });
                      await client.query(
                        `UPDATE referral_attributions
                            SET status = 'credited', ledger_transaction_id = $2, credited_at = now()
                          WHERE id = $1`,
                        [attribId, rewardTxId]
                      );
                      referralCreditedPaise = rewardPaise;
                    }
                  }
                }
              }
            }
          }

          await client.query(
            `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
             VALUES ($1, 'finance.payment.verified', 'payment_order', $2, 'success', $3::jsonb)`,
            [user.id, order.id, JSON.stringify({ amountPaise, orderKind: order.order_kind, referralCreditedPaise })]
          );

          return {
            verified: true,
            alreadyVerified: false,
            orderId: order.id,
            ledgerTransactionId: ledgerTxId,
            referralCreditedPaise
          };
        });

        if (!outcome.verified) {
          if ("pending" in outcome && outcome.pending) {
            return reply.code(202).send({
              verified: false,
              status: "pending_verification",
              reason: outcome.reason
            });
          }
          return reply.code(400).send({ error: outcome.reason });
        }
        return reply.send(outcome);
      } catch (err) {
        const statusCode = (err as { statusCode?: number }).statusCode;
        if (statusCode === 404 || statusCode === 409) {
          return reply.code(statusCode).send({ error: (err as Error).message });
        }
        throw err;
      }
    }
  );

  // 6. Bank account addition, IFSC resolution & encrypted storage
  app.post<{
    Body: {
      accountHolderName: string;
      accountNumber: string;
      ifscCode: string;
      branchName?: string;
      isPrimary?: boolean;
    };
  }>(
    "/finance/bank-accounts",
    {
      config: { rateLimit: { max: 15, timeWindow: "1 hour" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["accountHolderName", "accountNumber", "ifscCode"],
          properties: {
            accountHolderName: { type: "string", minLength: 2, maxLength: 120 },
            accountNumber: { type: "string", minLength: 9, maxLength: 24 },
            ifscCode: { type: "string", minLength: 11, maxLength: 11 },
            branchName: { type: "string", minLength: 2, maxLength: 120 },
            isPrimary: { type: "boolean" }
          }
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const holderName = request.body.accountHolderName.trim();
      const normalizedAccount = normalizeBankAccountNumber(request.body.accountNumber);
      const normalizedIfsc = normalizeIfscCode(request.body.ifscCode);

      if (!isValidBankAccountNumber(normalizedAccount)) {
        return reply.code(400).send({ error: "Bank account number must contain 9 to 18 digits." });
      }
      if (!isValidIfscCode(normalizedIfsc)) {
        return reply.code(400).send({ error: "Invalid RBI IFSC format (expected 11 characters e.g. HDFC0001234)." });
      }

      const bankMeta = resolveIndianBankFromIfsc(normalizedIfsc);
      const encryptedNumber = encryptBankAccountNumber(normalizedAccount);
      const accountLast4 = normalizedAccount.slice(-4);
      const accountHash = hashFinancialIdentifier("bank", normalizedAccount);

      const created = await withUserTransaction(pool, user.id, async client => {
        const dupSelf = await client.query(
          "SELECT id FROM user_bank_accounts WHERE user_id = $1 AND account_number_hash = $2 AND revoked_at IS NULL LIMIT 1",
          [user.id, accountHash]
        );
        if (dupSelf.rowCount) {
          throw Object.assign(new Error("This bank account is already linked to your profile."), { statusCode: 409 });
        }

        const crossUserConflicts = await client.query<{ conflict_kind: string; conflicting_user_id: string }>(
          "SELECT conflict_kind, conflicting_user_id FROM public.detect_shared_financial_identity($1, NULL, $2, NULL)",
          [user.id, accountHash]
        );

        if (request.body.isPrimary) {
          await client.query(
            "UPDATE user_bank_accounts SET is_primary = false, updated_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
            [user.id]
          );
        }

        const inserted = await client.query<{
          id: string;
          account_holder_name: string;
          ifsc_code: string;
          bank_name: string;
          branch_name: string | null;
          account_number_last4: string;
          verification_status: string;
          verification_mode: "sandbox" | "live";
          is_primary: boolean;
          created_at: string;
        }>(
          `INSERT INTO user_bank_accounts (
             user_id, account_holder_name, ifsc_code, bank_name, branch_name,
             account_number_encrypted, account_number_last4, account_number_hash,
             verification_status, verification_mode, is_primary
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10)
           RETURNING id, account_holder_name, ifsc_code, bank_name, branch_name, account_number_last4,
                     verification_status, verification_mode, is_primary, created_at`,
          [
            user.id,
            holderName,
            normalizedIfsc,
            bankMeta.bankName,
            request.body.branchName?.trim() || bankMeta.branchLabel,
            encryptedNumber,
            accountLast4,
            accountHash,
            gateway.isBankVerificationConfigured() ? "live" : "sandbox",
            Boolean(request.body.isPrimary)
          ]
        );
        const bank = inserted.rows[0];

        if (crossUserConflicts.rows.length > 0) {
          await recordFraudAlert(client, {
            userId: user.id,
            severity: "high",
            alertType: "shared_payout_instrument",
            referenceType: "user_bank_account",
            referenceId: bank.id,
            summary: "Same bank account number linked across multiple distinct user accounts.",
            details: { ifscCode: normalizedIfsc, last4: accountLast4 }
          });
        }

        await client.query(
          `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
           VALUES ($1, 'finance.bank_account.added', 'user_bank_account', $2, 'success', $3::jsonb)`,
          [user.id, bank.id, JSON.stringify({ ifscCode: normalizedIfsc, last4: accountLast4 })]
        );

        return {
          bankAccount: {
            ...bank,
            masked_account_number: maskBankAccountNumber(bank.account_number_last4),
            verification_ref: null,
            verified_holder_name: null,
            verified_at: null
          },
          duplicateInstrumentFlagged: crossUserConflicts.rows.length > 0
        };
      }).catch(err => {
        if ((err as { statusCode?: number }).statusCode === 409) return { conflictError: (err as Error).message };
        throw err;
      });

      if ("conflictError" in created) {
        return reply.code(409).send({ error: created.conflictError });
      }
      return reply.code(201).send(created);
    }
  );

  // 7. Bank ownership verification is fail-closed until a real RazorpayX/approved
  // verification adapter is configured and provider-confirmed results are persisted.
  // Synthetic sandbox references must never mark a beneficiary as verified.
  app.post<{ Params: { id: string } }>(
    "/finance/bank-accounts/:id/verify",
    { config: { rateLimit: { max: 15, timeWindow: "1 hour" } } },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });
      return reply.code(503).send({
        error: "Bank ownership verification is unavailable until an approved live verification provider is configured. This account remains unverified and cannot receive withdrawals."
      });
    }
  );

  app.delete<{ Params: { id: string } }>(
    "/finance/bank-accounts/:id",
    { config: { rateLimit: { max: 20, timeWindow: "1 hour" } } },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });
      const deleted = await withUserTransaction(pool, user.id, async client => {
        const res = await client.query(
          "UPDATE user_bank_accounts SET revoked_at = now(), is_primary = false, updated_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id",
          [request.params.id, user.id]
        );
        return Boolean(res.rowCount);
      });
      if (!deleted) return reply.code(404).send({ error: "Bank account not found." });
      return reply.send({ revoked: true });
    }
  );

  // 8. UPI ID addition & verification
  app.post<{
    Body: { upiId: string; accountHolderName: string; isPrimary?: boolean };
  }>(
    "/finance/upi-accounts",
    {
      config: { rateLimit: { max: 15, timeWindow: "1 hour" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["upiId", "accountHolderName"],
          properties: {
            upiId: { type: "string", minLength: 5, maxLength: 120 },
            accountHolderName: { type: "string", minLength: 2, maxLength: 120 },
            isPrimary: { type: "boolean" }
          }
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const upiId = normalizeUpiId(request.body.upiId);
      if (!isValidUpiId(upiId)) {
        return reply.code(400).send({ error: "Invalid UPI ID format (example: name@okaxis)." });
      }
      const upiHash = hashFinancialIdentifier("upi", upiId);

      const res = await withUserTransaction(pool, user.id, async client => {
        const dupSelf = await client.query(
          "SELECT id FROM user_upi_accounts WHERE user_id = $1 AND upi_hash = $2 AND revoked_at IS NULL LIMIT 1",
          [user.id, upiHash]
        );
        if (dupSelf.rowCount) {
          return { conflictError: "This UPI ID is already added to your account." };
        }

        const crossConflicts = await client.query(
          "SELECT 1 FROM public.detect_shared_financial_identity($1, NULL, NULL, $2) LIMIT 1",
          [user.id, upiHash]
        );

        if (request.body.isPrimary) {
          await client.query(
            "UPDATE user_upi_accounts SET is_primary = false, updated_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
            [user.id]
          );
        }

        const inserted = await client.query(
          `INSERT INTO user_upi_accounts (
             user_id, upi_id, upi_hash, account_holder_name, verification_status, verification_mode, is_primary
           )
           VALUES ($1, $2, $3, $4, 'pending', $5, $6)
           RETURNING id, upi_id, account_holder_name, verification_status, verification_mode, verification_ref, verified_at, is_primary, created_at`,
          [
            user.id,
            upiId,
            upiHash,
            request.body.accountHolderName.trim(),
            gateway.isBankVerificationConfigured() ? "live" : "sandbox",
            Boolean(request.body.isPrimary)
          ]
        );
        const upi = inserted.rows[0];

        if (crossConflicts.rowCount) {
          await recordFraudAlert(client, {
            userId: user.id,
            severity: "high",
            alertType: "shared_payout_instrument",
            referenceType: "user_upi_account",
            referenceId: upi.id,
            summary: "Same UPI ID linked across multiple distinct user accounts."
          });
        }
        return { upiAccount: upi, duplicateInstrumentFlagged: Boolean(crossConflicts.rowCount) };
      });

      if ("conflictError" in res) {
        return reply.code(409).send({ error: res.conflictError });
      }
      return reply.code(201).send(res);
    }
  );

  // UPI beneficiary ownership must be confirmed by a real provider response.
  // Format validation and a synthetic reference are not proof of ownership.
  app.post<{ Params: { id: string } }>(
    "/finance/upi-accounts/:id/verify",
    { config: { rateLimit: { max: 15, timeWindow: "1 hour" } } },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });
      return reply.code(503).send({
        error: "UPI ownership verification is unavailable until an approved live verification provider is configured. This UPI ID remains unverified and cannot receive withdrawals."
      });
    }
  );

  app.delete<{ Params: { id: string } }>(
    "/finance/upi-accounts/:id",
    { config: { rateLimit: { max: 20, timeWindow: "1 hour" } } },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });
      const deleted = await withUserTransaction(pool, user.id, async client => {
        const res = await client.query(
          "UPDATE user_upi_accounts SET revoked_at = now(), is_primary = false, updated_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id",
          [request.params.id, user.id]
        );
        return Boolean(res.rowCount);
      });
      if (!deleted) return reply.code(404).send({ error: "UPI account not found." });
      return reply.send({ revoked: true });
    }
  );

  // 9. Withdrawals to verified Bank or UPI accounts (race-safe row lock + idempotency + fraud checks)
  app.post<{
    Body: {
      payoutChannel: "bank_transfer" | "upi";
      bankAccountId?: string;
      upiAccountId?: string;
      amountPaise: number;
      idempotencyKey?: string;
    };
  }>(
    "/finance/withdrawals",
    {
      config: { rateLimit: { max: 10, timeWindow: "15 minutes" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["payoutChannel", "amountPaise"],
          properties: {
            payoutChannel: { type: "string", enum: ["bank_transfer", "upi"] },
            bankAccountId: { type: "string", format: "uuid" },
            upiAccountId: { type: "string", format: "uuid" },
            amountPaise: { type: "integer", minimum: 1000, maximum: 20000000 },
            idempotencyKey: { type: "string", minLength: 4, maxLength: 120 }
          }
        }
      }
    },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const { payoutChannel, bankAccountId, upiAccountId, amountPaise } = request.body;
      if (payoutChannel === "bank_transfer" && (!bankAccountId || upiAccountId)) {
        return reply.code(400).send({ error: "Provide only bankAccountId for bank transfer withdrawals." });
      }
      if (payoutChannel === "upi" && (!upiAccountId || bankAccountId)) {
        return reply.code(400).send({ error: "Provide only upiAccountId for UPI withdrawals." });
      }
      const idempotencyKey = request.body.idempotencyKey?.trim() || `wdr_${randomUUID()}`;

      try {
        const result = await withUserTransaction(pool, user.id, async client => {
          const existing = await client.query(
            "SELECT * FROM withdrawal_requests WHERE user_id = $1 AND idempotency_key = $2 LIMIT 1",
            [user.id, idempotencyKey]
          );
          if (existing.rows[0]) {
            return { withdrawal: existing.rows[0], idempotentReplay: true };
          }

          const recentVelocity = await client.query<{ count: string }>(
            "SELECT count(*)::text AS count FROM withdrawal_requests WHERE user_id = $1 AND requested_at >= now() - interval '10 minutes'",
            [user.id]
          );
          if (Number(recentVelocity.rows[0]?.count ?? 0) >= 5) {
            await recordFraudAlert(client, {
              userId: user.id,
              severity: "high",
              alertType: "withdrawal_velocity_spike",
              summary: "Blocked rapid burst of withdrawal requests within 10 minutes.",
              details: { amountPaise }
            });
            throw Object.assign(new Error("Withdrawal velocity limit exceeded. Try again later."), { statusCode: 429 });
          }

          if (payoutChannel === "bank_transfer") {
            const bankRes = await client.query<{ verification_status: string }>(
              "SELECT verification_status FROM user_bank_accounts WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL LIMIT 1",
              [bankAccountId, user.id]
            );
            if (!bankRes.rows[0]) {
              await recordFraudAlert(client, {
                userId: user.id,
                severity: "high",
                alertType: "unauthorized_withdrawal_target",
                summary: "Blocked withdrawal referencing an unowned or missing bank account."
              });
              throw Object.assign(new Error("Verified owned bank account is required."), { statusCode: 403 });
            }
            if (bankRes.rows[0].verification_status !== "verified") {
              throw Object.assign(new Error("Bank account must be verified before requesting a withdrawal."), { statusCode: 400 });
            }
          } else {
            const upiRes = await client.query<{ verification_status: string }>(
              "SELECT verification_status FROM user_upi_accounts WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL LIMIT 1",
              [upiAccountId, user.id]
            );
            if (!upiRes.rows[0]) {
              await recordFraudAlert(client, {
                userId: user.id,
                severity: "high",
                alertType: "unauthorized_withdrawal_target",
                summary: "Blocked withdrawal referencing an unowned or missing UPI account."
              });
              throw Object.assign(new Error("Verified owned UPI ID is required."), { statusCode: 403 });
            }
            if (upiRes.rows[0].verification_status !== "verified") {
              throw Object.assign(new Error("UPI ID must be verified before requesting a withdrawal."), { statusCode: 400 });
            }
          }

          const walletIds = await ensureUserWalletIds(client, user.id);
          const lockedWallet = await client.query<{ current_balance_paise: string }>(
            "SELECT current_balance_paise::text FROM financial_accounts WHERE id = $1 FOR UPDATE",
            [walletIds.availableId]
          );
          const available = Number(lockedWallet.rows[0]?.current_balance_paise ?? 0);
          if (available < amountPaise) {
            throw Object.assign(new Error("Insufficient available wallet balance for this withdrawal."), { statusCode: 400 });
          }

          const sysAccounts = await getSystemAccounts(client);
          const withdrawalId = randomUUID();
          const payoutReference = `FCPAY-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString("hex").toUpperCase()}`;
          const receiptNumber = `FCRCPT-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString("hex").toUpperCase()}`;

          const holdTxId = await postDoubleEntryTransaction(client, {
            txType: "withdrawal_hold",
            referenceType: "withdrawal_request",
            referenceId: withdrawalId,
            idempotencyKey: `withdrawal_hold:${withdrawalId}`,
            description: `Withdrawal hold ${payoutReference} (${payoutChannel})`,
            createdByUserId: user.id,
            metadata: { payoutChannel, payoutReference },
            legs: [
              { accountId: walletIds.availableId, userId: user.id, entrySide: "debit", amountPaise },
              { accountId: sysAccounts.SYS_WITHDRAWAL_CLEARING, userId: null, entrySide: "credit", amountPaise }
            ]
          });

          const inserted = await client.query(
            `INSERT INTO withdrawal_requests (
               id, user_id, payout_channel, bank_account_id, upi_account_id, amount_paise,
               status, idempotency_key, payout_reference, receipt_number, hold_ledger_tx_id
             )
             VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8, $9, $10)
             RETURNING *`,
            [
              withdrawalId,
              user.id,
              payoutChannel,
              bankAccountId ?? null,
              upiAccountId ?? null,
              amountPaise,
              idempotencyKey,
              payoutReference,
              receiptNumber,
              holdTxId
            ]
          );

          await client.query(
            `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
             VALUES ($1, 'finance.withdrawal.requested', 'withdrawal_request', $2, 'success', $3::jsonb)`,
            [user.id, withdrawalId, JSON.stringify({ amountPaise, payoutChannel, payoutReference })]
          );

          return { withdrawal: inserted.rows[0], idempotentReplay: false };
        });

        return reply.code(result.idempotentReplay ? 200 : 201).send(result);
      } catch (err) {
        const statusCode = (err as { statusCode?: number }).statusCode;
        if (statusCode === 400 || statusCode === 403 || statusCode === 429) {
          return reply.code(statusCode).send({ error: (err as Error).message });
        }
        throw err;
      }
    }
  );

  // 10. Withdrawal receipt
  app.get<{ Params: { id: string } }>(
    "/finance/withdrawals/:id/receipt",
    { config: { rateLimit: { max: 40, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const user = await loadSession(pool, request);
      if (!user) return reply.code(401).send({ error: "Authentication required." });

      const receipt = await withUserTransaction(pool, user.id, async client => {
        const res = await client.query(
          `SELECT w.id, w.user_id, w.payout_channel, w.amount_paise::int AS amount_paise, w.currency,
                  w.status, w.payout_reference, w.receipt_number, w.utr_number, w.failure_reason,
                  w.requested_at, w.processed_at, w.settled_at, w.failed_at,
                  b.bank_name, b.ifsc_code, b.account_number_last4 AS bank_last4,
                  u.upi_id
             FROM withdrawal_requests w
             LEFT JOIN user_bank_accounts b ON b.id = w.bank_account_id
             LEFT JOIN user_upi_accounts u ON u.id = w.upi_account_id
            WHERE w.id = $1
            LIMIT 1`,
          [request.params.id]
        );
        return res.rows[0] ?? null;
      });
      if (!receipt) return reply.code(404).send({ error: "Withdrawal receipt not found." });
      return reply.send({ receipt });
    }
  );

  // 11. Master Owner Financial Overview Dashboard (master_owner role enforced)
  app.get(
    "/owner/finance/overview",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });
      if (owner.role !== "master_owner") {
        return reply.code(403).send({ error: "Master Owner access required." });
      }

      const overview = await withUserTransaction(pool, owner.id, async client => {
        const [
          paymentStats,
          liabilityStats,
          referralStats,
          withdrawalStats,
          ledgerBalanceStats,
          recentPayments,
          recentWithdrawals,
          fraudAlerts,
          auditEvents
        ] = await Promise.all([
          client.query<{
            verified_paise: string;
            verified_count: string;
            subscription_revenue_paise: string;
            service_revenue_paise: string;
            refunded_paise: string;
            failed_count: string;
            pending_count: string;
            verified_subscription_count: string;
            pending_subscription_count: string;
            active_paid_subscribers_count: string;
          }>(
            `SELECT
               coalesce(sum(CASE WHEN status IN ('verified','refunded','reversed') THEN amount_paise ELSE 0 END), 0)::text AS verified_paise,
               count(*) FILTER (WHERE status IN ('verified','refunded','reversed'))::text AS verified_count,
               coalesce(sum(CASE WHEN status = 'verified' AND order_kind = 'subscription' THEN amount_paise ELSE 0 END), 0)::text AS subscription_revenue_paise,
               coalesce(sum(CASE WHEN status = 'verified' AND order_kind = 'paid_service' THEN amount_paise ELSE 0 END), 0)::text AS service_revenue_paise,
               coalesce(sum(CASE WHEN status IN ('refunded','reversed') THEN amount_paise ELSE 0 END), 0)::text AS refunded_paise,
               count(*) FILTER (WHERE status = 'failed')::text AS failed_count,
               count(*) FILTER (WHERE status IN ('created','pending_verification'))::text AS pending_count,
               count(*) FILTER (WHERE status = 'verified' AND order_kind = 'subscription')::text AS verified_subscription_count,
               count(*) FILTER (WHERE status IN ('created','pending_verification') AND order_kind = 'subscription')::text AS pending_subscription_count,
               (SELECT count(DISTINCT user_id) FROM user_subscriptions WHERE status = 'active' AND expires_at > now())::text AS active_paid_subscribers_count
             FROM payment_orders`
          ),
          client.query<{ available_paise: string; pending_paise: string }>(
            `SELECT
               coalesce(sum(CASE WHEN sub_type = 'user_available_wallet' THEN current_balance_paise ELSE 0 END), 0)::text AS available_paise,
               coalesce(sum(CASE WHEN sub_type = 'user_pending_wallet' THEN current_balance_paise ELSE 0 END), 0)::text AS pending_paise
             FROM financial_accounts
            WHERE owner_user_id IS NOT NULL`
          ),
          client.query<{ credited_paise: string; reversed_paise: string }>(
            `SELECT
               coalesce(sum(CASE WHEN status = 'credited' THEN reward_paise ELSE 0 END), 0)::text AS credited_paise,
               coalesce(sum(CASE WHEN status = 'reversed_refund' THEN reward_paise ELSE 0 END), 0)::text AS reversed_paise
             FROM referral_attributions`
          ),
          client.query<{ succeeded_paise: string; pending_paise: string }>(
            `SELECT
               coalesce(sum(CASE WHEN status = 'succeeded' THEN amount_paise ELSE 0 END), 0)::text AS succeeded_paise,
               coalesce(sum(CASE WHEN status IN ('pending','processing') THEN amount_paise ELSE 0 END), 0)::text AS pending_paise
             FROM withdrawal_requests`
          ),
          client.query<{ total_debits: string; total_credits: string }>(
            `SELECT
               coalesce(sum(CASE WHEN entry_side = 'debit' THEN amount_paise ELSE 0 END), 0)::text AS total_debits,
               coalesce(sum(CASE WHEN entry_side = 'credit' THEN amount_paise ELSE 0 END), 0)::text AS total_credits
             FROM financial_ledger_entries`
          ),
          client.query(
            `SELECT p.id, p.order_kind, p.plan_code, p.provider, p.payment_method, p.gateway_mode,
                    p.amount_paise::int AS amount_paise, p.currency, p.provider_order_id, p.provider_payment_id,
                    p.utr_or_bank_ref, p.payer_upi_id, p.status, p.referral_code_used, p.verification_signature_valid,
                    p.verified_at, p.refunded_at, p.failure_reason, p.created_at, u.email AS user_email
               FROM payment_orders p
               JOIN app_users u ON u.id = p.user_id
              ORDER BY p.created_at DESC
              LIMIT 25`
          ),
          client.query(
            `SELECT w.id, w.payout_channel, w.bank_account_id, w.upi_account_id,
                    w.amount_paise::int AS amount_paise, w.currency, w.status, w.payout_reference,
                    w.receipt_number, w.utr_number, w.failure_reason, w.requested_at, w.processed_at,
                    w.settled_at, w.failed_at, u.email AS user_email,
                    coalesce(b.bank_name || ' ••••' || b.account_number_last4, up.upi_id, 'Payout Target') AS target_label
               FROM withdrawal_requests w
               JOIN app_users u ON u.id = w.user_id
               LEFT JOIN user_bank_accounts b ON b.id = w.bank_account_id
               LEFT JOIN user_upi_accounts up ON up.id = w.upi_account_id
              ORDER BY w.requested_at DESC
              LIMIT 25`
          ),
          client.query(
            `SELECT f.id, f.user_id, u.email AS user_email, f.severity, f.alert_type,
                    f.reference_type, f.reference_id, f.summary, f.details, f.status, f.created_at, f.resolved_at
               FROM financial_fraud_alerts f
               LEFT JOIN app_users u ON u.id = f.user_id
              ORDER BY CASE WHEN f.status IN ('open','investigating') THEN 0 ELSE 1 END, f.created_at DESC
              LIMIT 40`
          ),
          client.query(
            `SELECT id, action, target_type, target_id, outcome, metadata, created_at
               FROM audit_events
              WHERE action LIKE 'finance.%'
              ORDER BY created_at DESC
              LIMIT 30`
          )
        ]);

        const totalDebits = Number(ledgerBalanceStats.rows[0]?.total_debits ?? 0);
        const totalCredits = Number(ledgerBalanceStats.rows[0]?.total_credits ?? 0);
        const openFraudCount = fraudAlerts.rows.filter(
          a => a.status === "open" || a.status === "investigating"
        ).length;

        const payload: OwnerFinanceOverview = {
          gateway_mode: gateway.getGatewayMode(),
          live_provider_configured: gateway.isLiveProviderConfigured(),
          bank_verification_configured: gateway.isBankVerificationConfigured(),
          payout_provider_configured: isRazorpayXConfigured(),
          provider_readiness: getRazorpayXReadiness(),
          metrics: {
            total_verified_payments_paise: Number(paymentStats.rows[0]?.verified_paise ?? 0),
            total_verified_payments_count: Number(paymentStats.rows[0]?.verified_count ?? 0),
            subscription_revenue_paise: Number(paymentStats.rows[0]?.subscription_revenue_paise ?? 0),
            service_revenue_paise: Number(paymentStats.rows[0]?.service_revenue_paise ?? 0),
            user_available_liabilities_paise: Number(liabilityStats.rows[0]?.available_paise ?? 0),
            user_pending_liabilities_paise: Number(liabilityStats.rows[0]?.pending_paise ?? 0),
            referral_rewards_credited_paise: Number(referralStats.rows[0]?.credited_paise ?? 0),
            referral_rewards_reversed_paise: Number(referralStats.rows[0]?.reversed_paise ?? 0),
            total_withdrawals_succeeded_paise: Number(withdrawalStats.rows[0]?.succeeded_paise ?? 0),
            total_withdrawals_pending_paise: Number(withdrawalStats.rows[0]?.pending_paise ?? 0),
            total_refunds_paise: Number(paymentStats.rows[0]?.refunded_paise ?? 0),
            failed_transactions_count: Number(paymentStats.rows[0]?.failed_count ?? 0),
            pending_transactions_count: Number(paymentStats.rows[0]?.pending_count ?? 0),
            active_paid_subscribers_count: Number(paymentStats.rows[0]?.active_paid_subscribers_count ?? 0),
            verified_subscription_payments_count: Number(paymentStats.rows[0]?.verified_subscription_count ?? 0),
            pending_subscription_payments_count: Number(paymentStats.rows[0]?.pending_subscription_count ?? 0),
            open_fraud_alerts_count: openFraudCount,
            ledger_total_debits_paise: totalDebits,
            ledger_total_credits_paise: totalCredits,
            ledger_balanced: totalDebits === totalCredits
          },
          recent_payments: recentPayments.rows,
          recent_withdrawals: recentWithdrawals.rows,
          fraud_alerts: fraudAlerts.rows,
          recent_audit_events: auditEvents.rows
        };
        return payload;
      });

      return reply.send(overview);
    }
  );

  // 12. Master Owner Payout Processing (requires single-use billing.manage Security PIN grant)
  app.post<{
    Params: { id: string };
    Body: { action: "mark_processing" | "submit_payout" | "settle" | "fail"; utrNumber?: string; failureReason?: string };
  }>(
    "/owner/finance/withdrawals/:id/process",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["action"],
          properties: {
            action: { type: "string", enum: ["mark_processing", "submit_payout", "settle", "fail"] },
            utrNumber: { type: "string", minLength: 6, maxLength: 64 },
            failureReason: { type: "string", minLength: 3, maxLength: 240 }
          }
        }
      }
    },
    async (request, reply) => {
      const authorized = await consumeOwnerActionGrant(pool, request, reply, "billing.manage");
      if (!authorized) {
        return reply.code(403).send({ error: "Valid Security PIN verification for billing.manage is required." });
      }
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });
      if (request.body.action === "settle") {
        return reply.code(503).send({
          error: "Manual payout settlement is disabled. Only a provider-confirmed payout status and UTR may settle the ledger."
        });
      }

      if (request.body.action === "submit_payout") {
        try {
          const reserved = await withUserTransaction(pool, owner.id, async client => {
            const found = await client.query<{
              id: string; user_id: string; amount_paise: string; status: string;
              payout_reference: string; payout_channel: "bank_transfer" | "upi";
              fund_account_id: string | null; verification_status: string | null;
              provider_payout_id: string | null; provider_payout_status: string | null;
              provider_payout_idempotency_key: string | null; provider_payout_payload_hash: string | null;
            }>(
              `SELECT w.id, w.user_id, w.amount_paise::text, w.status, w.payout_reference, w.payout_channel,
                      COALESCE(ba.provider_fund_account_id, ua.provider_fund_account_id) AS fund_account_id,
                      COALESCE(ba.verification_status, ua.verification_status) AS verification_status,
                      w.provider_payout_id, w.provider_payout_status,
                      w.provider_payout_idempotency_key, w.provider_payout_payload_hash
                 FROM withdrawal_requests w
                 LEFT JOIN user_bank_accounts ba ON ba.id = w.bank_account_id AND ba.user_id = w.user_id
                 LEFT JOIN user_upi_accounts ua ON ua.id = w.upi_account_id AND ua.user_id = w.user_id
                WHERE w.id = $1
                FOR UPDATE OF w`,
              [request.params.id]
            );
            const w = found.rows[0];
            if (!w) throw Object.assign(new Error("Withdrawal request not found."), { statusCode: 404 });
            if (["failed", "cancelled"].includes(w.status) || (w.status === "succeeded" && !w.provider_payout_id)) {
              throw Object.assign(new Error(`Withdrawal is already finalized (${w.status}).`), { statusCode: 409 });
            }
            if (w.verification_status !== "verified" || !w.fund_account_id) {
              throw Object.assign(new Error("A provider-verified bank or UPI beneficiary is required before payout."), { statusCode: 409 });
            }
            const mode: RazorpayXPayoutMode = w.payout_channel === "upi" ? "UPI" : "IMPS";
            const payloadHash = createHash("sha256")
              .update(JSON.stringify({ withdrawalId: w.id, fundAccountId: w.fund_account_id, amountPaise: Number(w.amount_paise), mode }))
              .digest("hex");
            if (w.provider_payout_payload_hash && w.provider_payout_payload_hash !== payloadHash) {
              throw Object.assign(new Error("Stored payout request does not match the original beneficiary or amount. Manual review required."), { statusCode: 409 });
            }
            const idempotencyKey = w.provider_payout_idempotency_key || randomUUID();
            await client.query(
              `UPDATE withdrawal_requests
                  SET provider_payout_idempotency_key = $2,
                      provider_payout_payload_hash = $3,
                      provider_payout_attempt = CASE WHEN provider_payout_idempotency_key IS NULL THEN provider_payout_attempt + 1 ELSE provider_payout_attempt END,
                      provider_payout_updated_at = now(),
                      status = CASE WHEN status = 'pending' THEN 'processing' ELSE status END,
                      processed_at = coalesce(processed_at, now())
                WHERE id = $1`,
              [w.id, idempotencyKey, payloadHash]
            );
            return {
              id: w.id, amountPaise: Number(w.amount_paise), payoutReference: w.payout_reference,
              fundAccountId: w.fund_account_id, mode, idempotencyKey,
              providerPayoutId: w.provider_payout_id
            };
          });

          const providerResult = reserved.providerPayoutId
            ? await fetchRazorpayXPayout(reserved.providerPayoutId)
            : await createRazorpayXPayout({
                fundAccountId: reserved.fundAccountId,
                amountPaise: reserved.amountPaise,
                mode: reserved.mode,
                referenceId: reserved.payoutReference,
                idempotencyKey: reserved.idempotencyKey
              });
          await withUserTransaction(pool, owner.id, async client => {
            const current = await client.query<{
              provider_payout_id: string | null; amount_paise: string; user_id: string;
              payout_reference: string; status: string; settlement_ledger_tx_id: string | null;
            }>(
              "SELECT provider_payout_id, amount_paise::text, user_id, payout_reference, status, settlement_ledger_tx_id FROM withdrawal_requests WHERE id = $1 FOR UPDATE",
              [reserved.id]
            );
            if (!current.rows[0] || Number(current.rows[0].amount_paise) !== providerResult.amountPaise) {
              throw new Error("Withdrawal changed while the provider payout was being submitted; reconciliation required.");
            }
            if (current.rows[0].provider_payout_id && current.rows[0].provider_payout_id !== providerResult.id) {
              throw new Error("Provider payout ID conflict detected; payout requires manual reconciliation.");
            }
            await client.query(
              `UPDATE withdrawal_requests
                  SET provider_payout_id = $2, provider_payout_status = $3,
                      provider_payout_updated_at = now(), utr_number = coalesce($4, utr_number),
                      failure_reason = $5
                WHERE id = $1`,
              [reserved.id, providerResult.id, providerResult.status, providerResult.utr, providerResult.failureReason]
            );
            if (providerResult.status === "processed" && providerResult.utr && !current.rows[0].settlement_ledger_tx_id) {
              if (current.rows[0].status === "succeeded") {
                throw new Error("Withdrawal is already settled but has no settlement ledger reference; manual reconciliation required.");
              }
              const sysAccounts = await getSystemAccounts(client);
              const amountPaise = Number(current.rows[0].amount_paise);
              const settlementTxId = await postDoubleEntryTransaction(client, {
                txType: "withdrawal_settled",
                referenceType: "withdrawal_request",
                referenceId: reserved.id,
                idempotencyKey: `withdrawal_settle:${reserved.id}`,
                description: `Provider-confirmed payout ${current.rows[0].payout_reference} (UTR ${providerResult.utr})`,
                createdByUserId: owner.id,
                metadata: { provider: "razorpayx", providerPayoutId: providerResult.id, utr: providerResult.utr },
                legs: [
                  { accountId: sysAccounts.SYS_WITHDRAWAL_CLEARING, userId: null, entrySide: "debit", amountPaise },
                  { accountId: sysAccounts.SYS_GATEWAY_CLEARING, userId: null, entrySide: "credit", amountPaise }
                ]
              });
              await client.query(
                `UPDATE withdrawal_requests
                    SET status = 'succeeded', settlement_ledger_tx_id = $2,
                        processed_at = coalesce(processed_at, now()), settled_at = now()
                  WHERE id = $1`,
                [reserved.id, settlementTxId]
              );
            } else if (["failed", "rejected", "cancelled", "reversed"].includes(providerResult.status) &&
                       current.rows[0].status !== "failed") {
              const sysAccounts = await getSystemAccounts(client);
              const walletIds = await ensureUserWalletIds(client, current.rows[0].user_id);
              const amountPaise = Number(current.rows[0].amount_paise);
              const wasSettled = current.rows[0].status === "succeeded" || Boolean(current.rows[0].settlement_ledger_tx_id);
              const reversalTxId = await postDoubleEntryTransaction(client, {
                txType: wasSettled ? "withdrawal_provider_reversal" : "withdrawal_failed_reversal",
                referenceType: "withdrawal_request",
                referenceId: reserved.id,
                idempotencyKey: `withdrawal_provider_reversal:${reserved.id}`,
                description: `Provider-confirmed payout reversal for ${current.rows[0].payout_reference}`,
                createdByUserId: owner.id,
                metadata: { provider: "razorpayx", providerPayoutId: providerResult.id, providerStatus: providerResult.status, failureReason: providerResult.failureReason },
                legs: [
                  { accountId: wasSettled ? sysAccounts.SYS_GATEWAY_CLEARING : sysAccounts.SYS_WITHDRAWAL_CLEARING, userId: null, entrySide: "debit", amountPaise },
                  { accountId: walletIds.availableId, userId: current.rows[0].user_id, entrySide: "credit", amountPaise }
                ]
              });
              await client.query(
                `UPDATE withdrawal_requests
                    SET status = 'failed', failure_reason = $2, settlement_ledger_tx_id = $3,
                        failed_at = now(), provider_payout_updated_at = now()
                  WHERE id = $1`,
                [reserved.id, providerResult.failureReason || `RazorpayX payout ${providerResult.status}`, reversalTxId]
              );
            }
            await client.query(
              `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
               VALUES ($1, 'finance.withdrawal.provider_submitted', 'withdrawal_request', $2, 'success', $3::jsonb)`,
              [owner.id, reserved.id, JSON.stringify({ providerPayoutId: providerResult.id, providerStatus: providerResult.status })]
            );
          });
          return reply.code(202).send({
            withdrawalId: reserved.id,
            providerPayoutId: providerResult.id,
            providerStatus: providerResult.status,
            utr: providerResult.utr,
            settled: false,
            message: "Provider payout submitted. The wallet ledger remains held until a verified provider terminal event is reconciled."
          });
        } catch (err) {
          const statusCode = (err as { statusCode?: number }).statusCode;
          if (statusCode) return reply.code(statusCode).send({ error: (err as Error).message });
          request.log.error({ err, withdrawalId: request.params.id }, "RazorpayX payout submission or persistence failed");
          return reply.code(202).send({
            withdrawalId: request.params.id,
            status: "provider_result_unknown",
            message: "The payout request may have reached the provider. FutureChange has retained its idempotency key; do not create a second payout. Retry the same operation or reconcile the provider record."
          });
        }
      }

      try {
        const updated = await withUserTransaction(pool, owner.id, async client => {
          const wRes = await client.query<{
            id: string;
            user_id: string;
            amount_paise: string;
            status: string;
            payout_reference: string;
            provider_payout_id: string | null;
            provider_payout_status: string | null;
          }>(
            "SELECT id, user_id, amount_paise::text, status, payout_reference, provider_payout_id, provider_payout_status FROM withdrawal_requests WHERE id = $1 FOR UPDATE",
            [request.params.id]
          );
          const w = wRes.rows[0];
          if (!w) throw Object.assign(new Error("Withdrawal request not found."), { statusCode: 404 });
          if (w.status === "succeeded" || w.status === "failed" || w.status === "cancelled") {
            throw Object.assign(new Error(`Withdrawal is already finalized (${w.status}).`), { statusCode: 409 });
          }
          if (request.body.action === "fail" && w.provider_payout_id) {
            throw Object.assign(new Error("A provider payout already exists. Do not manually fail or release its wallet hold; reconcile the provider status instead."), { statusCode: 409 });
          }

          const amountPaise = Number(w.amount_paise);
          const sysAccounts = await getSystemAccounts(client);

          if (request.body.action === "mark_processing") {
            const row = await client.query(
              "UPDATE withdrawal_requests SET status = 'processing', processed_at = coalesce(processed_at, now()) WHERE id = $1 RETURNING *",
              [w.id]
            );
            await client.query(
              `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome)
               VALUES ($1, 'finance.withdrawal.processing', 'withdrawal_request', $2, 'success')`,
              [owner.id, w.id]
            );
            return row.rows[0];
          }

          if (request.body.action === "settle") {
            const utr = request.body.utrNumber?.trim();
            if (!utr) throw Object.assign(new Error("A provider-confirmed UTR is required; placeholder settlement references are not permitted."), { statusCode: 400 });
            const txId = await postDoubleEntryTransaction(client, {
              txType: "withdrawal_settled",
              referenceType: "withdrawal_request",
              referenceId: w.id,
              idempotencyKey: `withdrawal_settle:${w.id}`,
              description: `Settled payout ${w.payout_reference} (UTR ${utr})`,
              createdByUserId: owner.id,
              metadata: { utr },
              legs: [
                { accountId: sysAccounts.SYS_WITHDRAWAL_CLEARING, userId: null, entrySide: "debit", amountPaise },
                { accountId: sysAccounts.SYS_GATEWAY_CLEARING, userId: null, entrySide: "credit", amountPaise }
              ]
            });
            const row = await client.query(
              `UPDATE withdrawal_requests
                  SET status = 'succeeded', utr_number = $2, settlement_ledger_tx_id = $3,
                      processed_at = coalesce(processed_at, now()), settled_at = now()
                WHERE id = $1
                RETURNING *`,
              [w.id, utr, txId]
            );
            await client.query(
              `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
               VALUES ($1, 'finance.withdrawal.settled', 'withdrawal_request', $2, 'success', $3::jsonb)`,
              [owner.id, w.id, JSON.stringify({ amountPaise, utr })]
            );
            return row.rows[0];
          }

          const walletIds = await ensureUserWalletIds(client, w.user_id);
          const failureReason = request.body.failureReason?.trim() || "Payout rejected by beneficiary bank / NPCI.";
          const reversalTxId = await postDoubleEntryTransaction(client, {
            txType: "withdrawal_failed_reversal",
            referenceType: "withdrawal_request",
            referenceId: w.id,
            idempotencyKey: `withdrawal_fail:${w.id}`,
            description: `Payout failure reversal for ${w.payout_reference}`,
            createdByUserId: owner.id,
            metadata: { failureReason },
            legs: [
              { accountId: sysAccounts.SYS_WITHDRAWAL_CLEARING, userId: null, entrySide: "debit", amountPaise },
              { accountId: walletIds.availableId, userId: w.user_id, entrySide: "credit", amountPaise }
            ]
          });
          const row = await client.query(
            `UPDATE withdrawal_requests
                SET status = 'failed', failure_reason = $2, settlement_ledger_tx_id = $3,
                    processed_at = coalesce(processed_at, now()), failed_at = now()
              WHERE id = $1
              RETURNING *`,
            [w.id, failureReason, reversalTxId]
          );
          await client.query(
            `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
             VALUES ($1, 'finance.withdrawal.failed_reversed', 'withdrawal_request', $2, 'success', $3::jsonb)`,
            [owner.id, w.id, JSON.stringify({ amountPaise, failureReason })]
          );
          return row.rows[0];
        });

        return reply.send({ withdrawal: updated });
      } catch (err) {
        const statusCode = (err as { statusCode?: number }).statusCode;
        if (statusCode === 404 || statusCode === 409) {
          return reply.code(statusCode).send({ error: (err as Error).message });
        }
        throw err;
      }
    }
  );

  // 13. Master Owner Verified Payment Refund & Referral Clawback (requires billing.manage PIN grant)
  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    "/owner/finance/payments/:id/refund",
    {
      config: { rateLimit: { max: 15, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["reason"],
          properties: {
            reason: { type: "string", minLength: 3, maxLength: 240 }
          }
        }
      }
    },
    async (request, reply) => {
      const authorized = await consumeOwnerActionGrant(pool, request, reply, "billing.manage");
      if (!authorized) {
        return reply.code(403).send({ error: "Valid Security PIN verification for billing.manage is required." });
      }
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });

      // Ask the payment provider to execute or reconcile the refund before touching
      // the internal ledger. Reuse the same idempotency key for safe retries.
      const initialOrder = await withUserTransaction(pool, owner.id, async client => {
        const result = await client.query<{
          id: string;
          user_id: string;
          order_kind: PaymentOrderKind;
          amount_paise: string;
          status: string;
          provider: PaymentProvider;
          provider_payment_id: string | null;
          provider_refund_id: string | null;
        }>(
          `SELECT id, user_id, order_kind, amount_paise::text, status, provider,
                  provider_payment_id, provider_refund_id
             FROM payment_orders WHERE id = $1`,
          [request.params.id]
        );
        return result.rows[0] ?? null;
      });
      if (!initialOrder) return reply.code(404).send({ error: "Payment order not found." });
      if (initialOrder.status !== "verified" && initialOrder.status !== "refund_pending") {
        return reply.code(409).send({ error: `Only verified or pending-refund payments can be refunded (current status: ${initialOrder.status}).` });
      }
      if (initialOrder.provider !== "razorpay_sandbox" || !initialOrder.provider_payment_id) {
        return reply.code(503).send({ error: "A real Razorpay payment ID is required. Synthetic sandbox and unsupported-provider refunds are disabled." });
      }

      const refundState = await withUserTransaction(pool, owner.id, async client => {
        const locked = await client.query<{
          status: string;
          provider_refund_id: string | null;
          provider_refund_status: string | null;
          provider_refund_idempotency_key: string | null;
          provider_refund_attempt: number;
        }>(
          `SELECT status, provider_refund_id, provider_refund_status,
                  provider_refund_idempotency_key, provider_refund_attempt
             FROM payment_orders WHERE id = $1 FOR UPDATE`,
          [initialOrder.id]
        );
        const current = locked.rows[0];
        if (!current || (current.status !== "verified" && current.status !== "refund_pending")) return null;

        let idempotencyKey = current.provider_refund_idempotency_key;
        let refundId = current.provider_refund_id;
        if (!idempotencyKey || current.provider_refund_status === "failed") {
          idempotencyKey = `fcr_${randomUUID().replace(/-/g, "")}`;
          refundId = null;
          await client.query(
            `UPDATE payment_orders
                SET status = 'refund_pending',
                    provider_refund_id = NULL,
                    provider_refund_status = 'pending',
                    provider_refund_idempotency_key = $2,
                    provider_refund_attempt = provider_refund_attempt + 1,
                    provider_refund_requested_at = now(),
                    provider_refund_updated_at = now(),
                    updated_at = now()
              WHERE id = $1`,
            [initialOrder.id, idempotencyKey]
          );
        }
        return { idempotencyKey, refundId };
      });
      if (!refundState) {
        return reply.code(409).send({ error: "Payment changed while the refund was being prepared. Refresh the financial record and retry." });
      }

      let providerRefund: ProviderRefundResult;
      try {
        providerRefund = refundState.refundId
          ? await gateway.fetchRefund(refundState.refundId)
          : await gateway.refundPayment({
              provider: initialOrder.provider,
              providerPaymentId: initialOrder.provider_payment_id,
              amountPaise: Number(initialOrder.amount_paise),
              idempotencyKey: refundState.idempotencyKey
            });
      } catch (error) {
        request.log.error({ err: error, paymentOrderId: initialOrder.id }, "Razorpay refund request or lookup failed");
        return reply.code(502).send({ error: "Razorpay has not confirmed the refund request. No ledger reversal or subscription cancellation was recorded; retry safely." });
      }

      if (providerRefund.paymentId !== initialOrder.provider_payment_id ||
          providerRefund.amountPaise !== Number(initialOrder.amount_paise)) {
        request.log.error({ paymentOrderId: initialOrder.id, providerRefundId: providerRefund.refundId }, "Razorpay refund response mismatch");
        return reply.code(502).send({ error: "Razorpay refund details did not match the original payment. The payment remains unchanged for manual review." });
      }

      if (providerRefund.status !== "processed") {
        await withUserTransaction(pool, owner.id, async client => {
          await client.query(
            `UPDATE payment_orders
                SET status = CASE WHEN $2 = 'pending' THEN 'refund_pending' WHEN $2 = 'failed' THEN 'verified' ELSE status END,
                    provider_refund_id = $3,
                    provider_refund_status = $2,
                    provider_refund_requested_at = coalesce(provider_refund_requested_at, now()),
                    provider_refund_updated_at = now(),
                    updated_at = now()
              WHERE id = $1 AND status IN ('verified', 'refund_pending')`,
            [initialOrder.id, providerRefund.status, providerRefund.refundId]
          );
          await client.query(
            `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
             VALUES ($1, 'finance.payment.refund_provider_update', 'payment_order', $2, $3, $4::jsonb)`,
            [owner.id, initialOrder.id, providerRefund.status === "pending" ? "pending" : "failure",
             JSON.stringify({ providerRefundId: providerRefund.refundId, providerStatus: providerRefund.status })]
          );
        });
        if (providerRefund.status === "pending") {
          return reply.code(202).send({
            refunded: false,
            pending: true,
            orderId: initialOrder.id,
            providerRefundId: providerRefund.refundId,
            message: "Razorpay accepted the refund but has not confirmed completion. The ledger and subscription remain unchanged until reconciliation confirms it."
          });
        }
        return reply.code(502).send({
          refunded: false,
          pending: false,
          orderId: initialOrder.id,
          providerRefundId: providerRefund.refundId,
          error: "Razorpay reports that the refund failed. No ledger reversal or subscription cancellation was recorded."
        });
      }

      try {
        const res = await withUserTransaction(pool, owner.id, async client => {
          const orderRes = await client.query<{
            id: string;
            user_id: string;
            order_kind: PaymentOrderKind;
            amount_paise: string;
            status: string;
            provider_order_id: string;
            provider_refund_id: string | null;
          }>(
            "SELECT id, user_id, order_kind, amount_paise::text, status, provider_order_id, provider_refund_id FROM payment_orders WHERE id = $1 FOR UPDATE",
            [request.params.id]
          );
          const order = orderRes.rows[0];
          if (!order) throw Object.assign(new Error("Payment order not found."), { statusCode: 404 });
          if (order.status !== "verified" && order.status !== "refund_pending") {
            throw Object.assign(new Error(`Only verified or pending-refund payments can be refunded (current status: ${order.status}).`), { statusCode: 409 });
          }
          if (order.provider_refund_id && order.provider_refund_id !== providerRefund.refundId) {
            throw Object.assign(new Error("A different provider refund is already associated with this payment."), { statusCode: 409 });
          }
          if (!order.provider_refund_id) {
            await client.query(
              `UPDATE payment_orders
                  SET provider_refund_id = $2, provider_refund_status = 'processed',
                      provider_refund_requested_at = coalesce(provider_refund_requested_at, now()),
                      provider_refund_updated_at = now(), updated_at = now()
                WHERE id = $1`,
              [order.id, providerRefund.refundId]
            );
          }

          const amountPaise = Number(order.amount_paise);
          const sysAccounts = await getSystemAccounts(client);

          if (order.order_kind === "wallet_deposit") {
            const walletIds = await ensureUserWalletIds(client, order.user_id);
            const walletCheck = await client.query<{ current_balance_paise: string }>(
              "SELECT current_balance_paise::text FROM financial_accounts WHERE id = $1 FOR UPDATE",
              [walletIds.availableId]
            );
            if (Number(walletCheck.rows[0]?.current_balance_paise ?? 0) < amountPaise) {
              throw Object.assign(
                new Error("User wallet balance is below the deposit refund amount; resolve payout before reversing."),
                { statusCode: 409 }
              );
            }
            const refundTx = await postDoubleEntryTransaction(client, {
              txType: "payment_reversal",
              referenceType: "payment_order",
              referenceId: order.id,
              idempotencyKey: `refund:${order.id}`,
              description: `Deposit reversal for ${order.provider_order_id}: ${request.body.reason.trim()}`,
              createdByUserId: owner.id,
              metadata: { reason: request.body.reason.trim() },
              legs: [
                { accountId: walletIds.availableId, userId: order.user_id, entrySide: "debit", amountPaise },
                { accountId: sysAccounts.SYS_GATEWAY_CLEARING, userId: null, entrySide: "credit", amountPaise }
              ]
            });
            await client.query(
              "UPDATE payment_orders SET status = 'reversed', provider_refund_status = 'processed', refund_ledger_transaction_id = $2, refunded_at = now(), updated_at = now() WHERE id = $1",
              [order.id, refundTx]
            );
            return { refunded: true, orderId: order.id, referralClawedBackPaise: 0 };
          }

          const refundTx = await postDoubleEntryTransaction(client, {
            txType: "refund",
            referenceType: "payment_order",
            referenceId: order.id,
            idempotencyKey: `refund:${order.id}`,
            description: `Refund for ${order.provider_order_id}: ${request.body.reason.trim()}`,
            createdByUserId: owner.id,
            metadata: { reason: request.body.reason.trim() },
            legs: [
              { accountId: sysAccounts.SYS_REFUND_CONTRA, userId: null, entrySide: "debit", amountPaise },
              { accountId: sysAccounts.SYS_GATEWAY_CLEARING, userId: null, entrySide: "credit", amountPaise }
            ]
          });

          await client.query(
            "UPDATE payment_orders SET status = 'refunded', provider_refund_status = 'processed', refund_ledger_transaction_id = $2, refunded_at = now(), updated_at = now() WHERE id = $1",
            [order.id, refundTx]
          );
          await client.query(
            "UPDATE user_subscriptions SET status = 'refunded', cancelled_at = now() WHERE payment_order_id = $1 AND status = 'active'",
            [order.id]
          );

          let referralClawedBackPaise = 0;
          const attribRes = await client.query<{ id: string; referrer_user_id: string; reward_paise: string }>(
            "SELECT id, referrer_user_id, reward_paise::text FROM referral_attributions WHERE source_payment_id = $1 AND status = 'credited' FOR UPDATE",
            [order.id]
          );
          const attrib = attribRes.rows[0];
          if (attrib && Number(attrib.reward_paise) > 0) {
            const rewardPaise = Number(attrib.reward_paise);
            const refWallets = await ensureUserWalletIds(client, attrib.referrer_user_id);
            const refAvail = await client.query<{ current_balance_paise: string }>(
              "SELECT current_balance_paise::text FROM financial_accounts WHERE id = $1 FOR UPDATE",
              [refWallets.availableId]
            );
            const currentAvail = Number(refAvail.rows[0]?.current_balance_paise ?? 0);
            if (currentAvail >= rewardPaise) {
              const clawbackTxId = await postDoubleEntryTransaction(client, {
                txType: "payment_reversal",
                referenceType: "referral_attribution",
                referenceId: attrib.id,
                idempotencyKey: `referral_clawback:${order.id}`,
                description: `Referral reward reversed due to payment refund (${order.provider_order_id})`,
                createdByUserId: owner.id,
                legs: [
                  { accountId: refWallets.availableId, userId: attrib.referrer_user_id, entrySide: "debit", amountPaise: rewardPaise },
                  { accountId: sysAccounts.SYS_REFERRAL_EXPENSE, userId: null, entrySide: "credit", amountPaise: rewardPaise }
                ]
              });
              await client.query(
                "UPDATE referral_attributions SET status = 'reversed_refund', reversal_ledger_transaction_id = $2, reversed_at = now() WHERE id = $1",
                [attrib.id, clawbackTxId]
              );
              referralClawedBackPaise = rewardPaise;
            } else {
              await recordFraudAlert(client, {
                userId: attrib.referrer_user_id,
                severity: "high",
                alertType: "referral_clawback_shortfall",
                referenceType: "referral_attribution",
                referenceId: attrib.id,
                summary: "Referred payment refunded after referrer withdrew earned reward; manual recovery review required.",
                details: { rewardPaise, availableBalancePaise: currentAvail, orderId: order.id }
              });
            }
          }

          await client.query(
            `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
             VALUES ($1, 'finance.payment.refunded', 'payment_order', $2, 'success', $3::jsonb)`,
            [owner.id, order.id, JSON.stringify({ amountPaise, referralClawedBackPaise, reason: request.body.reason.trim() })]
          );

          return { refunded: true, orderId: order.id, referralClawedBackPaise };
        });

        return reply.send(res);
      } catch (err) {
        const statusCode = (err as { statusCode?: number }).statusCode;
        if (statusCode === 400 || statusCode === 404 || statusCode === 409) {
          return reply.code(statusCode).send({ error: (err as Error).message });
        }
        throw err;
      }
    }
  );

  // 14. Master Owner Fraud Alert Resolution (requires billing.manage PIN grant)
  app.post<{
    Params: { id: string };
    Body: { status: "investigating" | "resolved" | "confirmed_fraud" };
  }>(
    "/owner/finance/fraud-alerts/:id/resolve",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["status"],
          properties: {
            status: { type: "string", enum: ["investigating", "resolved", "confirmed_fraud"] }
          }
        }
      }
    },
    async (request, reply) => {
      const authorized = await consumeOwnerActionGrant(pool, request, reply, "billing.manage");
      if (!authorized) {
        return reply.code(403).send({ error: "Valid Security PIN verification for billing.manage is required." });
      }
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });

      const updated = await withUserTransaction(pool, owner.id, async client => {
        const res = await client.query(
          `UPDATE financial_fraud_alerts
              SET status = $2,
                  resolved_by_user_id = $3,
                  resolved_at = CASE WHEN $2 IN ('resolved','confirmed_fraud') THEN now() ELSE NULL END
            WHERE id = $1
            RETURNING *`,
          [request.params.id, request.body.status, owner.id]
        );
        if (!res.rows[0]) return null;
        await client.query(
          `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
           VALUES ($1, 'finance.fraud_alert.updated', 'financial_fraud_alert', $2, 'success', $3::jsonb)`,
          [owner.id, request.params.id, JSON.stringify({ status: request.body.status })]
        );
        return res.rows[0];
      });
      if (!updated) return reply.code(404).send({ error: "Fraud alert not found." });
      return reply.send({ alert: updated });
    }
  );

  // 15. Controlled, audited double-entry adjustment (never silent)
  app.post<{
    Body: {
      userEmail: string;
      direction: "credit" | "debit";
      amountPaise: number;
      reason: string;
      idempotencyKey?: string;
    };
  }>(
    "/owner/finance/ledger/adjust",
    {
      config: { rateLimit: { max: 10, timeWindow: "15 minutes" } },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["userEmail", "direction", "amountPaise", "reason"],
          properties: {
            userEmail: { type: "string", minLength: 3, maxLength: 254 },
            direction: { type: "string", enum: ["credit", "debit"] },
            amountPaise: { type: "integer", minimum: 100, maximum: 5000000 },
            reason: { type: "string", minLength: 5, maxLength: 240 },
            idempotencyKey: { type: "string", minLength: 4, maxLength: 120 }
          }
        }
      }
    },
    async (request, reply) => {
      const authorized = await consumeOwnerActionGrant(pool, request, reply, "billing.manage");
      if (!authorized) {
        return reply.code(403).send({ error: "Valid Security PIN verification for billing.manage is required." });
      }
      const owner = await loadSession(pool, request);
      if (!owner) return reply.code(401).send({ error: "Authentication required." });

      const targetEmail = request.body.userEmail.trim().toLowerCase();
      const idempotencyKey = request.body.idempotencyKey?.trim() || `adj_${randomUUID()}`;

      try {
        const res = await withUserTransaction(pool, owner.id, async client => {
          const userRes = await client.query<{ id: string }>(
            "SELECT id FROM app_users WHERE lower(email) = $1 LIMIT 1",
            [targetEmail]
          );
          const targetUserId = userRes.rows[0]?.id;
          if (!targetUserId) {
            throw Object.assign(new Error("Target user account was not found."), { statusCode: 404 });
          }

          const walletIds = await ensureUserWalletIds(client, targetUserId);
          const sysAccounts = await getSystemAccounts(client);
          const amountPaise = request.body.amountPaise;

          const legs: LedgerLegInput[] =
            request.body.direction === "credit"
              ? [
                  { accountId: sysAccounts.SYS_PLATFORM_ADJUSTMENT, userId: null, entrySide: "debit", amountPaise },
                  { accountId: walletIds.availableId, userId: targetUserId, entrySide: "credit", amountPaise }
                ]
              : [
                  { accountId: walletIds.availableId, userId: targetUserId, entrySide: "debit", amountPaise },
                  { accountId: sysAccounts.SYS_PLATFORM_ADJUSTMENT, userId: null, entrySide: "credit", amountPaise }
                ];

          const txId = await postDoubleEntryTransaction(client, {
            txType: "manual_adjustment",
            referenceType: "user_wallet",
            referenceId: targetUserId,
            idempotencyKey,
            description: `Owner ledger adjustment (${request.body.direction}): ${request.body.reason.trim()}`,
            createdByUserId: owner.id,
            metadata: { targetEmail, direction: request.body.direction, reason: request.body.reason.trim() },
            legs
          });

          await client.query(
            `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
             VALUES ($1, 'finance.ledger.adjusted', 'user', $2, 'success', $3::jsonb)`,
            [owner.id, targetUserId, JSON.stringify({ direction: request.body.direction, amountPaise, txId })]
          );

          return { transactionId: txId, targetUserId };
        });

        return reply.status(201).send(res);
      } catch (err) {
        const statusCode = (err as { statusCode?: number }).statusCode;
        if (statusCode === 404) {
          return reply.code(404).send({ error: (err as Error).message });
        }
        if (err instanceof Error && /cannot go negative/i.test(err.message)) {
          return reply.code(409).send({ error: "Debit adjustment exceeds the user's available wallet balance." });
        }
        throw err;
      }
    }
  );

  // 16. Razorpay webhook: authenticate the exact raw payload and record a pending confirmation.
  // The webhook alone never activates a subscription; the payment is independently fetched
  // from Razorpay by the authenticated verification route before ledger posting.
  app.post<{
    Body: {
      event: string;
      payload?: { payment?: { entity?: { id?: string; order_id?: string; error_description?: string } } };
    };
  }>(
    "/finance/webhooks/gateway",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const signature =
        typeof request.headers["x-razorpay-signature"] === "string"
          ? request.headers["x-razorpay-signature"]
          : typeof request.headers["x-futurechange-signature"] === "string"
            ? request.headers["x-futurechange-signature"]
            : "";
      const rawBody = (request as typeof request & { rawBody?: Buffer }).rawBody;
      if (!rawBody || !signature || !gateway.verifyWebhookSignature(rawBody.toString("utf8"), signature)) {
        return reply.code(401).send({ error: "Invalid gateway webhook signature." });
      }

      const event = request.body?.event;
      const payment = request.body?.payload?.payment?.entity;
      const providerOrderId = payment?.order_id;
      const providerPaymentId = payment?.id;
      if (
        !providerOrderId ||
        !providerPaymentId ||
        (event !== "payment.captured" && event !== "payment.failed")
      ) {
        return reply.code(400).send({ error: "Unsupported or incomplete Razorpay webhook event." });
      }

      const rawPayload = (request as typeof request & { rawBody?: Buffer }).rawBody;
      if (!rawPayload?.length) {
        return reply.code(400).send({ error: "Original webhook payload is unavailable; refusing non-idempotent processing." });
      }
      const payloadSha256 = createHash("sha256").update(rawPayload).digest("hex");
      const eventHeader = request.headers["x-razorpay-event-id"];
      const suppliedEventId = typeof eventHeader === "string" ? eventHeader.trim() : "";
      if (suppliedEventId && (suppliedEventId.length < 8 || suppliedEventId.length > 255 || Array.from(suppliedEventId).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))) {
        return reply.code(400).send({ error: "Invalid Razorpay event ID header." });
      }
      // The delivery ID is useful for collision detection, but is not part of the
      // body HMAC. The database also enforces uniqueness on the exact signed payload hash.
      const providerEventId = suppliedEventId || `sha256:${payloadSha256}`;

      const ownerLookup = await pool.query<{ owner_id: string | null }>(
        "SELECT public.lookup_payment_order_owner($1) AS owner_id",
        [providerOrderId]
      );
      const orderOwnerId = ownerLookup.rows[0]?.owner_id;
      if (!orderOwnerId) return reply.code(404).send({ error: "Payment order not found." });

      const outcome = await withUserTransaction(pool, orderOwnerId, async client => {
        const accepted = await client.query<{ id: string; payload_sha256: string }>(
          `INSERT INTO payment_webhook_events
             (user_id, provider, provider_event_id, payload_sha256, provider_order_id, event_type)
           VALUES ($1, 'razorpay', $2, $3, $4, $5)
           ON CONFLICT DO NOTHING
           RETURNING id, payload_sha256`,
          [orderOwnerId, providerEventId, payloadSha256, providerOrderId, event]
        );

        if (!accepted.rows[0]) {
          const prior = await client.query<{ id: string; payload_sha256: string; user_id: string; provider_order_id: string; event_type: string }>(
            `SELECT id, payload_sha256, user_id, provider_order_id, event_type
               FROM payment_webhook_events
              WHERE provider = 'razorpay'
                AND (provider_event_id = $1 OR payload_sha256 = $2)`,
            [providerEventId, payloadSha256]
          );
          const existing = prior.rows[0];
          if (prior.rows.length !== 1 || !existing || existing.user_id !== orderOwnerId ||
              existing.provider_order_id !== providerOrderId || existing.event_type !== event ||
              existing.payload_sha256 !== payloadSha256) {
            await recordFraudAlert(client, {
              userId: orderOwnerId,
              severity: "high",
              alertType: "payment_webhook_event_collision",
              referenceType: "payment_order",
              referenceId: null,
              summary: "A previously received provider webhook event ID was reused with different payment data.",
              details: { providerEventId, providerOrderId, event }
            });
            return { duplicate: false, conflict: true };
          }
          return { duplicate: true, conflict: false };
        }

        if (event === "payment.failed") {
          await client.query(
            `UPDATE payment_orders
                SET status = 'failed', failure_reason = $2, updated_at = now()
              WHERE provider_order_id = $1
                AND (status = 'created' OR (status = 'pending_verification' AND provider_payment_id IS NULL))`,
            [providerOrderId, payment?.error_description?.slice(0, 240) || "Razorpay reported payment failure."]
          );
          await client.query(
            `INSERT INTO audit_events (actor_user_id, action, target_type, outcome, metadata)
             VALUES ($1, 'finance.webhook.payment_failed', 'payment_order', 'failure', $2::jsonb)`,
            [orderOwnerId, JSON.stringify({ providerOrderId, providerPaymentId, providerEventId })]
          );
        } else {
          const order = await client.query<{ id: string; status: string; provider_payment_id: string | null }>(
            `SELECT id, status, provider_payment_id FROM payment_orders
              WHERE provider_order_id = $1 FOR UPDATE`,
            [providerOrderId]
          );
          const current = order.rows[0];
          if (!current) {
            await client.query(
              "UPDATE payment_webhook_events SET processing_status = 'rejected', processed_at = now() WHERE id = $1",
              [accepted.rows[0].id]
            );
            return { duplicate: false, conflict: true };
          }
          if (current.status === "refunded" || current.status === "reversed") {
            await recordFraudAlert(client, {
              userId: orderOwnerId,
              severity: "critical",
              alertType: "captured_webhook_after_payment_reversal",
              referenceType: "payment_order",
              referenceId: current.id,
              summary: "A captured webhook arrived for an order already marked refunded or reversed; automatic state changes were blocked.",
              details: { providerOrderId, providerPaymentId, status: current.status }
            });
            await client.query(
              "UPDATE payment_webhook_events SET processing_status = 'rejected', processed_at = now() WHERE id = $1",
              [accepted.rows[0].id]
            );
            return { duplicate: false, conflict: true };
          }
          if (current.provider_payment_id && current.provider_payment_id !== providerPaymentId) {
            await recordFraudAlert(client, {
              userId: orderOwnerId,
              severity: current.status === "verified" ? "critical" : "high",
              alertType: "payment_webhook_payment_id_mismatch",
              referenceType: "payment_order",
              referenceId: current.id,
              summary: "A captured webhook referenced a different payment ID than the one already associated with this order.",
              details: { providerOrderId, existingPaymentId: current.provider_payment_id, incomingPaymentId: providerPaymentId }
            });
            await client.query(
              "UPDATE payment_webhook_events SET processing_status = 'rejected', processed_at = now() WHERE id = $1",
              [accepted.rows[0].id]
            );
            return { duplicate: false, conflict: true };
          }
          if (current.status !== "verified") {
            await client.query(
              `UPDATE payment_orders
                  SET status = 'pending_verification',
                      provider_payment_id = $2,
                      failure_reason = NULL,
                      updated_at = now()
                WHERE provider_order_id = $1
                  AND (provider_payment_id IS NULL OR provider_payment_id = $2)`,
              [providerOrderId, providerPaymentId]
            );
          }
          await client.query(
            `INSERT INTO audit_events (actor_user_id, action, target_type, outcome, metadata)
             VALUES ($1, 'finance.webhook.payment_captured_pending_verification', 'payment_order', 'success', $2::jsonb)`,
            [orderOwnerId, JSON.stringify({ providerOrderId, providerPaymentId, providerEventId })]
          );
        }

        await client.query(
          `UPDATE payment_webhook_events SET processing_status = 'processed', processed_at = now() WHERE id = $1`,
          [accepted.rows[0].id]
        );
        return { duplicate: false, conflict: false };
      });

      if (outcome.conflict) {
        return reply.code(409).send({ error: "Webhook event conflicts with previously recorded payment data; flagged for review." });
      }
      if (outcome.duplicate) {
        return reply.send({ accepted: true, duplicate: true, verification: "already_recorded" });
      }
      return reply.send({ accepted: true, duplicate: false, verification: "pending_provider_api_confirmation" });
    }
  );

  // 17. RazorpayX payout webhook: signed provider status is reconciled to the wallet ledger.
  app.post<{
    Body: {
      event: string;
      payload?: { payout?: { entity?: {
        id?: string; status?: string; amount?: number; currency?: string; utr?: string | null;
        reference_id?: string; fund_account_id?: string; failure_reason?: string | null; status_details?: { description?: string | null };
      } } };
    };
  }>(
    "/finance/webhooks/razorpayx",
    { config: { rateLimit: { max: 90, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const signature = typeof request.headers["x-razorpay-signature"] === "string"
        ? request.headers["x-razorpay-signature"] : "";
      const rawBody = (request as typeof request & { rawBody?: Buffer }).rawBody;
      if (!rawBody || !signature || !verifyRazorpayXWebhookSignature(rawBody.toString("utf8"), signature)) {
        return reply.code(401).send({ error: "Invalid RazorpayX webhook signature." });
      }
      const payout = request.body?.payload?.payout?.entity;
      const event = request.body?.event;
      const eventStatus: Record<string, string> = {
        "payout.pending": "pending",
        "payout.rejected": "rejected",
        "payout.queued": "queued",
        "payout.initiated": "processing",
        "payout.processed": "processed",
        "payout.reversed": "reversed",
        "payout.failed": "failed",
        "payout.cancelled": "cancelled"
      };
      const mappedStatus = event ? eventStatus[event] : undefined;
      if (!payout?.id || !mappedStatus || !Number.isSafeInteger(payout.amount) ||
          payout.amount === undefined || payout.amount <= 0 || payout.currency !== "INR") {
        return reply.code(400).send({ error: "Unsupported or incomplete RazorpayX payout webhook." });
      }
      if (payout.status && payout.status !== mappedStatus) {
        return reply.code(400).send({ error: "RazorpayX payout event and entity status do not match." });
      }
      if (mappedStatus === "processed" && !payout.utr) {
        return reply.code(400).send({ error: "A processed RazorpayX payout webhook must include its provider UTR." });
      }
      const payloadSha256 = createHash("sha256").update(rawBody).digest("hex");
      const eventHeader = request.headers["x-razorpay-event-id"];
      const suppliedEventId = typeof eventHeader === "string" ? eventHeader.trim() : "";
      if (suppliedEventId && (suppliedEventId.length < 8 || suppliedEventId.length > 255 ||
          Array.from(suppliedEventId).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))) {
        return reply.code(400).send({ error: "Invalid RazorpayX event ID header." });
      }
      const providerEventId = suppliedEventId || `sha256:${payloadSha256}`;
      const ownerLookup = await pool.query<{ owner_id: string | null }>(
        "SELECT public.lookup_withdrawal_owner($1) AS owner_id",
        [payout.id]
      );
      const ownerId = ownerLookup.rows[0]?.owner_id;
      if (!ownerId) return reply.code(404).send({ error: "Payout is not associated with a FutureChange withdrawal." });

      const sanitizedPayload = {
        payout_id: payout.id,
        status: mappedStatus,
        amount: payout.amount,
        currency: payout.currency,
        utr: payout.utr ?? null,
        reference_id: payout.reference_id ?? null,
        fund_account_id: payout.fund_account_id ?? null
      };
      const outcome = await withUserTransaction(pool, ownerId, async client => {
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO financial_provider_webhook_events
             (user_id, provider, provider_event_id, payload_sha256, event_type, payload)
           VALUES ($1, 'razorpayx', $2, $3, $4, $5::jsonb)
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [ownerId, providerEventId, payloadSha256, event, JSON.stringify(sanitizedPayload)]
        );
        let eventRowId = inserted.rows[0]?.id;
        if (!eventRowId) {
          const prior = await client.query<{
            id: string; user_id: string; provider_event_id: string; payload_sha256: string;
            event_type: string; processing_status: string;
          }>(
            `SELECT id, user_id, provider_event_id, payload_sha256, event_type, processing_status
               FROM financial_provider_webhook_events
              WHERE provider = 'razorpayx' AND (provider_event_id = $1 OR payload_sha256 = $2)`,
            [providerEventId, payloadSha256]
          );
          const previous = prior.rows[0];
          if (prior.rows.length !== 1 || !previous || previous.user_id !== ownerId ||
              previous.provider_event_id !== providerEventId || previous.payload_sha256 !== payloadSha256 ||
              previous.event_type !== event) {
            await recordFraudAlert(client, {
              userId: ownerId, severity: "critical", alertType: "razorpayx_webhook_collision",
              referenceType: "withdrawal_request", referenceId: null,
              summary: "A RazorpayX webhook event ID or payload hash was reused with conflicting payout data.",
              details: { providerEventId, payoutId: payout.id, event }
            });
            return { duplicate: false, conflict: true };
          }
          if (previous.processing_status === "processed") return { duplicate: true, conflict: false };
          eventRowId = previous.id;
        }

        const withdrawal = await client.query<{
          id: string; user_id: string; amount_paise: string; status: string; payout_reference: string;
          provider_payout_id: string | null; provider_payout_status: string | null;
          settlement_ledger_tx_id: string | null; fund_account_id: string | null; utr_number: string | null;
        }>(
          `SELECT w.id, w.user_id, w.amount_paise::text, w.status, w.payout_reference,
                  w.provider_payout_id, w.provider_payout_status, w.settlement_ledger_tx_id, w.utr_number,
                  COALESCE(ba.provider_fund_account_id, ua.provider_fund_account_id) AS fund_account_id
             FROM withdrawal_requests w
             LEFT JOIN user_bank_accounts ba ON ba.id = w.bank_account_id AND ba.user_id = w.user_id
             LEFT JOIN user_upi_accounts ua ON ua.id = w.upi_account_id AND ua.user_id = w.user_id
            WHERE w.provider_payout_id = $1
            FOR UPDATE OF w`,
          [payout.id]
        );
        const w = withdrawal.rows[0];
        if (!w || w.user_id !== ownerId || Number(w.amount_paise) !== payout.amount ||
            (payout.reference_id && payout.reference_id !== w.payout_reference) ||
            (payout.fund_account_id && payout.fund_account_id !== w.fund_account_id)) {
          await recordFraudAlert(client, {
            userId: ownerId, severity: "critical", alertType: "razorpayx_webhook_payout_mismatch",
            referenceType: "withdrawal_request", referenceId: w?.id ?? null,
            summary: "RazorpayX payout webhook did not match the stored withdrawal amount, reference or beneficiary.",
            details: { payoutId: payout.id, amount: payout.amount, referenceId: payout.reference_id ?? null, fundAccountId: payout.fund_account_id ?? null }
          });
          await client.query(
            "UPDATE financial_provider_webhook_events SET processing_status = 'rejected', processed_at = now() WHERE id = $1",
            [eventRowId]
          );
          return { duplicate: false, conflict: true };
        }

        const staleOrConflictingTransition =
          (["failed", "cancelled"].includes(w.status) && !["failed", "rejected", "cancelled", "reversed"].includes(mappedStatus)) ||
          (w.status === "succeeded" && ["queued", "pending", "processing", "rejected", "cancelled"].includes(mappedStatus)) ||
          (w.utr_number && payout.utr && w.utr_number !== payout.utr && mappedStatus === "processed");
        if (staleOrConflictingTransition) {
          await recordFraudAlert(client, {
            userId: ownerId, severity: "critical", alertType: "razorpayx_payout_state_conflict",
            referenceType: "withdrawal_request", referenceId: w.id,
            summary: "A RazorpayX payout webhook attempted a stale or conflicting state transition.",
            details: { existingStatus: w.status, incomingStatus: mappedStatus, existingUtr: w.utr_number, incomingUtr: payout.utr ?? null }
          });
          await client.query(
            "UPDATE financial_provider_webhook_events SET processing_status = 'rejected', processed_at = now() WHERE id = $1",
            [eventRowId]
          );
          return { duplicate: false, conflict: true };
        }
        await client.query(
          "UPDATE withdrawal_requests SET provider_payout_status = $2, provider_payout_updated_at = now(), utr_number = coalesce($3, utr_number), failure_reason = $4 WHERE id = $1",
          [w.id, mappedStatus, payout.utr ?? null, payout.failure_reason ?? payout.status_details?.description ?? null]
        );
        if (mappedStatus === "processed" && payout.utr && w.status !== "succeeded") {
          const sysAccounts = await getSystemAccounts(client);
          const settlementTxId = await postDoubleEntryTransaction(client, {
            txType: "withdrawal_settled", referenceType: "withdrawal_request", referenceId: w.id,
            idempotencyKey: `withdrawal_settle:${w.id}`,
            description: `Provider-confirmed payout ${w.payout_reference} (UTR ${payout.utr})`,
            createdByUserId: null,
            metadata: { provider: "razorpayx", providerPayoutId: payout.id, utr: payout.utr, source: "signed_webhook" },
            legs: [
              { accountId: sysAccounts.SYS_WITHDRAWAL_CLEARING, userId: null, entrySide: "debit", amountPaise: payout.amount },
              { accountId: sysAccounts.SYS_GATEWAY_CLEARING, userId: null, entrySide: "credit", amountPaise: payout.amount }
            ]
          });
          await client.query(
            "UPDATE withdrawal_requests SET status = 'succeeded', settlement_ledger_tx_id = $2, processed_at = coalesce(processed_at, now()), settled_at = now() WHERE id = $1",
            [w.id, settlementTxId]
          );
        } else if (["failed", "rejected", "cancelled", "reversed"].includes(mappedStatus) && w.status !== "failed") {
          const sysAccounts = await getSystemAccounts(client);
          const walletIds = await ensureUserWalletIds(client, w.user_id);
          const wasSettled = w.status === "succeeded";
          const reversalTxId = await postDoubleEntryTransaction(client, {
            txType: wasSettled ? "withdrawal_provider_reversal" : "withdrawal_failed_reversal",
            referenceType: "withdrawal_request", referenceId: w.id,
            idempotencyKey: `withdrawal_provider_reversal:${w.id}`,
            description: `Provider-confirmed payout reversal for ${w.payout_reference}`,
            createdByUserId: null,
            metadata: { provider: "razorpayx", providerPayoutId: payout.id, providerStatus: mappedStatus, source: "signed_webhook" },
            legs: [
              { accountId: wasSettled ? sysAccounts.SYS_GATEWAY_CLEARING : sysAccounts.SYS_WITHDRAWAL_CLEARING, userId: null, entrySide: "debit", amountPaise: payout.amount },
              { accountId: walletIds.availableId, userId: w.user_id, entrySide: "credit", amountPaise: payout.amount }
            ]
          });
          await client.query(
            "UPDATE withdrawal_requests SET status = 'failed', failure_reason = $2, settlement_ledger_tx_id = $3, failed_at = now() WHERE id = $1",
            [w.id, payout.failure_reason || payout.status_details?.description || `RazorpayX payout ${mappedStatus}`, reversalTxId]
          );
        } else if (["queued", "pending", "processing"].includes(mappedStatus) && w.status !== "succeeded") {
          await client.query(
            "UPDATE withdrawal_requests SET status = 'processing', processed_at = coalesce(processed_at, now()) WHERE id = $1",
            [w.id]
          );
        }
        await client.query(
          "UPDATE financial_provider_webhook_events SET processing_status = 'processed', processed_at = now() WHERE id = $1",
          [eventRowId]
        );
        await client.query(
          `INSERT INTO audit_events (actor_user_id, action, target_type, target_id, outcome, metadata)
           VALUES ($1, 'finance.withdrawal.razorpayx_webhook', 'withdrawal_request', $2, 'success', $3::jsonb)`,
          [ownerId, w.id, JSON.stringify({ payoutId: payout.id, status: mappedStatus, utr: payout.utr ?? null })]
        );
        return { duplicate: false, conflict: false };
      });
      if (outcome.conflict) return reply.code(409).send({ error: "RazorpayX payout webhook conflicts with stored withdrawal data; flagged for review." });
      if (outcome.duplicate) return reply.send({ accepted: true, duplicate: true });
      return reply.send({ accepted: true, duplicate: false, providerStatus: mappedStatus });
    }
  );
}
