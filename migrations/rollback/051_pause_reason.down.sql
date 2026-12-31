-- Rollback of 051_pause_reason. Run after the 052 rollback: client_base_all
-- reads the column. Drops what each mapping's pause_reason said: save it first
-- (SELECT id, pause_reason FROM supermarket_products WHERE pause_reason IS NOT NULL).

DROP INDEX IF EXISTS idx_smp_product_chain_kept;

ALTER TABLE supermarket_products
  DROP CONSTRAINT IF EXISTS supermarket_products_pause_reason_check;

ALTER TABLE supermarket_products
  DROP COLUMN IF EXISTS pause_reason;
