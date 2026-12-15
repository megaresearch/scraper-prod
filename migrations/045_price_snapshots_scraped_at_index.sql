-- =============================================================================
-- Index price_snapshots by scraped_at, for reads bounded by date.
--
-- The price history of the panel (GET /v1/price-history, #7 of the December
-- 2026 client report) reads client_base one day at a time. The view's
-- Fecha_Relevamiento is scraped_at::date, which no index can serve, so each
-- of those reads scanned the whole table (~600k rows). The route also bounds
-- Fecha_Creacion (= scraped_at) to a few days around the day it reads; with
-- this index Postgres reaches just those rows. Measured on the local copy of
-- the 15/12 dump, 30 days of history: see API.md, GET /v1/price-history.
--
-- It also serves the other reads that bound scraped_at without a product
-- (the anomaly and outlier panels' history, the price history's marks).
--
-- A plain CREATE INDEX blocks writes to price_snapshots while it builds (about
-- a second on ~600k rows): apply it outside the scrape window. To avoid the
-- lock, run the same statement with CONCURRENTLY, outside a transaction.
--
-- Rollback: migrations/rollback/045_price_snapshots_scraped_at_index.down.sql.
-- Idempotent: safe to re-run.
-- =============================================================================

CREATE INDEX IF NOT EXISTS idx_snap_scraped_at
  ON price_snapshots (scraped_at);
