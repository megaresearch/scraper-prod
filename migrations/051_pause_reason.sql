-- =============================================================================
-- Why a mapping was paused, so a pause says what happens to its history.
--
-- Pausing a mapping (supermarket_products.is_active = false) stops scraping
-- it. Until now the client views also hid every row the mapping ever had,
-- unless keep_history (migration 050) said its flyer had ended. The client
-- asked that a pause never takes away what it already received without
-- saying so (mails of 29-30/12/2026). pause_reason tells the cases apart:
--
--   - operativa: stopped for operational reasons (the flyer ended, the chain
--     stopped carrying it, the client asked to stop). Its past rows stay.
--   - fuera_de_catalogo: the product is not in the client's listing. Its rows
--     go out with fl_borrado = 1.
--   - mapeo_incorrecto: the page was another product. Its rows go out with
--     fl_borrado = 1.
--
-- Only read while is_active = false; an active mapping ignores it. NULL on a
-- paused mapping means "not classified yet": the views keep it hidden, as
-- today, and keep_history = true still counts as operativa until it is
-- retired (plan 3, F7).
--
-- No CHECK ties it to is_active: the code that resumes a mapping today does
-- not clear it, and a constraint would make that code fail before the new
-- code is deployed. The views ignore it on an active mapping.
--
-- Filled by scripts/backfill-pause-reason.ts. No snapshot changes.
-- Rollback: migrations/rollback/051_pause_reason.down.sql (after 052, which
-- reads the column). Idempotent: safe to re-run.
-- =============================================================================

ALTER TABLE supermarket_products
  ADD COLUMN IF NOT EXISTS pause_reason text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'supermarket_products_pause_reason_check'
      AND conrelid = 'supermarket_products'::regclass
  ) THEN
    ALTER TABLE supermarket_products
      ADD CONSTRAINT supermarket_products_pause_reason_check
      CHECK (pause_reason IN ('operativa', 'fuera_de_catalogo', 'mapeo_incorrecto'));
  END IF;
END $$;

COMMENT ON COLUMN supermarket_products.pause_reason IS
  'Only read while is_active = false. operativa keeps the mapping''s past rows for the client; fuera_de_catalogo and mapeo_incorrecto send them with fl_borrado = 1. NULL on a paused mapping: not classified, hidden.';

-- The one-row check of client_base_all looks up the other visible mappings of
-- the product in the chain.
CREATE INDEX IF NOT EXISTS idx_smp_product_chain_kept
  ON supermarket_products (product_id, supermarket_id)
  WHERE is_active OR keep_history OR pause_reason = 'operativa';
