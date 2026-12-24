-- Zoho tracking / audit log
-- Direction + purpose for every Zoho-related call (inbound webhook + outbound API)
-- Run once in Supabase SQL Editor.

CREATE TABLE IF NOT EXISTS zoho_tracking (
  id                bigserial PRIMARY KEY,

  -- Who called whom
  direction         text NOT NULL
                    CHECK (direction IN ('inbound', 'outbound')),
  -- inbound  = Zoho → Our API (webhook)
  -- outbound = Our API → Zoho

  -- What happened
  category          text NOT NULL,
  -- Examples:
  --   invoice_create
  --   invoice_update
  --   quantity_update
  --   payment_create
  --   payment_update
  --   challan_create
  --   challan_update
  --   contact_sync
  --   status_sync
  --   other

  status            text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'success', 'failed', 'skipped')),

  -- Links
  order_id          bigint,
  shop_id           text,
  shop_name         text,
  zoho_doc_id       text,
  zoho_doc_number   text,
  zoho_payment_id   text,
  zoho_contact_id   text,
  reference_number  text,
  amount            numeric(12,2),

  -- Detail
  source            text,
  message           text,
  request_summary   jsonb,
  response_summary  jsonb,
  error_message     text,

  -- Timing
  created_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz
);

CREATE INDEX IF NOT EXISTS zoho_tracking_created_idx
  ON zoho_tracking (created_at DESC);

CREATE INDEX IF NOT EXISTS zoho_tracking_direction_cat_idx
  ON zoho_tracking (direction, category, created_at DESC);

CREATE INDEX IF NOT EXISTS zoho_tracking_status_idx
  ON zoho_tracking (status, created_at DESC);

CREATE INDEX IF NOT EXISTS zoho_tracking_order_idx
  ON zoho_tracking (order_id);

CREATE INDEX IF NOT EXISTS zoho_tracking_shop_idx
  ON zoho_tracking (shop_id);

CREATE INDEX IF NOT EXISTS zoho_tracking_doc_number_idx
  ON zoho_tracking (zoho_doc_number);

COMMENT ON TABLE zoho_tracking IS
  'Zoho audit: inbound (Zoho→Us) and outbound (Us→Zoho). category = invoice_create / payment_create / invoice_update / quantity_update / …';


-- Admin UI reads via anon key (api.js). Edge functions write with service role.
ALTER TABLE zoho_tracking ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS zoho_tracking_select_all ON zoho_tracking;
CREATE POLICY zoho_tracking_select_all
  ON zoho_tracking FOR SELECT
  TO anon, authenticated
  USING (true);

-- Allow admin UI to delete tracking rows (anon key). Run once if not already applied.
DROP POLICY IF EXISTS zoho_tracking_delete_all ON zoho_tracking;
CREATE POLICY zoho_tracking_delete_all
  ON zoho_tracking FOR DELETE
  TO anon, authenticated
  USING (true);
