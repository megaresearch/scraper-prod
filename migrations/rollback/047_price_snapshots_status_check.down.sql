-- Rollback of 047_price_snapshots_status_check.sql. No data changes to undo.
--
-- Drops the CHECK: price_snapshots.status goes back to free text. The code
-- keeps writing the same values.
-- Idempotent: safe to re-run.

ALTER TABLE price_snapshots DROP CONSTRAINT IF EXISTS price_snapshots_status_check;
