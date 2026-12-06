-- RazorpayX provider identity, payout execution and reconciliation records.
-- No beneficiary is verified and no withdrawal is settled merely by creating these records.
ALTER TABLE user_bank_accounts
  ADD COLUMN IF NOT EXISTS provider_contact_id text,
  ADD COLUMN IF NOT EXISTS provider_fund_account_id text,
  ADD COLUMN IF NOT EXISTS provider_validation_id text,
  ADD COLUMN IF NOT EXISTS provider_validation_status text
    CHECK (provider_validation_status IS NULL OR provider_validation_status IN ('created','completed','failed'));

ALTER TABLE user_upi_accounts
  ADD COLUMN IF NOT EXISTS provider_contact_id text,
  ADD COLUMN IF NOT EXISTS provider_fund_account_id text,
  ADD COLUMN IF NOT EXISTS provider_validation_id text,
  ADD COLUMN IF NOT EXISTS provider_validation_status text
    CHECK (provider_validation_status IS NULL OR provider_validation_status IN ('created','completed','failed'));

ALTER TABLE withdrawal_requests
  ADD COLUMN IF NOT EXISTS provider_payout_id text,
  ADD COLUMN IF NOT EXISTS provider_payout_status text
    CHECK (provider_payout_status IS NULL OR provider_payout_status IN
      ('queued','pending','rejected','processing','processed','cancelled','reversed','failed')),
  ADD COLUMN IF NOT EXISTS provider_payout_idempotency_key text,
  ADD COLUMN IF NOT EXISTS provider_payout_attempt integer NOT NULL DEFAULT 0 CHECK (provider_payout_attempt >= 0),
  ADD COLUMN IF NOT EXISTS provider_payout_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS provider_payout_payload_hash text;

CREATE UNIQUE INDEX IF NOT EXISTS idx_bank_accounts_provider_fund_account
  ON user_bank_accounts(provider_fund_account_id) WHERE provider_fund_account_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_upi_accounts_provider_fund_account
  ON user_upi_accounts(provider_fund_account_id) WHERE provider_fund_account_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_withdrawals_provider_payout
  ON withdrawal_requests(provider_payout_id) WHERE provider_payout_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_withdrawals_provider_payout_key
  ON withdrawal_requests(provider_payout_idempotency_key) WHERE provider_payout_idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS financial_provider_webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  provider text NOT NULL CHECK (provider IN ('razorpay','razorpayx')),
  provider_event_id text NOT NULL,
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
  event_type text NOT NULL,
  processing_status text NOT NULL DEFAULT 'received'
    CHECK (processing_status IN ('received','processed','rejected','failed')),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE(provider, provider_event_id)
);

CREATE INDEX IF NOT EXISTS idx_financial_provider_webhook_events_user_received
  ON financial_provider_webhook_events(user_id, received_at DESC);

CREATE TABLE IF NOT EXISTS financial_reconciliation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL CHECK (provider IN ('razorpay','razorpayx')),
  run_type text NOT NULL CHECK (run_type IN ('payments','refunds','payouts','full')),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','completed','completed_with_differences','failed')),
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  records_checked integer NOT NULL DEFAULT 0 CHECK (records_checked >= 0),
  differences_found integer NOT NULL DEFAULT 0 CHECK (differences_found >= 0),
  summary jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(summary) = 'object')
);

CREATE TABLE IF NOT EXISTS financial_reconciliation_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES financial_reconciliation_runs(id) ON DELETE RESTRICT,
  reference_type text NOT NULL CHECK (reference_type IN ('payment_order','refund','withdrawal_request')),
  reference_id uuid NOT NULL,
  severity text NOT NULL CHECK (severity IN ('low','medium','high','critical')),
  discrepancy_code text NOT NULL,
  local_state jsonb NOT NULL DEFAULT '{}'::jsonb,
  provider_state jsonb NOT NULL DEFAULT '{}'::jsonb,
  resolution_status text NOT NULL DEFAULT 'open'
    CHECK (resolution_status IN ('open','investigating','resolved','ignored')),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  UNIQUE(run_id, reference_type, reference_id, discrepancy_code)
);

CREATE INDEX IF NOT EXISTS idx_financial_reconciliation_items_open
  ON financial_reconciliation_items(created_at DESC) WHERE resolution_status = 'open';

INSERT INTO schema_migrations(version)
VALUES ('017_razorpayx_payout_reconciliation')
ON CONFLICT (version) DO NOTHING;

-- Provider events and reconciliation records are platform-finance data.
ALTER TABLE financial_provider_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_provider_webhook_events FORCE ROW LEVEL SECURITY;
ALTER TABLE financial_reconciliation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_reconciliation_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE financial_reconciliation_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_reconciliation_items FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS financial_provider_webhook_events_owner_only ON financial_provider_webhook_events;
DROP POLICY IF EXISTS financial_provider_webhook_events_user_isolation ON financial_provider_webhook_events;
CREATE POLICY financial_provider_webhook_events_user_isolation
  ON financial_provider_webhook_events
  FOR ALL TO futurechange_app
  USING (user_id = public.current_app_user_id() OR public.is_platform_billing_operator())
  WITH CHECK (user_id = public.current_app_user_id() OR public.is_platform_billing_operator());

DROP POLICY IF EXISTS financial_reconciliation_runs_owner_only ON financial_reconciliation_runs;
CREATE POLICY financial_reconciliation_runs_owner_only
  ON financial_reconciliation_runs
  FOR ALL TO futurechange_app
  USING (public.is_platform_billing_operator())
  WITH CHECK (public.is_platform_billing_operator());

DROP POLICY IF EXISTS financial_reconciliation_items_owner_only ON financial_reconciliation_items;
CREATE POLICY financial_reconciliation_items_owner_only
  ON financial_reconciliation_items
  FOR ALL TO futurechange_app
  USING (public.is_platform_billing_operator())
  WITH CHECK (public.is_platform_billing_operator());

GRANT SELECT, INSERT, UPDATE ON financial_provider_webhook_events TO futurechange_app;
GRANT SELECT, INSERT, UPDATE ON financial_reconciliation_runs TO futurechange_app;
GRANT SELECT, INSERT, UPDATE ON financial_reconciliation_items TO futurechange_app;

CREATE OR REPLACE FUNCTION public.lookup_withdrawal_owner(target_provider_payout_id text)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT user_id
    FROM public.withdrawal_requests
   WHERE provider_payout_id = target_provider_payout_id
   LIMIT 1;
$$;

GRANT EXECUTE ON FUNCTION public.lookup_withdrawal_owner(text) TO futurechange_app;
