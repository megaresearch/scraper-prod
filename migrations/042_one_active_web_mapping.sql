-- =============================================================================
-- One active web mapping per product and chain (#3 of the December 2026 client
-- report).
--
-- Two active web mappings of the same product at one chain give the client two
-- rows for the same product, chain and day. Migration 041 already sends one;
-- this stops the second mapping at the source. In-store (external_id
-- 'instore-...') and flyer ('revista-...') mappings live beside the web one
-- (decision 4) and are not covered.
--
-- Apply AFTER the repeated mappings are cleaned up (paused or moved to their
-- EAN, the list decided with the team): with repeats left, the check below
-- stops with how many there are and creates nothing. The writers already warn
-- instead of creating a second mapping (src/ingest/webMapping.ts), and treat
-- this index's violation (23505) the same way; PATCH
-- /v1/supermarket-products/:id answers 409.
--
-- Rollback: migrations/rollback/042_one_active_web_mapping.down.sql.
-- Idempotent: safe to re-run.
-- =============================================================================

DO $$
DECLARE
  repeated integer;
BEGIN
  SELECT count(*) INTO repeated
  FROM (
    SELECT 1
    FROM supermarket_products
    WHERE is_active
      AND external_id NOT LIKE 'instore-%'
      AND external_id NOT LIKE 'revista-%'
    GROUP BY supermarket_id, product_id
    HAVING count(*) > 1
  ) r;
  IF repeated > 0 THEN
    RAISE EXCEPTION 'migration 042: % product(s) still have more than one active web mapping at a chain; clean them up first', repeated
      USING HINT = 'SELECT supermarket_id, product_id, array_agg(external_url) FROM supermarket_products WHERE is_active AND external_id NOT LIKE ''instore-%'' AND external_id NOT LIKE ''revista-%'' GROUP BY 1, 2 HAVING count(*) > 1;';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_supermarket_products_one_active_web
  ON supermarket_products (supermarket_id, product_id)
  WHERE is_active
    AND external_id NOT LIKE 'instore-%'
    AND external_id NOT LIKE 'revista-%';
