-- Order placement queue — run once in Supabase SQL editor.
-- Failed customer place-order calls are saved here and retried from Admin → Orders.

CREATE TABLE IF NOT EXISTS order_jobs (
  id            bigserial PRIMARY KEY,
  shop_id       text,
  shop_name     text,
  delivery_date text,
  items         text,
  qty           text,
  item_ids      text,
  note          text,
  payload       jsonb,
  status        text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'processing', 'done', 'failed', 'dead')),
  attempts      int NOT NULL DEFAULT 0,
  max_attempts  int NOT NULL DEFAULT 5,
  last_error    text,
  order_id      bigint,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);

CREATE INDEX IF NOT EXISTS order_jobs_status_created
  ON order_jobs (status, created_at DESC);

CREATE INDEX IF NOT EXISTS order_jobs_shop
  ON order_jobs (shop_id, created_at DESC);

COMMENT ON TABLE order_jobs IS
  'Customer place-order retries. Inserted when the live place call fails.';
