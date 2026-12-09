-- ═══════════════════════════════════════════════════════════
-- BAKERY-GPS — Raw material inventory (stock) setup
-- Run in Supabase SQL editor once. Safe to re-run (IF NOT EXISTS).
-- ═══════════════════════════════════════════════════════════

-- 1) Extend ingredients with on-hand stock + reorder settings
ALTER TABLE ingredients
  ADD COLUMN IF NOT EXISTS current_stock  numeric NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reorder_level  numeric NULL,
  ADD COLUMN IF NOT EXISTS reorder_qty    numeric NULL,
  ADD COLUMN IF NOT EXISTS supplier_note  text NULL;

COMMENT ON COLUMN ingredients.current_stock IS 'On-hand qty in ingredient unit; update only via stock_movements';
COMMENT ON COLUMN ingredients.reorder_level IS 'Alert when current_stock <= this';
COMMENT ON COLUMN ingredients.reorder_qty   IS 'Suggested purchase qty when low';

-- 2) Stock movement ledger
CREATE TABLE IF NOT EXISTS stock_movements (
  id              bigserial PRIMARY KEY,
  ingredient_id   integer NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
  ingredient_name text,
  movement_type   text NOT NULL,
  qty             numeric NOT NULL,  -- signed: + in, - out
  unit            text,
  balance_after   numeric,           -- stock after this movement
  ref_type        text,              -- production_date | manual | purchase | ...
  ref_id          text,              -- e.g. 2026-10-23
  note            text,
  created_by      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_movements_type_chk CHECK (
    movement_type IN ('purchase','production_consume','adjustment','wastage','return')
  ),
  CONSTRAINT stock_movements_qty_nonzero CHECK (qty <> 0)
);

CREATE INDEX IF NOT EXISTS idx_stock_movements_ingredient
  ON stock_movements (ingredient_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_stock_movements_created
  ON stock_movements (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_stock_movements_ref
  ON stock_movements (ref_type, ref_id);

CREATE INDEX IF NOT EXISTS idx_stock_movements_type
  ON stock_movements (movement_type);

-- Optional: allow anon/authenticated role used by the app (adjust if you use RLS tightly)
-- ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
-- CREATE POLICY "stock_movements_all" ON stock_movements FOR ALL USING (true) WITH CHECK (true);

COMMENT ON TABLE stock_movements IS 'Raw material stock ledger; current_stock on ingredients is derived from these rows';
