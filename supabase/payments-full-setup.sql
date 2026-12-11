-- =============================================================================
-- PAYMENTS FULL SETUP (one file)
-- Run once in Supabase → SQL Editor
-- Safe to re-run (IF NOT EXISTS / ADD COLUMN IF NOT EXISTS)
--
-- Covers:
--   1) customer_orders payment + GST columns
--   2) products.tax_percent
--   3) payment_requests  (customer claims + PayU audit)
--   4) payment_attempts  (every PayU try: started → success/failed)
--   5) customer_notifications (optional Pay success message)
--   6) helpful indexes
-- =============================================================================

-- ── 1) customer_orders: invoice / payment fields ─────────────────────────────
ALTER TABLE customer_orders
  ADD COLUMN IF NOT EXISTS invoice_total numeric,
  ADD COLUMN IF NOT EXISTS balance_due numeric,
  ADD COLUMN IF NOT EXISTS payment_status text DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS paid_amount numeric,
  ADD COLUMN IF NOT EXISTS payment_mode text,
  ADD COLUMN IF NOT EXISTS payment_ref text,
  ADD COLUMN IF NOT EXISTS payment_txn_id text,
  ADD COLUMN IF NOT EXISTS paid_at timestamptz,
  ADD COLUMN IF NOT EXISTS paid_by text,
  ADD COLUMN IF NOT EXISTS customer_claimed_paid boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS customer_claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS customer_claim_note text,
  ADD COLUMN IF NOT EXISTS zoho_payment_id text,
  ADD COLUMN IF NOT EXISTS payment_reminder_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS zoho_invoice_status text,
  ADD COLUMN IF NOT EXISTS payment_proof_url text,
  ADD COLUMN IF NOT EXISTS payment_proof_file_id text,
  ADD COLUMN IF NOT EXISTS zoho_invoice_id text,
  ADD COLUMN IF NOT EXISTS zoho_invoice_number text,
  ADD COLUMN IF NOT EXISTS zoho_doc_type text;

-- GST / totals on order
ALTER TABLE customer_orders
  ADD COLUMN IF NOT EXISTS invoice_subtotal numeric,
  ADD COLUMN IF NOT EXISTS tax_amount numeric,
  ADD COLUMN IF NOT EXISTS tax_cgst numeric,
  ADD COLUMN IF NOT EXISTS tax_sgst numeric,
  ADD COLUMN IF NOT EXISTS tax_igst numeric,
  ADD COLUMN IF NOT EXISTS shipping_amount numeric;

COMMENT ON COLUMN customer_orders.payment_status IS 'unpaid | partial | paid | stale | void';
COMMENT ON COLUMN customer_orders.zoho_invoice_status IS 'Zoho: draft | sent | overdue | paid | void | partially_paid | viewed | …';
COMMENT ON COLUMN customer_orders.balance_due IS 'Remaining amount; 0 when paid';
COMMENT ON COLUMN customer_orders.customer_claimed_paid IS 'Shop tapped I have paid; admin must still verify';
COMMENT ON COLUMN customer_orders.invoice_subtotal IS 'Sum of line amounts before tax';
COMMENT ON COLUMN customer_orders.tax_amount IS 'Total GST (cgst+sgst+igst)';

-- ── 2) products: tax rate for preview ────────────────────────────────────────
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS tax_percent numeric DEFAULT NULL;

COMMENT ON COLUMN products.tax_percent IS 'GST rate % e.g. 5, 12, 18 — used for app preview and customer total';

-- ── 3) payment_requests (claims + approved PayU log) ─────────────────────────
CREATE TABLE IF NOT EXISTS payment_requests (
  id bigserial PRIMARY KEY,
  shop_id text,
  shop_name text,
  order_ids bigint[] DEFAULT '{}',
  amount numeric,
  invoice_numbers text,
  status text NOT NULL DEFAULT 'pending',  -- pending | approved | rejected
  customer_note text,
  payment_ref text,
  payment_txn_id text,
  payment_proof_file_id text,
  payment_proof_url text,
  requested_at timestamptz DEFAULT now(),
  requested_by text,
  resolved_at timestamptz,
  resolved_by text,
  action text,              -- approve | reject
  action_at timestamptz,
  action_by text,
  action_note text,
  updated_at timestamptz DEFAULT now(),
  created_at timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_payment_requests_status_requested
  ON payment_requests (status, requested_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_requests_shop
  ON payment_requests (shop_id, requested_at DESC);

COMMENT ON TABLE payment_requests IS 'Customer pay claims + PayU approved audit rows';

-- ── 4) payment_attempts (every gateway try) ──────────────────────────────────
CREATE TABLE IF NOT EXISTS payment_attempts (
  id bigserial PRIMARY KEY,
  txnid text NOT NULL,
  gateway text NOT NULL DEFAULT 'payu',
  status text NOT NULL DEFAULT 'started',  -- started | success | failed | abandoned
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

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_attempts_txnid
  ON payment_attempts (txnid);

CREATE INDEX IF NOT EXISTS idx_payment_attempts_shop_started
  ON payment_attempts (shop_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_attempts_status_started
  ON payment_attempts (status, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_attempts_login_started
  ON payment_attempts (login_username, started_at DESC);

COMMENT ON TABLE payment_attempts IS 'Every payment try (PayU etc). Count tries; mark success/failed from webhook.';
COMMENT ON COLUMN payment_attempts.status IS 'started | success | failed | abandoned';
COMMENT ON COLUMN payment_attempts.txnid IS 'Gateway transaction id (PayU txnid)';
COMMENT ON COLUMN payment_attempts.mihpayid IS 'PayU mihpayid when paid';

-- ── 5) customer_notifications (optional; PayU success message) ───────────────
CREATE TABLE IF NOT EXISTS customer_notifications (
  id bigserial PRIMARY KEY,
  shop_id text,
  shop_name text,
  message text,
  is_read boolean DEFAULT false,
  created_at timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_customer_notifications_shop
  ON customer_notifications (shop_id, created_at DESC);

-- ── 6) Extra indexes used by payments / admin polls ──────────────────────────
CREATE INDEX IF NOT EXISTS idx_customer_orders_status_created
  ON customer_orders (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_customer_orders_claimed_payment
  ON customer_orders (customer_claimed_paid, payment_status)
  WHERE customer_claimed_paid IS TRUE;

CREATE INDEX IF NOT EXISTS idx_customer_orders_shop_delivery
  ON customer_orders (shop_id, delivery_date);

CREATE INDEX IF NOT EXISTS idx_customer_orders_delivery_date
  ON customer_orders (delivery_date);

CREATE INDEX IF NOT EXISTS idx_customer_orders_payment_status
  ON customer_orders (payment_status, delivery_date DESC);

-- ── 7) Quick verify ──────────────────────────────────────────────────────────
-- SELECT table_name FROM information_schema.tables
-- WHERE table_schema = 'public'
--   AND table_name IN ('payment_requests','payment_attempts','customer_notifications')
-- ORDER BY 1;
--
-- SELECT column_name FROM information_schema.columns
-- WHERE table_schema = 'public' AND table_name = 'payment_attempts'
-- ORDER BY ordinal_position;

-- Optional: abandon stale started attempts (manual / cron)
-- UPDATE payment_attempts
-- SET status = 'abandoned', updated_at = now(), completed_at = coalesce(completed_at, now())
-- WHERE status = 'started' AND started_at < now() - interval '2 hours';
