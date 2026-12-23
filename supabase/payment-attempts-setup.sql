-- Payment attempts log (PayU and future gateways)
-- One row per try: started → success | failed | abandoned
-- Run once in Supabase SQL Editor.

CREATE TABLE IF NOT EXISTS payment_attempts (
  id bigserial PRIMARY KEY,
  txnid text NOT NULL,
  gateway text NOT NULL DEFAULT 'payu',
  status text NOT NULL DEFAULT 'started',
  -- started | success | failed | abandoned
  shop_id text,
  shop_name text,
  login_username text,
  amount numeric,
  order_ids bigint[] DEFAULT '{}',
  invoice_numbers text,
  mihpayid text,
  payu_status text,
  error_message text,
  payment_mode text,
  origin text,
  raw_response jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Unique per gateway txn so create/webhook can upsert safely
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_attempts_txnid
  ON payment_attempts (txnid);

CREATE INDEX IF NOT EXISTS idx_payment_attempts_shop_started
  ON payment_attempts (shop_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_attempts_status_started
  ON payment_attempts (status, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_attempts_login_started
  ON payment_attempts (login_username, started_at DESC);

COMMENT ON TABLE payment_attempts IS 'Every payment try (PayU etc). Count tries per shop/user; mark success/failed from webhook.';
COMMENT ON COLUMN payment_attempts.status IS 'started | success | failed | abandoned';
COMMENT ON COLUMN payment_attempts.txnid IS 'Gateway transaction id (PayU txnid)';
COMMENT ON COLUMN payment_attempts.mihpayid IS 'PayU mihpayid when paid';

-- Optional: mark old "started" rows abandoned after 2 hours (run manually or cron)
-- UPDATE payment_attempts
-- SET status = 'abandoned', updated_at = now(), completed_at = coalesce(completed_at, now())
-- WHERE status = 'started' AND started_at < now() - interval '2 hours';
--
-- Preferred: edge function payu-reconcile-pending calls PayU verify_payment,
-- marks success (and invoices paid) or failed/abandoned. Admin Transactions
-- tab has "Check pending with PayU". Optional cron every 15–20 min:
--   POST /functions/v1/payu-reconcile-pending  body: { "min_age_minutes": 15 }
