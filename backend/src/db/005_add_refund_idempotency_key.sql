-- Run after 004
-- psql -U postgres -d payment_gateway -f src/db/005_add_refund_idempotency_key.sql

ALTER TABLE refunds
  ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(255) NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_refunds_merchant_idempotency
  ON refunds (merchant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
