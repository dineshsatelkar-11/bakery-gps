-- Zoho send queue — run once in Supabase SQL editor.
-- Failed "Send to Zoho" after admin approve (Access Denied etc.) are saved here and retried one-by-one.

CREATE TABLE IF NOT EXISTS zoho_send_jobs (
  id           bigserial PRIMARY KEY,
  order_id     bigint,
  shop_name    text,
  action       text NOT NULL DEFAULT 'create',
  status       text NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'processing', 'done', 'failed', 'dead')),
  attempts     int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 6,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz
);

CREATE INDEX IF NOT EXISTS zoho_send_jobs_status
  ON zoho_send_jobs (status, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS zoho_send_jobs_open_order
  ON zoho_send_jobs (order_id)
  WHERE status IN ('pending', 'failed', 'processing');

COMMENT ON TABLE zoho_send_jobs IS
  'Outbound Zoho invoice/challan sends that failed. Retry from Admin → Orders.';
