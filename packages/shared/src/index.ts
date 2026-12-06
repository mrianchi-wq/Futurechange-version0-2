export type WorkspaceType = "personal" | "agency" | "business" | "enterprise";
export type MembershipRole = "owner" | "admin" | "member" | "viewer";
export type MembershipStatus = "invited" | "active" | "suspended" | "revoked";
export type PrivateResourceType = "career_profile" | "resume" | "cover_letter" | "private_document";

export interface HealthResponse {
  status: "ok";
  service: string;
  version: string;
}

export interface SessionUser {
  id: string;
  email: string;
  displayName: string | null;
  role: string | null;
}

export interface WorkspaceSummary {
  id: string;
  workspace_type: WorkspaceType;
  name: string;
  organization_id: string | null;
  organization_name: string | null;
  membership_role: MembershipRole | null;
}

export interface PrivateResourceSummary {
  id: string;
  resource_type: PrivateResourceType;
  title: string;
  content_summary: string;
  created_at: string;
  updated_at?: string;
}

export interface DataAccessGrantSummary {
  id: string;
  organization_id: string;
  resource_type: PrivateResourceType;
  resource_id: string;
  purpose: string;
  granted_at: string;
  expires_at: string | null;
  revoked_at: string | null;
}

export interface ActivityEventSummary {
  id: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  outcome: "success" | "denied" | "failure";
  metadata: Record<string, unknown>;
  created_at: string;
}

export type PaymentOrderKind = "subscription" | "paid_service" | "wallet_deposit";
export type PaymentProvider =
  | "razorpay_sandbox"
  | "cashfree_sandbox"
  | "upi_collect_sandbox"
  | "indian_bank_neft_imps";
export type IndianPaymentMethod =
  | "upi_intent"
  | "upi_id"
  | "netbanking"
  | "imps_neft_rtgs"
  | "card_domestic"
  | "gateway_checkout";
export type PaymentOrderStatus =
  | "created"
  | "pending_verification"
  | "verified"
  | "failed"
  | "refund_pending"
  | "refunded"
  | "reversed";
export type WithdrawalStatus = "pending" | "processing" | "succeeded" | "failed" | "cancelled";
export type BankVerificationStatus = "pending" | "penny_drop_initiated" | "verified" | "failed" | "rejected";
export type UpiVerificationStatus = "pending" | "verified" | "failed" | "rejected";
export type FraudAlertSeverity = "low" | "medium" | "high" | "critical";
export type FraudAlertStatus = "open" | "investigating" | "resolved" | "confirmed_fraud";

export interface SubscriptionPlanSummary {
  code: string;
  item_kind: "subscription" | "service";
  name: string;
  description: string;
  duration_days: number;
  duration_months: number | null;
  price_paise: number;
  referral_reward_paise: number;
  currency: "INR";
}

export interface UserSubscriptionSummary {
  id: string;
  plan_code: string;
  plan_name: string;
  duration_months: number | null;
  status: "active" | "expired" | "cancelled" | "refunded";
  started_at: string;
  expires_at: string;
}

export interface WalletBalanceSummary {
  available_paise: number;
  pending_paise: number;
  referral_earnings_paise: number;
  other_earnings_paise: number;
  total_withdrawn_paise: number;
  lifetime_earnings_paise: number;
  currency: "INR";
}

export interface LedgerTransactionRow {
  entry_id: string;
  transaction_id: string;
  tx_type: string;
  reference_type: string;
  reference_id: string;
  description: string;
  entry_side: "debit" | "credit";
  amount_paise: number;
  signed_delta_paise: number;
  opening_balance_paise: number;
  closing_balance_paise: number;
  account_sub_type: string;
  created_at: string;
}

export interface BankAccountSummary {
  id: string;
  account_holder_name: string;
  ifsc_code: string;
  bank_name: string;
  branch_name: string | null;
  masked_account_number: string;
  account_number_last4: string;
  verification_status: BankVerificationStatus;
  verification_mode: "sandbox" | "live";
  verification_ref: string | null;
  verified_holder_name: string | null;
  verified_at: string | null;
  is_primary: boolean;
  created_at: string;
}

export interface UpiAccountSummary {
  id: string;
  upi_id: string;
  account_holder_name: string;
  verification_status: UpiVerificationStatus;
  verification_mode: "sandbox" | "live";
  verification_ref: string | null;
  verified_at: string | null;
  is_primary: boolean;
  created_at: string;
}

export interface PaymentOrderSummary {
  id: string;
  order_kind: PaymentOrderKind;
  plan_code: string | null;
  provider: PaymentProvider;
  payment_method: IndianPaymentMethod;
  gateway_mode: "sandbox" | "live";
  amount_paise: number;
  currency: "INR";
  provider_order_id: string;
  provider_payment_id: string | null;
  utr_or_bank_ref: string | null;
  payer_upi_id: string | null;
  status: PaymentOrderStatus;
  referral_code_used: string | null;
  verification_signature_valid: boolean;
  verified_at: string | null;
  refunded_at: string | null;
  failure_reason: string | null;
  created_at: string;
}

export interface ReferralAttributionSummary {
  id: string;
  referred_email_masked?: string;
  referral_code: string;
  plan_code: string | null;
  reward_paise: number;
  status: string;
  credited_at: string | null;
  reversed_at: string | null;
  created_at: string;
}

export interface WithdrawalRequestSummary {
  id: string;
  payout_channel: "bank_transfer" | "upi";
  bank_account_id: string | null;
  upi_account_id: string | null;
  target_label: string;
  amount_paise: number;
  currency: "INR";
  status: WithdrawalStatus;
  payout_reference: string;
  receipt_number: string;
  utr_number: string | null;
  failure_reason: string | null;
  requested_at: string;
  processed_at: string | null;
  settled_at: string | null;
  failed_at: string | null;
}

export interface FinancialFraudAlertSummary {
  id: string;
  user_id: string | null;
  user_email?: string | null;
  severity: FraudAlertSeverity;
  alert_type: string;
  reference_type: string | null;
  reference_id: string | null;
  summary: string;
  details: Record<string, unknown>;
  status: FraudAlertStatus;
  created_at: string;
  resolved_at: string | null;
}

export interface OwnerFinanceOverview {
  gateway_mode: "sandbox" | "live";
  live_provider_configured: boolean;
  bank_verification_configured: boolean;
  payout_provider_configured: boolean;
  provider_readiness: {
    credentialsConfigured: boolean;
    sourceAccountConfigured: boolean;
    webhookSecretConfigured: boolean;
    payoutActivationEnabled: boolean;
    validationActivationEnabled: boolean;
  };
  metrics: {
    total_verified_payments_paise: number;
    total_verified_payments_count: number;
    subscription_revenue_paise: number;
    service_revenue_paise: number;
    user_available_liabilities_paise: number;
    user_pending_liabilities_paise: number;
    referral_rewards_credited_paise: number;
    referral_rewards_reversed_paise: number;
    total_withdrawals_succeeded_paise: number;
    total_withdrawals_pending_paise: number;
    total_refunds_paise: number;
    failed_transactions_count: number;
    pending_transactions_count: number;
    active_paid_subscribers_count: number;
    verified_subscription_payments_count: number;
    pending_subscription_payments_count: number;
    open_fraud_alerts_count: number;
    ledger_total_debits_paise: number;
    ledger_total_credits_paise: number;
    ledger_balanced: boolean;
  };
  recent_payments: Array<PaymentOrderSummary & { user_email: string }>;
  recent_withdrawals: Array<WithdrawalRequestSummary & { user_email: string }>;
  fraud_alerts: FinancialFraudAlertSummary[];
  recent_audit_events: ActivityEventSummary[];
}

export type AiGoalType = "general" | "resume_review" | "role_gap" | "interview_prep";
export type AiMessageRole = "user" | "assistant";
export type AiMessageStatus = "completed" | "failed";

export interface AiStatusResponse {
  configured: boolean;
  model: string;
  source: "environment" | "environment_mapped" | "unconfigured";
}

export interface AiConversationSummary {
  id: string;
  goal_type: AiGoalType;
  context_resource_id: string | null;
  context_resource_type: PrivateResourceType | null;
  context_resource_title?: string | null;
  title: string;
  model: string;
  last_message_at: string;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  message_count?: number;
}

export interface AiMessageSummary {
  id: string;
  conversation_id: string;
  sequence_num: number;
  role: AiMessageRole;
  content: string;
  model: string | null;
  status: AiMessageStatus;
  error_code: string | null;
  context_view: string | null;
  created_at: string;
}

export interface AiConversationDetailResponse {
  conversation: AiConversationSummary;
  messages: AiMessageSummary[];
}

export interface AiSendMessageResponse {
  conversation: AiConversationSummary;
  userMessage: AiMessageSummary;
  assistantMessage: AiMessageSummary;
}
