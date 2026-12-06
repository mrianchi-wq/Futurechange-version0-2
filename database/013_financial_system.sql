-- FutureChange Financial System (Double-entry ledger, payments/deposits, Indian bank/UPI accounts,
-- referral rewards, withdrawals/payouts, fraud alerts, and RLS enforcement).
-- Apply as the migration/owner role after 012_rls_policy_fixes.sql.

-- 1. Helper for strictly restricted Master Owner billing/financial platform oversight.
CREATE OR REPLACE FUNCTION public.is_platform_billing_operator()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.platform_roles pr
     WHERE pr.user_id = public.current_app_user_id()
       AND pr.role = 'master_owner'
       AND pr.revoked_at IS NULL
  );
$$;

GRANT EXECUTE ON FUNCTION public.is_platform_billing_operator() TO futurechange_app;

-- 2. Subscription plans and paid services catalog (monetary amounts in integer paise; 1 INR = 100 paise).
CREATE TABLE IF NOT EXISTS subscription_plans (
  code text PRIMARY KEY CHECK (length(code) BETWEEN 3 AND 40),
  item_kind text NOT NULL CHECK (item_kind IN ('subscription', 'service')),
  name text NOT NULL CHECK (length(name) BETWEEN 2 AND 120),
  description text NOT NULL DEFAULT '',
  duration_days integer NOT NULL CHECK (duration_days >= 0),
  duration_months integer CHECK (duration_months IS NULL OR duration_months IN (1, 3, 6, 12)),
  price_paise bigint NOT NULL CHECK (price_paise > 0),
  referral_reward_paise bigint NOT NULL DEFAULT 0 CHECK (referral_reward_paise >= 0),
  currency text NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO subscription_plans (
  code, item_kind, name, description, duration_days, duration_months, price_paise, referral_reward_paise
) VALUES
  ('sub_1m', 'subscription', '1-Month Career Pro', 'Monthly full access to AI Resume Builder, Job Agent, and priority matching.', 30, 1, 49900, 10000),
  ('sub_3m', 'subscription', '3-Month Career Plus', 'Quarterly Career Pro subscription with ₹200 direct referral eligibility.', 90, 3, 129900, 20000),
  ('sub_6m', 'subscription', '6-Month Executive', 'Semi-annual Career Pro subscription with ₹300 direct referral eligibility.', 180, 6, 229900, 30000),
  ('sub_1y', 'subscription', '1-Year Flagship', 'Annual Career Pro subscription with ₹500 direct referral eligibility.', 365, 12, 399900, 50000),
  ('svc_resume_audit', 'service', 'ATS & Executive CV Review', 'One-time deep resume structure & keyword optimization service.', 0, NULL, 29900, 0),
  ('svc_interview_prep', 'service', 'Role-Specific Interview Pack', 'One-time tailored technical & behavioral mock question pack.', 0, NULL, 79900, 0),
  ('svc_profile_boost', 'service', '30-Day Employer Spotlight', 'One-time verified candidate spotlight across reviewed job sources.', 30, NULL, 19900, 0)
ON CONFLICT (code) DO NOTHING;

-- 3. Financial chart of accounts (system accounts + per-user wallet/pending accounts).
CREATE TABLE IF NOT EXISTS financial_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_code text NOT NULL UNIQUE CHECK (length(account_code) BETWEEN 3 AND 120),
  owner_user_id uuid REFERENCES app_users(id) ON DELETE RESTRICT,
  account_category text NOT NULL CHECK (account_category IN ('asset', 'liability', 'revenue', 'expense', 'clearing')),
  sub_type text NOT NULL CHECK (sub_type IN (
    'gateway_clearing',
    'user_available_wallet',
    'user_pending_wallet',
    'platform_subscription_revenue',
    'platform_service_revenue',
    'referral_reward_expense',
    'earning_payout_expense',
    'withdrawal_clearing',
    'refund_contra_revenue',
    'platform_adjustment'
  )),
  currency text NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  current_balance_paise bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_financial_accounts_user_subtype
  ON financial_accounts (owner_user_id, sub_type)
  WHERE owner_user_id IS NOT NULL;

INSERT INTO financial_accounts (account_code, owner_user_id, account_category, sub_type) VALUES
  ('SYS_GATEWAY_CLEARING', NULL, 'asset', 'gateway_clearing'),
  ('SYS_SUBSCRIPTION_REVENUE', NULL, 'revenue', 'platform_subscription_revenue'),
  ('SYS_SERVICE_REVENUE', NULL, 'revenue', 'platform_service_revenue'),
  ('SYS_REFERRAL_EXPENSE', NULL, 'expense', 'referral_reward_expense'),
  ('SYS_EARNING_EXPENSE', NULL, 'expense', 'earning_payout_expense'),
  ('SYS_WITHDRAWAL_CLEARING', NULL, 'clearing', 'withdrawal_clearing'),
  ('SYS_REFUND_CONTRA', NULL, 'revenue', 'refund_contra_revenue'),
  ('SYS_PLATFORM_ADJUSTMENT', NULL, 'clearing', 'platform_adjustment')
ON CONFLICT (account_code) DO NOTHING;

-- 4. Append-only double-entry ledger transactions & entries.
CREATE TABLE IF NOT EXISTS financial_ledger_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tx_type text NOT NULL CHECK (tx_type IN (
    'subscription_payment',
    'service_payment',
    'wallet_deposit',
    'referral_reward_credit',
    'earning_credit',
    'pending_settlement',
    'withdrawal_hold',
    'withdrawal_settled',
    'withdrawal_failed_reversal',
    'refund',
    'payment_reversal',
    'manual_adjustment'
  )),
  reference_type text NOT NULL CHECK (length(reference_type) BETWEEN 1 AND 80),
  reference_id uuid NOT NULL,
  idempotency_key text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 180),
  description text NOT NULL CHECK (length(description) BETWEEN 1 AND 300),
  created_by_user_id uuid REFERENCES app_users(id) ON DELETE SET NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS financial_ledger_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id uuid NOT NULL REFERENCES financial_ledger_transactions(id) ON DELETE RESTRICT,
  account_id uuid NOT NULL REFERENCES financial_accounts(id) ON DELETE RESTRICT,
  user_id uuid REFERENCES app_users(id) ON DELETE RESTRICT,
  entry_side text NOT NULL CHECK (entry_side IN ('debit', 'credit')),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  signed_delta_paise bigint NOT NULL,
  opening_balance_paise bigint NOT NULL,
  closing_balance_paise bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (closing_balance_paise = opening_balance_paise + signed_delta_paise),
  CHECK (abs(signed_delta_paise) = amount_paise)
);

CREATE INDEX IF NOT EXISTS idx_ledger_entries_tx ON financial_ledger_entries (transaction_id);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_account_time ON financial_ledger_entries (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_user_time ON financial_ledger_entries (user_id, created_at DESC) WHERE user_id IS NOT NULL;

-- Ledger integrity triggers:
-- (a) Enforce exact sequential opening/closing balance per account and keep financial_accounts.current_balance_paise synced ONLY via ledger inserts.
-- (b) Enforce double-entry balance (SUM(debits) == SUM(credits)) per transaction_id on commit.
-- (c) Enforce strict append-only immutability on both ledger tables (including empty-table statement guards).
CREATE OR REPLACE FUNCTION public.apply_financial_ledger_entry()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_account public.financial_accounts%ROWTYPE;
BEGIN
  SELECT *
    INTO v_account
    FROM public.financial_accounts
   WHERE id = NEW.account_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Financial account % does not exist.', NEW.account_id;
  END IF;

  IF NEW.opening_balance_paise IS NULL THEN
    NEW.opening_balance_paise := v_account.current_balance_paise;
  ELSIF NEW.opening_balance_paise <> v_account.current_balance_paise THEN
    RAISE EXCEPTION 'Opening balance mismatch on account %: expected %, got %.',
      NEW.account_id, v_account.current_balance_paise, NEW.opening_balance_paise;
  END IF;

  IF NEW.closing_balance_paise IS NULL THEN
    NEW.closing_balance_paise := NEW.opening_balance_paise + NEW.signed_delta_paise;
  ELSIF NEW.closing_balance_paise <> NEW.opening_balance_paise + NEW.signed_delta_paise THEN
    RAISE EXCEPTION 'Closing balance mismatch on account %: expected %, got %.',
      NEW.account_id, NEW.opening_balance_paise + NEW.signed_delta_paise, NEW.closing_balance_paise;
  END IF;

  IF v_account.sub_type IN ('user_available_wallet', 'user_pending_wallet') AND NEW.closing_balance_paise < 0 THEN
    RAISE EXCEPTION 'Wallet account % cannot go negative (closing balance %).',
      NEW.account_id, NEW.closing_balance_paise;
  END IF;

  UPDATE public.financial_accounts
     SET current_balance_paise = NEW.closing_balance_paise
   WHERE id = NEW.account_id;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_financial_ledger_entry_balance ON financial_ledger_entries;
CREATE TRIGGER trg_financial_ledger_entry_balance
  BEFORE INSERT ON financial_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION public.apply_financial_ledger_entry();

CREATE OR REPLACE FUNCTION public.verify_double_entry_transaction_balance()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_debits bigint;
  v_credits bigint;
  v_count bigint;
BEGIN
  SELECT
    coalesce(sum(CASE WHEN entry_side = 'debit' THEN amount_paise ELSE 0 END), 0),
    coalesce(sum(CASE WHEN entry_side = 'credit' THEN amount_paise ELSE 0 END), 0),
    count(*)
    INTO v_debits, v_credits, v_count
    FROM public.financial_ledger_entries
   WHERE transaction_id = NEW.transaction_id;

  IF v_count < 2 THEN
    RAISE EXCEPTION 'Double-entry transaction % must have at least 2 entries.', NEW.transaction_id;
  END IF;

  IF v_debits <> v_credits THEN
    RAISE EXCEPTION 'Unbalanced double-entry transaction %: debits (%) <> credits (%).',
      NEW.transaction_id, v_debits, v_credits;
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_financial_ledger_tx_balanced ON financial_ledger_entries;
CREATE CONSTRAINT TRIGGER trg_financial_ledger_tx_balanced
  AFTER INSERT ON financial_ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.verify_double_entry_transaction_balance();

DROP TRIGGER IF EXISTS trg_financial_ledger_tx_append_only_row ON financial_ledger_transactions;
CREATE TRIGGER trg_financial_ledger_tx_append_only_row
  BEFORE UPDATE OR DELETE ON financial_ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION public.prevent_append_only_mutation();

DROP TRIGGER IF EXISTS trg_financial_ledger_tx_append_only_stmt ON financial_ledger_transactions;
CREATE TRIGGER trg_financial_ledger_tx_append_only_stmt
  BEFORE UPDATE OR DELETE ON financial_ledger_transactions
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_append_only_mutation();

DROP TRIGGER IF EXISTS trg_financial_ledger_entries_append_only_row ON financial_ledger_entries;
CREATE TRIGGER trg_financial_ledger_entries_append_only_row
  BEFORE UPDATE OR DELETE ON financial_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION public.prevent_append_only_mutation();

DROP TRIGGER IF EXISTS trg_financial_ledger_entries_append_only_stmt ON financial_ledger_entries;
CREATE TRIGGER trg_financial_ledger_entries_append_only_stmt
  BEFORE UPDATE OR DELETE ON financial_ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_append_only_mutation();

-- 5. Verified Indian Bank Accounts & UPI Accounts (encrypted account number, never plaintext).
CREATE TABLE IF NOT EXISTS user_bank_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  account_holder_name text NOT NULL CHECK (length(trim(account_holder_name)) BETWEEN 2 AND 120),
  ifsc_code text NOT NULL CHECK (ifsc_code ~ '^[A-Z]{4}0[A-Z0-9]{6}$'),
  bank_name text NOT NULL CHECK (length(trim(bank_name)) BETWEEN 2 AND 120),
  branch_name text,
  account_number_encrypted text NOT NULL CHECK (length(account_number_encrypted) >= 24),
  account_number_last4 text NOT NULL CHECK (account_number_last4 ~ '^\d{4}$'),
  account_number_hash text NOT NULL CHECK (account_number_hash ~ '^[a-f0-9]{64}$'),
  verification_status text NOT NULL DEFAULT 'pending' CHECK (
    verification_status IN ('pending', 'penny_drop_initiated', 'verified', 'failed', 'rejected')
  ),
  verification_mode text NOT NULL DEFAULT 'sandbox' CHECK (verification_mode IN ('sandbox', 'live')),
  verification_ref text,
  verified_holder_name text,
  penny_drop_amount_paise integer,
  verified_at timestamptz,
  is_primary boolean NOT NULL DEFAULT false,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_user_bank_accounts_unique_active
  ON user_bank_accounts (user_id, account_number_hash)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_user_bank_accounts_hash
  ON user_bank_accounts (account_number_hash)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS user_upi_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  upi_id text NOT NULL CHECK (upi_id ~ '^[a-z0-9._-]{2,64}@[a-z0-9.-]{2,64}$'),
  upi_hash text NOT NULL CHECK (upi_hash ~ '^[a-f0-9]{64}$'),
  account_holder_name text NOT NULL CHECK (length(trim(account_holder_name)) BETWEEN 2 AND 120),
  verification_status text NOT NULL DEFAULT 'pending' CHECK (
    verification_status IN ('pending', 'verified', 'failed', 'rejected')
  ),
  verification_mode text NOT NULL DEFAULT 'sandbox' CHECK (verification_mode IN ('sandbox', 'live')),
  verification_ref text,
  verified_at timestamptz,
  is_primary boolean NOT NULL DEFAULT false,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_user_upi_accounts_unique_active
  ON user_upi_accounts (user_id, upi_hash)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_user_upi_accounts_hash
  ON user_upi_accounts (upi_hash)
  WHERE revoked_at IS NULL;

-- 6. Payment orders & subscriptions.
CREATE TABLE IF NOT EXISTS payment_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  order_kind text NOT NULL CHECK (order_kind IN ('subscription', 'paid_service', 'wallet_deposit')),
  plan_code text REFERENCES subscription_plans(code),
  provider text NOT NULL CHECK (provider IN (
    'razorpay_sandbox',
    'cashfree_sandbox',
    'upi_collect_sandbox',
    'indian_bank_neft_imps'
  )),
  payment_method text NOT NULL CHECK (payment_method IN (
    'upi_intent',
    'upi_id',
    'netbanking',
    'imps_neft_rtgs',
    'card_domestic',
    'gateway_checkout'
  )),
  gateway_mode text NOT NULL DEFAULT 'sandbox' CHECK (gateway_mode IN ('sandbox', 'live')),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  currency text NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  provider_order_id text NOT NULL UNIQUE,
  provider_payment_id text UNIQUE,
  utr_or_bank_ref text,
  payer_upi_id text,
  status text NOT NULL DEFAULT 'created' CHECK (
    status IN ('created', 'pending_verification', 'verified', 'failed', 'refund_pending', 'refunded', 'reversed')
  ),
  idempotency_key text NOT NULL,
  referral_code_used text,
  verification_signature_valid boolean NOT NULL DEFAULT false,
  ledger_transaction_id uuid REFERENCES financial_ledger_transactions(id),
  refund_ledger_transaction_id uuid REFERENCES financial_ledger_transactions(id),
  verified_at timestamptz,
  refunded_at timestamptz,
  failure_reason text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_payment_orders_user_time ON payment_orders (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payment_orders_status ON payment_orders (status, created_at DESC);

CREATE TABLE IF NOT EXISTS user_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  plan_code text NOT NULL REFERENCES subscription_plans(code),
  payment_order_id uuid NOT NULL UNIQUE REFERENCES payment_orders(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'cancelled', 'refunded')),
  started_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > started_at)
);

CREATE INDEX IF NOT EXISTS idx_user_subscriptions_active
  ON user_subscriptions (user_id, expires_at DESC)
  WHERE status = 'active';

-- 7. Referral codes & verified single-hop direct attributions.
CREATE TABLE IF NOT EXISTS referral_codes (
  user_id uuid PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
  code text NOT NULL UNIQUE CHECK (code ~ '^FC[A-Z0-9]{6,12}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS referral_attributions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  referrer_user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  referred_user_id uuid NOT NULL UNIQUE REFERENCES app_users(id) ON DELETE RESTRICT,
  referral_code text NOT NULL REFERENCES referral_codes(code),
  source_payment_id uuid UNIQUE REFERENCES payment_orders(id) ON DELETE RESTRICT,
  plan_code text REFERENCES subscription_plans(code),
  reward_paise bigint NOT NULL DEFAULT 0 CHECK (reward_paise IN (0, 10000, 20000, 30000, 50000)),
  status text NOT NULL CHECK (status IN (
    'pending_payment',
    'credited',
    'ineligible_referrer_inactive',
    'blocked_fraud',
    'reversed_refund'
  )),
  ledger_transaction_id uuid REFERENCES financial_ledger_transactions(id),
  reversal_ledger_transaction_id uuid REFERENCES financial_ledger_transactions(id),
  credited_at timestamptz,
  reversed_at timestamptz,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (referrer_user_id <> referred_user_id)
);

CREATE INDEX IF NOT EXISTS idx_referral_attributions_referrer ON referral_attributions (referrer_user_id, created_at DESC);

-- 8. Withdrawals & payouts.
CREATE TABLE IF NOT EXISTS withdrawal_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  payout_channel text NOT NULL CHECK (payout_channel IN ('bank_transfer', 'upi')),
  bank_account_id uuid REFERENCES user_bank_accounts(id) ON DELETE RESTRICT,
  upi_account_id uuid REFERENCES user_upi_accounts(id) ON DELETE RESTRICT,
  amount_paise bigint NOT NULL CHECK (amount_paise >= 1000),
  currency text NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'succeeded', 'failed', 'cancelled')),
  idempotency_key text NOT NULL,
  payout_reference text NOT NULL UNIQUE,
  receipt_number text NOT NULL UNIQUE,
  utr_number text,
  hold_ledger_tx_id uuid NOT NULL REFERENCES financial_ledger_transactions(id) ON DELETE RESTRICT,
  settlement_ledger_tx_id uuid REFERENCES financial_ledger_transactions(id) ON DELETE RESTRICT,
  failure_reason text,
  requested_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  settled_at timestamptz,
  failed_at timestamptz,
  UNIQUE (user_id, idempotency_key),
  CHECK (
    (payout_channel = 'bank_transfer' AND bank_account_id IS NOT NULL AND upi_account_id IS NULL)
    OR
    (payout_channel = 'upi' AND upi_account_id IS NOT NULL AND bank_account_id IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_user_time ON withdrawal_requests (user_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_status ON withdrawal_requests (status, requested_at DESC);

-- 9. Financial fraud alerts & suspicious activity tracking.
CREATE TABLE IF NOT EXISTS financial_fraud_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES app_users(id) ON DELETE SET NULL,
  severity text NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  alert_type text NOT NULL CHECK (length(alert_type) BETWEEN 2 AND 80),
  reference_type text,
  reference_id uuid,
  summary text NOT NULL CHECK (length(summary) BETWEEN 2 AND 300),
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'investigating', 'resolved', 'confirmed_fraud')),
  resolved_by_user_id uuid REFERENCES app_users(id) ON DELETE SET NULL,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_fraud_alerts_status_time ON financial_fraud_alerts (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_fraud_alerts_user_time ON financial_fraud_alerts (user_id, created_at DESC) WHERE user_id IS NOT NULL;

-- 9b. Financial helper functions (created after referenced financial tables exist).
CREATE OR REPLACE FUNCTION public.ensure_user_wallet_account(
  target_user_id uuid,
  target_sub_type text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_account_id uuid;
  v_code text;
BEGIN
  IF target_sub_type NOT IN ('user_available_wallet', 'user_pending_wallet') THEN
    RAISE EXCEPTION 'Unsupported wallet sub_type: %', target_sub_type;
  END IF;

  IF NOT (
    target_user_id = public.current_app_user_id()
    OR public.is_platform_billing_operator()
    OR EXISTS (
      SELECT 1
        FROM public.referral_attributions ra
       WHERE ra.referrer_user_id = target_user_id
         AND ra.referred_user_id = public.current_app_user_id()
    )
  ) THEN
    RAISE EXCEPTION 'Unauthorized wallet provisioning for user %.', target_user_id;
  END IF;

  v_code := CASE
    WHEN target_sub_type = 'user_available_wallet' THEN 'USR_AVAIL_' || target_user_id::text
    ELSE 'USR_PEND_' || target_user_id::text
  END;

  INSERT INTO public.financial_accounts (account_code, owner_user_id, account_category, sub_type)
  VALUES (v_code, target_user_id, 'liability', target_sub_type)
  ON CONFLICT (account_code) DO NOTHING;

  SELECT id
    INTO v_account_id
    FROM public.financial_accounts
   WHERE owner_user_id = target_user_id
     AND sub_type = target_sub_type
   LIMIT 1;

  RETURN v_account_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.user_has_active_subscription(target_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.user_subscriptions s
     WHERE s.user_id = target_user_id
       AND s.status = 'active'
       AND s.expires_at > now()
  );
$$;

CREATE OR REPLACE FUNCTION public.detect_shared_financial_identity(
  target_user_id uuid,
  other_user_id uuid DEFAULT NULL,
  check_bank_hash text DEFAULT NULL,
  check_upi_hash text DEFAULT NULL
)
RETURNS TABLE (conflict_kind text, conflicting_user_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT 'shared_bank_account'::text AS conflict_kind, b2.user_id AS conflicting_user_id
    FROM public.user_bank_accounts b2
   WHERE b2.user_id <> target_user_id
     AND b2.revoked_at IS NULL
     AND (
       (check_bank_hash IS NOT NULL AND b2.account_number_hash = check_bank_hash)
       OR (
         other_user_id IS NOT NULL
         AND b2.user_id = other_user_id
         AND EXISTS (
           SELECT 1 FROM public.user_bank_accounts b1
            WHERE b1.user_id = target_user_id
              AND b1.revoked_at IS NULL
              AND b1.account_number_hash = b2.account_number_hash
         )
       )
     )
  UNION ALL
  SELECT 'shared_upi_handle'::text AS conflict_kind, u2.user_id AS conflicting_user_id
    FROM public.user_upi_accounts u2
   WHERE u2.user_id <> target_user_id
     AND u2.revoked_at IS NULL
     AND (
       (check_upi_hash IS NOT NULL AND u2.upi_hash = check_upi_hash)
       OR (
         other_user_id IS NOT NULL
         AND u2.user_id = other_user_id
         AND EXISTS (
           SELECT 1 FROM public.user_upi_accounts u1
            WHERE u1.user_id = target_user_id
              AND u1.revoked_at IS NULL
              AND u1.upi_hash = u2.upi_hash
         )
       )
     )
  UNION ALL
  SELECT 'shared_phone_number'::text AS conflict_kind, a2.id AS conflicting_user_id
    FROM public.app_users a1
    JOIN public.app_users a2 ON a2.id <> a1.id
   WHERE a1.id = target_user_id
     AND other_user_id IS NOT NULL
     AND a2.id = other_user_id
     AND a1.phone_number IS NOT NULL
     AND a2.phone_number IS NOT NULL
     AND a1.phone_number = a2.phone_number;
$$;

CREATE OR REPLACE FUNCTION public.lookup_payment_order_owner(target_provider_order_id text)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT user_id
    FROM public.payment_orders
   WHERE provider_order_id = target_provider_order_id
   LIMIT 1;
$$;

GRANT EXECUTE ON FUNCTION
  public.ensure_user_wallet_account(uuid, text),
  public.user_has_active_subscription(uuid),
  public.detect_shared_financial_identity(uuid, uuid, text, text),
  public.lookup_payment_order_owner(text)
TO futurechange_app;

-- 10. Enable & Force Row-Level Security on all financial user/admin tables.
ALTER TABLE financial_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_accounts FORCE ROW LEVEL SECURITY;

ALTER TABLE financial_ledger_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_ledger_transactions FORCE ROW LEVEL SECURITY;

ALTER TABLE financial_ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_ledger_entries FORCE ROW LEVEL SECURITY;

ALTER TABLE user_bank_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_bank_accounts FORCE ROW LEVEL SECURITY;

ALTER TABLE user_upi_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_upi_accounts FORCE ROW LEVEL SECURITY;

ALTER TABLE payment_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_orders FORCE ROW LEVEL SECURITY;

ALTER TABLE user_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_subscriptions FORCE ROW LEVEL SECURITY;

ALTER TABLE referral_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_codes FORCE ROW LEVEL SECURITY;

ALTER TABLE referral_attributions ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_attributions FORCE ROW LEVEL SECURITY;

ALTER TABLE withdrawal_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE withdrawal_requests FORCE ROW LEVEL SECURITY;

ALTER TABLE financial_fraud_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_fraud_alerts FORCE ROW LEVEL SECURITY;

-- financial_accounts: users can access only their own wallet accounts; billing operator or active ledger posting can manage system clearing accounts.
DROP POLICY IF EXISTS financial_accounts_select ON financial_accounts;
CREATE POLICY financial_accounts_select ON financial_accounts
  FOR SELECT
  USING (
    owner_user_id = public.current_app_user_id()
    OR (owner_user_id IS NULL AND public.current_app_user_id() IS NOT NULL)
    OR public.is_platform_billing_operator()
  );

DROP POLICY IF EXISTS financial_accounts_insert ON financial_accounts;
CREATE POLICY financial_accounts_insert ON financial_accounts
  FOR INSERT
  WITH CHECK (
    owner_user_id = public.current_app_user_id()
    OR public.is_platform_billing_operator()
  );

-- financial_ledger_transactions: users can view transactions touching their accounts or created by them; Master Owner can inspect all.
DROP POLICY IF EXISTS financial_ledger_tx_select ON financial_ledger_transactions;
CREATE POLICY financial_ledger_tx_select ON financial_ledger_transactions
  FOR SELECT
  USING (
    created_by_user_id = public.current_app_user_id()
    OR EXISTS (
      SELECT 1 FROM public.financial_ledger_entries e
       WHERE e.transaction_id = financial_ledger_transactions.id
         AND e.user_id = public.current_app_user_id()
    )
    OR public.is_platform_billing_operator()
  );

DROP POLICY IF EXISTS financial_ledger_tx_insert ON financial_ledger_transactions;
CREATE POLICY financial_ledger_tx_insert ON financial_ledger_transactions
  FOR INSERT
  WITH CHECK (public.current_app_user_id() IS NOT NULL);

-- financial_ledger_entries: users can view only entries where user_id = current_app_user_id(); Master Owner can view all.
DROP POLICY IF EXISTS financial_ledger_entries_select ON financial_ledger_entries;
CREATE POLICY financial_ledger_entries_select ON financial_ledger_entries
  FOR SELECT
  USING (
    user_id = public.current_app_user_id()
    OR public.is_platform_billing_operator()
  );

DROP POLICY IF EXISTS financial_ledger_entries_insert ON financial_ledger_entries;
CREATE POLICY financial_ledger_entries_insert ON financial_ledger_entries
  FOR INSERT
  WITH CHECK (
    public.current_app_user_id() IS NOT NULL
    AND (
      user_id IS NULL
      OR user_id = public.current_app_user_id()
      OR EXISTS (
        SELECT 1
          FROM public.referral_attributions ra
         WHERE ra.referrer_user_id = financial_ledger_entries.user_id
           AND ra.referred_user_id = public.current_app_user_id()
      )
      OR public.is_platform_billing_operator()
    )
  );

-- user_bank_accounts & user_upi_accounts: strictly owned by user_id; Master Owner can view metadata for oversight.
DROP POLICY IF EXISTS user_bank_accounts_owner ON user_bank_accounts;
CREATE POLICY user_bank_accounts_owner ON user_bank_accounts
  FOR ALL
  USING (user_id = public.current_app_user_id() OR public.is_platform_billing_operator())
  WITH CHECK (user_id = public.current_app_user_id());

DROP POLICY IF EXISTS user_upi_accounts_owner ON user_upi_accounts;
CREATE POLICY user_upi_accounts_owner ON user_upi_accounts
  FOR ALL
  USING (user_id = public.current_app_user_id() OR public.is_platform_billing_operator())
  WITH CHECK (user_id = public.current_app_user_id());

-- payment_orders: user manages own orders; Master Owner can read and update for refund/settlement.
DROP POLICY IF EXISTS payment_orders_select ON payment_orders;
CREATE POLICY payment_orders_select ON payment_orders
  FOR SELECT
  USING (user_id = public.current_app_user_id() OR public.is_platform_billing_operator());

DROP POLICY IF EXISTS payment_orders_insert ON payment_orders;
CREATE POLICY payment_orders_insert ON payment_orders
  FOR INSERT
  WITH CHECK (user_id = public.current_app_user_id());

DROP POLICY IF EXISTS payment_orders_update ON payment_orders;
CREATE POLICY payment_orders_update ON payment_orders
  FOR UPDATE
  USING (user_id = public.current_app_user_id() OR public.is_platform_billing_operator())
  WITH CHECK (user_id = public.current_app_user_id() OR public.is_platform_billing_operator());

-- user_subscriptions
DROP POLICY IF EXISTS user_subscriptions_select ON user_subscriptions;
CREATE POLICY user_subscriptions_select ON user_subscriptions
  FOR SELECT
  USING (user_id = public.current_app_user_id() OR public.is_platform_billing_operator());

DROP POLICY IF EXISTS user_subscriptions_insert ON user_subscriptions;
CREATE POLICY user_subscriptions_insert ON user_subscriptions
  FOR INSERT
  WITH CHECK (user_id = public.current_app_user_id());

DROP POLICY IF EXISTS user_subscriptions_update ON user_subscriptions;
CREATE POLICY user_subscriptions_update ON user_subscriptions
  FOR UPDATE
  USING (user_id = public.current_app_user_id() OR public.is_platform_billing_operator())
  WITH CHECK (user_id = public.current_app_user_id() OR public.is_platform_billing_operator());

-- referral_codes: users manage own code; any authenticated user can look up a referral code during checkout validation.
DROP POLICY IF EXISTS referral_codes_select ON referral_codes;
CREATE POLICY referral_codes_select ON referral_codes
  FOR SELECT
  USING (public.current_app_user_id() IS NOT NULL);

DROP POLICY IF EXISTS referral_codes_insert ON referral_codes;
CREATE POLICY referral_codes_insert ON referral_codes
  FOR INSERT
  WITH CHECK (user_id = public.current_app_user_id());

-- referral_attributions: referrer or referred user or Master Owner can read; referred user can insert/verify during checkout.
DROP POLICY IF EXISTS referral_attributions_select ON referral_attributions;
CREATE POLICY referral_attributions_select ON referral_attributions
  FOR SELECT
  USING (
    referrer_user_id = public.current_app_user_id()
    OR referred_user_id = public.current_app_user_id()
    OR public.is_platform_billing_operator()
  );

DROP POLICY IF EXISTS referral_attributions_insert ON referral_attributions;
CREATE POLICY referral_attributions_insert ON referral_attributions
  FOR INSERT
  WITH CHECK (referred_user_id = public.current_app_user_id());

DROP POLICY IF EXISTS referral_attributions_update ON referral_attributions;
CREATE POLICY referral_attributions_update ON referral_attributions
  FOR UPDATE
  USING (referred_user_id = public.current_app_user_id() OR public.is_platform_billing_operator())
  WITH CHECK (referred_user_id = public.current_app_user_id() OR public.is_platform_billing_operator());

-- withdrawal_requests: user reads/creates own withdrawals; Master Owner processes payouts.
DROP POLICY IF EXISTS withdrawal_requests_select ON withdrawal_requests;
CREATE POLICY withdrawal_requests_select ON withdrawal_requests
  FOR SELECT
  USING (user_id = public.current_app_user_id() OR public.is_platform_billing_operator());

DROP POLICY IF EXISTS withdrawal_requests_insert ON withdrawal_requests;
CREATE POLICY withdrawal_requests_insert ON withdrawal_requests
  FOR INSERT
  WITH CHECK (user_id = public.current_app_user_id());

DROP POLICY IF EXISTS withdrawal_requests_update ON withdrawal_requests;
CREATE POLICY withdrawal_requests_update ON withdrawal_requests
  FOR UPDATE
  USING (public.is_platform_billing_operator())
  WITH CHECK (public.is_platform_billing_operator());

-- financial_fraud_alerts: users cannot tamper with fraud alerts; Master Owner reads/updates; authenticated route flows can insert automated alerts for current user.
DROP POLICY IF EXISTS fraud_alerts_select ON financial_fraud_alerts;
CREATE POLICY fraud_alerts_select ON financial_fraud_alerts
  FOR SELECT
  USING (public.is_platform_billing_operator());

DROP POLICY IF EXISTS fraud_alerts_insert ON financial_fraud_alerts;
CREATE POLICY fraud_alerts_insert ON financial_fraud_alerts
  FOR INSERT
  WITH CHECK (public.current_app_user_id() IS NOT NULL);

DROP POLICY IF EXISTS fraud_alerts_update ON financial_fraud_alerts;
CREATE POLICY fraud_alerts_update ON financial_fraud_alerts
  FOR UPDATE
  USING (public.is_platform_billing_operator())
  WITH CHECK (public.is_platform_billing_operator());

-- 11. Least-privilege runtime grants to futurechange_app.
GRANT SELECT ON subscription_plans TO futurechange_app;
GRANT SELECT, INSERT ON financial_accounts, financial_ledger_transactions, financial_ledger_entries, referral_codes TO futurechange_app;
GRANT SELECT, INSERT, UPDATE ON
  user_bank_accounts,
  user_upi_accounts,
  payment_orders,
  user_subscriptions,
  referral_attributions,
  withdrawal_requests,
  financial_fraud_alerts
TO futurechange_app;

INSERT INTO schema_migrations (version)
VALUES ('013_financial_system')
ON CONFLICT (version) DO NOTHING;

COMMENT ON TABLE financial_ledger_entries IS
  'Strictly append-only, balanced double-entry financial ledger entries in integer paise (INR).';
