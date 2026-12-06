-- Provider-side refund tracking. A ledger reversal is permitted only after the provider
-- confirms the refund as processed; pending refunds remain explicitly pending.
ALTER TABLE payment_orders
  ADD COLUMN IF NOT EXISTS provider_refund_id text,
  ADD COLUMN IF NOT EXISTS provider_refund_status text
    CHECK (provider_refund_status IS NULL OR provider_refund_status IN ('pending', 'processed', 'failed')),
  ADD COLUMN IF NOT EXISTS provider_refund_idempotency_key text,
  ADD COLUMN IF NOT EXISTS provider_refund_attempt integer NOT NULL DEFAULT 0 CHECK (provider_refund_attempt >= 0),
  ADD COLUMN IF NOT EXISTS provider_refund_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS provider_refund_updated_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_orders_provider_refund_id
  ON payment_orders (provider_refund_id)
  WHERE provider_refund_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_orders_provider_refund_idempotency
  ON payment_orders (provider_refund_idempotency_key)
  WHERE provider_refund_idempotency_key IS NOT NULL;

INSERT INTO schema_migrations (version)
VALUES ('016_financial_provider_refunds')
ON CONFLICT (version) DO NOTHING;
