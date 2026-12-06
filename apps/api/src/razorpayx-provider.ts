import { createHmac, timingSafeEqual } from "node:crypto";

const API_BASE = "https://api.razorpay.com/v1";

export type RazorpayXAccountType = "bank_account" | "vpa";
export type RazorpayXPayoutMode = "UPI" | "IMPS" | "NEFT" | "RTGS";
export type RazorpayXPayoutStatus =
  | "queued" | "pending" | "rejected" | "processing" | "processed" | "cancelled" | "reversed" | "failed";

export interface RazorpayXConfig {
  keyId: string;
  keySecret: string;
  sourceAccountNumber: string;
  webhookSecret: string;
  payoutsEnabled: boolean;
  validationEnabled: boolean;
}

export interface RazorpayXContactInput {
  name: string;
  email?: string;
  phone?: string;
  referenceId: string;
}

export interface RazorpayXFundAccountInput {
  contactId: string;
  type: RazorpayXAccountType;
  name?: string;
  ifsc?: string;
  accountNumber?: string;
  vpa?: string;
}

export interface RazorpayXValidationResult {
  id: string;
  status: "created" | "completed" | "failed";
  fundAccountId?: string;
  contactId?: string;
  accountStatus?: "active" | "invalid" | null;
  registeredName?: string | null;
  nameMatchScore?: number | null;
  details?: string | null;
  utr?: string | null;
}

export interface RazorpayXPayoutResult {
  id: string;
  status: RazorpayXPayoutStatus;
  amountPaise: number;
  currency: "INR";
  utr: string | null;
  failureReason: string | null;
}

function readConfig(): RazorpayXConfig | null {
  const keyId = process.env.RAZORPAYX_KEY_ID?.trim();
  const keySecret = process.env.RAZORPAYX_KEY_SECRET?.trim();
  const sourceAccountNumber = process.env.RAZORPAYX_SOURCE_ACCOUNT_NUMBER?.trim();
  const webhookSecret = process.env.RAZORPAYX_WEBHOOK_SECRET?.trim();
  if (!keyId || !keySecret || !sourceAccountNumber || !webhookSecret) return null;
  return {
    keyId, keySecret, sourceAccountNumber, webhookSecret,
    payoutsEnabled: process.env.RAZORPAYX_LIVE_PAYOUTS_ENABLED?.trim() === "true",
    validationEnabled: process.env.RAZORPAYX_LIVE_VALIDATION_ENABLED?.trim() === "true" && process.env.RAZORPAYX_ACCOUNT_VALIDATION_PRODUCT?.trim() === "razorpayx_lite"
  };
}

function authorization(config: RazorpayXConfig): string {
  return `Basic ${Buffer.from(`${config.keyId}:${config.keySecret}`).toString("base64")}`;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const config = readConfig();
  if (!config) throw new Error("RazorpayX API is not configured. Required server secrets are missing.");
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: authorization(config),
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers
    },
    signal: AbortSignal.timeout(15_000)
  });
  const payload = await response.json().catch(() => null) as (T & { error?: { description?: string } }) | null;
  if (!response.ok || !payload) {
    const message = payload && "error" in payload ? payload.error?.description : undefined;
    throw new Error(message || `RazorpayX API request failed (HTTP ${response.status}).`);
  }
  return payload;
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_]+$/.test(value)) {
    throw new Error(`RazorpayX returned an invalid ${label}.`);
  }
  return value;
}

export function getRazorpayXReadiness(): {
  credentialsConfigured: boolean;
  sourceAccountConfigured: boolean;
  webhookSecretConfigured: boolean;
  payoutActivationEnabled: boolean;
  validationActivationEnabled: boolean;
} {
  const keyId = Boolean(process.env.RAZORPAYX_KEY_ID?.trim());
  const keySecret = Boolean(process.env.RAZORPAYX_KEY_SECRET?.trim());
  const sourceAccountConfigured = Boolean(process.env.RAZORPAYX_SOURCE_ACCOUNT_NUMBER?.trim());
  const webhookSecretConfigured = Boolean(process.env.RAZORPAYX_WEBHOOK_SECRET?.trim());
  return {
    credentialsConfigured: keyId && keySecret,
    sourceAccountConfigured,
    webhookSecretConfigured,
    payoutActivationEnabled: process.env.RAZORPAYX_LIVE_PAYOUTS_ENABLED?.trim() === "true",
    validationActivationEnabled:
      process.env.RAZORPAYX_LIVE_VALIDATION_ENABLED?.trim() === "true" &&
      process.env.RAZORPAYX_ACCOUNT_VALIDATION_PRODUCT?.trim() === "razorpayx_lite"
  };
}

export function isRazorpayXConfigured(): boolean {
  return readConfig() !== null;
}

export async function createRazorpayXContact(input: RazorpayXContactInput): Promise<string> {
  const name = input.name.trim();
  if (name.length < 3 || name.length > 50) throw new Error("RazorpayX contact name must be 3-50 characters.");
  const result = await request<{ id?: string }>("/contacts", {
    method: "POST",
    body: JSON.stringify({
      name,
      ...(input.email ? { email: input.email } : {}),
      ...(input.phone ? { contact: input.phone } : {}),
      type: "customer",
      reference_id: input.referenceId.slice(0, 40)
    })
  });
  return requireId(result.id, "contact ID");
}

export async function createRazorpayXFundAccount(input: RazorpayXFundAccountInput): Promise<string> {
  if (input.type === "bank_account" && (!input.name?.trim() || !input.ifsc?.trim() || !input.accountNumber)) throw new Error("Bank fund account requires holder name, IFSC and account number.");
  if (input.type === "vpa" && !input.vpa?.trim()) throw new Error("UPI fund account requires a VPA.");
  const body = input.type === "bank_account"
    ? {
        contact_id: input.contactId,
        account_type: "bank_account",
        bank_account: {
          name: input.name?.trim(),
          ifsc: input.ifsc?.trim().toUpperCase(),
          account_number: input.accountNumber
        }
      }
    : {
        contact_id: input.contactId,
        account_type: "vpa",
        vpa: { address: input.vpa?.trim().toLowerCase() }
      };
  const result = await request<{ id?: string }>("/fund_accounts", {
    method: "POST",
    body: JSON.stringify(body)
  });
  return requireId(result.id, "fund account ID");
}

export async function createRazorpayXBankValidation(fundAccountId: string, referenceId: string): Promise<RazorpayXValidationResult> {
  const config = readConfig();
  if (!config) throw new Error("RazorpayX API is not configured.");
  if (!config.validationEnabled) throw new Error("RazorpayX live account validation has not been explicitly enabled.");
  const result = await request<{
    id?: string;
    status?: string;
    fund_account?: { id?: string; contact_id?: string; contact?: { id?: string } };
    validation_results?: {
      account_status?: string | null;
      registered_name?: string | null;
      name_match_score?: number | string | null;
      details?: string | null;
    };
    utr?: string | null;
  }>("/fund_accounts/validations", {
    method: "POST",
    body: JSON.stringify({
      source_account_number: config.sourceAccountNumber,
      fund_account: { id: fundAccountId },
      amount: 100,
      currency: "INR",
      reference_id: referenceId.slice(0, 40)
    })
  });
  const status = result.status;
  if (status !== "created" && status !== "completed" && status !== "failed") {
    throw new Error("RazorpayX returned an unknown account-validation state.");
  }
  const score = result.validation_results?.name_match_score;
  const parsedScore = score === null || score === undefined ? null : Number(score);
  return {
    id: requireId(result.id, "validation ID"),
    status,
    fundAccountId: result.fund_account?.id,
    contactId: result.fund_account?.contact_id ?? result.fund_account?.contact?.id,
    accountStatus: result.validation_results?.account_status === "active"
      ? "active"
      : result.validation_results?.account_status === "invalid" ? "invalid" : null,
    registeredName: result.validation_results?.registered_name ?? null,
    nameMatchScore: parsedScore !== null && Number.isFinite(parsedScore) ? parsedScore : null,
    details: result.validation_results?.details ?? null,
    utr: result.utr ?? null
  };
}

export async function createRazorpayXUpiValidation(input: {
  vpa: string;
  name: string;
  email?: string;
  phone?: string;
  referenceId: string;
}): Promise<RazorpayXValidationResult> {
  const config = readConfig();
  if (!config) throw new Error("RazorpayX API is not configured.");
  if (!config.validationEnabled) throw new Error("RazorpayX live account validation has not been explicitly enabled.");
  if (!/^[a-z0-9._-]{2,64}@[a-z0-9.-]{2,64}$/i.test(input.vpa.trim())) {
    throw new Error("A valid UPI VPA is required for provider validation.");
  }
  const result = await request<{
    id?: string;
    status?: string;
    fund_account?: { id?: string; contact_id?: string; contact?: { id?: string } };
    validation_results?: {
      account_status?: string | null;
      registered_name?: string | null;
      name_match_score?: number | string | null;
      details?: string | null;
    };
    utr?: string | null;
  }>("/fund_accounts/validations", {
    method: "POST",
    body: JSON.stringify({
      source_account_number: config.sourceAccountNumber,
      validation_type: "pennydrop",
      reference_id: input.referenceId.slice(0, 40),
      fund_account: {
        account_type: "vpa",
        vpa: { address: input.vpa.trim().toLowerCase() },
        contact: {
          name: input.name.trim(),
          ...(input.email ? { email: input.email } : {}),
          ...(input.phone ? { contact: input.phone } : {}),
          type: "customer",
          reference_id: input.referenceId.slice(0, 40)
        }
      }
    })
  });
  const status = result.status;
  if (status !== "created" && status !== "completed" && status !== "failed") {
    throw new Error("RazorpayX returned an unknown UPI validation state.");
  }
  const score = result.validation_results?.name_match_score;
  const parsedScore = score === null || score === undefined ? null : Number(score);
  return {
    id: requireId(result.id, "validation ID"),
    status,
    fundAccountId: result.fund_account?.id,
    contactId: result.fund_account?.contact_id ?? result.fund_account?.contact?.id,
    accountStatus: result.validation_results?.account_status === "active"
      ? "active"
      : result.validation_results?.account_status === "invalid" ? "invalid" : null,
    registeredName: result.validation_results?.registered_name ?? null,
    nameMatchScore: parsedScore !== null && Number.isFinite(parsedScore) ? parsedScore : null,
    details: result.validation_results?.details ?? null,
    utr: result.utr ?? null
  };
}

export async function fetchRazorpayXValidation(validationId: string): Promise<RazorpayXValidationResult> {
  const result = await request<{
    id?: string;
    status?: string;
    fund_account?: { id?: string; contact_id?: string; contact?: { id?: string } };
    validation_results?: {
      account_status?: string | null;
      registered_name?: string | null;
      name_match_score?: number | string | null;
      details?: string | null;
    };
    utr?: string | null;
  }>(`/fund_accounts/validations/${encodeURIComponent(validationId)}`, { method: "GET" });
  const status = result.status;
  if (status !== "created" && status !== "completed" && status !== "failed") {
    throw new Error("RazorpayX returned an unknown account-validation state.");
  }
  const score = result.validation_results?.name_match_score;
  const parsedScore = score === null || score === undefined ? null : Number(score);
  return {
    id: requireId(result.id, "validation ID"),
    status,
    fundAccountId: result.fund_account?.id,
    contactId: result.fund_account?.contact_id ?? result.fund_account?.contact?.id,
    accountStatus: result.validation_results?.account_status === "active"
      ? "active"
      : result.validation_results?.account_status === "invalid" ? "invalid" : null,
    registeredName: result.validation_results?.registered_name ?? null,
    nameMatchScore: parsedScore !== null && Number.isFinite(parsedScore) ? parsedScore : null,
    details: result.validation_results?.details ?? null,
    utr: result.utr ?? null
  };
}

export async function createRazorpayXPayout(input: {
  fundAccountId: string;
  amountPaise: number;
  mode: RazorpayXPayoutMode;
  referenceId: string;
  idempotencyKey: string;
}): Promise<RazorpayXPayoutResult> {
  const config = readConfig();
  if (!config) throw new Error("RazorpayX API is not configured.");
  if (!config.payoutsEnabled) throw new Error("RazorpayX live payouts have not been explicitly enabled.");
  if (!Number.isSafeInteger(input.amountPaise) || input.amountPaise < 100) {
    throw new Error("Payout amount must be at least ₹1 in integer paise.");
  }
  if (!/^[A-Za-z0-9 _-]{4,36}$/.test(input.idempotencyKey)) {
    throw new Error("RazorpayX payout idempotency key must be 4-36 characters using letters, numbers, spaces, underscores or hyphens.");
  }
  const result = await request<{
    id?: string;
    status?: RazorpayXPayoutStatus;
    amount?: number;
    currency?: string;
    utr?: string | null;
    failure_reason?: string | null;
    status_details?: { description?: string | null } | null;
  }>("/payouts", {
    method: "POST",
    headers: { "X-Payout-Idempotency": input.idempotencyKey },
    body: JSON.stringify({
      account_number: config.sourceAccountNumber,
      fund_account_id: input.fundAccountId,
      amount: input.amountPaise,
      currency: "INR",
      mode: input.mode,
      purpose: "payout",
      queue_if_low_balance: true,
      reference_id: input.referenceId.slice(0, 40),
      narration: "FutureChange payout"
    })
  });
  const statuses: RazorpayXPayoutStatus[] = ["queued", "pending", "rejected", "processing", "processed", "cancelled", "reversed", "failed"];
  if (!result.id || !statuses.includes(result.status as RazorpayXPayoutStatus) ||
      result.amount !== input.amountPaise || result.currency !== "INR") {
    throw new Error("RazorpayX payout response did not match the requested amount, currency or state.");
  }
  return {
    id: requireId(result.id, "payout ID"),
    status: result.status as RazorpayXPayoutStatus,
    amountPaise: result.amount,
    currency: "INR",
    utr: result.utr ?? null,
    failureReason: result.failure_reason ?? result.status_details?.description ?? null
  };
}

export async function fetchRazorpayXPayout(payoutId: string): Promise<RazorpayXPayoutResult> {
  const result = await request<{
    id?: string;
    status?: RazorpayXPayoutStatus;
    amount?: number;
    currency?: string;
    utr?: string | null;
    failure_reason?: string | null;
    status_details?: { description?: string | null } | null;
  }>(`/payouts/${encodeURIComponent(payoutId)}`, { method: "GET" });
  const statuses: RazorpayXPayoutStatus[] = ["queued", "pending", "rejected", "processing", "processed", "cancelled", "reversed", "failed"];
  if (!result.id || !statuses.includes(result.status as RazorpayXPayoutStatus) ||
      !Number.isSafeInteger(result.amount) || (result.amount ?? 0) <= 0 || result.currency !== "INR") {
    throw new Error("RazorpayX returned an invalid payout record.");
  }
  return {
    id: requireId(result.id, "payout ID"),
    status: result.status as RazorpayXPayoutStatus,
    amountPaise: result.amount as number,
    currency: "INR",
    utr: result.utr ?? null,
    failureReason: result.failure_reason ?? result.status_details?.description ?? null
  };
}

export function verifyRazorpayXWebhookSignature(rawPayload: string, signature: string): boolean {
  const secret = process.env.RAZORPAYX_WEBHOOK_SECRET?.trim();
  if (!secret || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(rawPayload, "utf8").digest();
  const supplied = Buffer.from(signature, "hex");
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}
