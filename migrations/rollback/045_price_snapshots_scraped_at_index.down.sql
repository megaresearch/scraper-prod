-- Rollback of 045_price_snapshots_scraped_at_index.sql.
--
-- Drops the index. GET /v1/price-history keeps working without it, reading
-- each day with a scan of price_snapshots (slower).

DROP INDEX IF EXISTS idx_snap_scraped_at;
