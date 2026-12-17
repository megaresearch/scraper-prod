-- Rollback of 040_client_base_regular_missing.sql.
--
-- Puts back the views of migration 039 and the offer_price_1 values 040
-- replaced. Rows written after 040 keep their raw_data flags; with the 039
-- views they come out as before 040 (the regular from history in
-- Precio_Regular, and the selling price where the regular was missing).
--
-- Run 039 right after this file, in the same session:
--   \i migrations/039_client_base_instore_branch.sql

UPDATE price_snapshots ps
SET offer_price_1 = b.offer_price_1
FROM _rollback_040_offer_price_1 b
WHERE b.id = ps.id;

DROP TABLE _rollback_040_offer_price_1;
