-- =============================================================================
-- 047: the valid values of price_snapshots.status
--
-- `status` is free text since migration 005, and the client view translates
-- it value by value into Estado (migration 043): a value outside the list
-- would reach the client as raw text. This CHECK keeps the column to the
-- values the code writes (SNAPSHOT_STATUSES in src/orchestrator/publish.ts):
--   ok             a price                       → Disponible
--   out_of_stock   out of stock                  → Sin stock
--   not_found      the product doesn't exist     → No encontrado
--   delisted       discontinued                  → Discontinuado
--   no_price       in stock, no price (in-store) → En stock sin precio
--   scrape_failed  our load failed (internal, never shown to the client)
-- They are also every value present in the 15/12 production dump.
--
-- In two steps so the table is not locked while it is checked: ADD ... NOT
-- VALID checks only new writes and takes its strong lock for an instant;
-- VALIDATE then reads the existing rows letting reads and writes go on. The
-- gain needs each step in its own transaction: run the DO block, then the
-- VALIDATE. Applied as one transaction (make migrar, or the whole file at
-- once) the check runs under the first step's lock: on the local copy of the
-- 15/12 dump (~620k rows) the VALIDATE took about 0.2 s.
--
-- If VALIDATE fails, some row has a value outside the list: the constraint
-- stays NOT VALID (new writes are still checked) until the row is fixed.
--   SELECT status, count(*) FROM price_snapshots GROUP BY 1;
--
-- Rollback: migrations/rollback/047_price_snapshots_status_check.down.sql.
-- Idempotent: safe to re-run.
-- =============================================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'price_snapshots'::regclass
      AND conname = 'price_snapshots_status_check'
  ) THEN
    ALTER TABLE price_snapshots
      ADD CONSTRAINT price_snapshots_status_check
      CHECK (status IN ('ok', 'out_of_stock', 'not_found', 'delisted', 'no_price', 'scrape_failed'))
      NOT VALID;
  END IF;
END $$;

ALTER TABLE price_snapshots VALIDATE CONSTRAINT price_snapshots_status_check;
