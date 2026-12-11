-- payment_txn_id: gateway / merchant transaction id (PayU txnid)
-- payment_ref remains bank ref / UTR / mihpayid
-- Run once in Supabase SQL editor.

ALTER TABLE customer_orders
  ADD COLUMN IF NOT EXISTS payment_txn_id text;

COMMENT ON COLUMN customer_orders.payment_ref IS 'Bank ref / UTR / PayU mihpayid';
COMMENT ON COLUMN customer_orders.payment_txn_id IS 'Gateway transaction id (PayU txnid)';

ALTER TABLE payment_requests
  ADD COLUMN IF NOT EXISTS payment_txn_id text;

COMMENT ON COLUMN payment_requests.payment_txn_id IS 'Gateway transaction id when known (PayU txnid)';
