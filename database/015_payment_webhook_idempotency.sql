-- Idempotent provider webhook inbox. Only verified webhook metadata is retained; raw payment payloads are not stored.
CREATE TABLE IF NOT EXISTS payment_webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  provider text NOT NULL CHECK (provider IN ('razorpay')),
  provider_event_id text NOT NULL CHECK (length(provider_event_id) BETWEEN 8 AND 255),
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
  provider_order_id text NOT NULL CHECK (length(provider_order_id) BETWEEN 6 AND 120),
  event_type text NOT NULL CHECK (event_type IN ('payment.captured', 'payment.failed')),
  processing_status text NOT NULL DEFAULT 'received'
    CHECK (processing_status IN ('received', 'processed', 'rejected')),
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  CONSTRAINT uq_payment_webhook_provider_event UNIQUE (provider, provider_event_id),
  CONSTRAINT uq_payment_webhook_provider_payload UNIQUE (provider, payload_sha256)
);

CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_user_received
  ON payment_webhook_events (user_id, received_at DESC);

ALTER TABLE payment_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_webhook_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS payment_webhook_events_user_isolation ON payment_webhook_events;
CREATE POLICY payment_webhook_events_user_isolation ON payment_webhook_events
  USING (user_id = public.current_app_user_id())
  WITH CHECK (user_id = public.current_app_user_id());

GRANT SELECT, INSERT ON payment_webhook_events TO futurechange_app;
GRANT UPDATE (processing_status, processed_at) ON payment_webhook_events TO futurechange_app;

INSERT INTO schema_migrations (version)
VALUES ('015_payment_webhook_idempotency')
ON CONFLICT (version) DO NOTHING;
