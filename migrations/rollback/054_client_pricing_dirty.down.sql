-- Rollback of 054_client_pricing_dirty. Deploy the code that does not drain
-- client_pricing_dirty first, or the orchestrator logs an error every minute.

DROP TRIGGER IF EXISTS trg_client_pricing_dirty_snap_ins ON price_snapshots;
DROP TRIGGER IF EXISTS trg_client_pricing_dirty_snap_upd ON price_snapshots;
DROP TRIGGER IF EXISTS trg_client_pricing_dirty_snap_del ON price_snapshots;
DROP TRIGGER IF EXISTS trg_client_pricing_dirty_run ON scrape_runs;
DROP TRIGGER IF EXISTS trg_client_pricing_dirty_mapping ON supermarket_products;
DROP TRIGGER IF EXISTS trg_client_pricing_dirty_product ON products;
DROP TRIGGER IF EXISTS trg_client_pricing_dirty_chain ON supermarkets;
DROP TRIGGER IF EXISTS trg_client_pricing_dirty_ins ON catalog_base_eans;
DROP TRIGGER IF EXISTS trg_client_pricing_dirty_upd ON catalog_base_eans;
DROP TRIGGER IF EXISTS trg_client_pricing_dirty_del ON catalog_base_eans;
DROP TRIGGER IF EXISTS trg_client_pricing_dirty_ins ON catalog_extra_eans;
DROP TRIGGER IF EXISTS trg_client_pricing_dirty_upd ON catalog_extra_eans;
DROP TRIGGER IF EXISTS trg_client_pricing_dirty_del ON catalog_extra_eans;
DROP TRIGGER IF EXISTS trg_client_pricing_dirty_ins ON price_targets;
DROP TRIGGER IF EXISTS trg_client_pricing_dirty_upd ON price_targets;
DROP TRIGGER IF EXISTS trg_client_pricing_dirty_del ON price_targets;

DROP FUNCTION IF EXISTS client_pricing_dirty_snapshots();
DROP FUNCTION IF EXISTS client_pricing_dirty_run();
DROP FUNCTION IF EXISTS client_pricing_dirty_mapping();
DROP FUNCTION IF EXISTS client_pricing_dirty_product();
DROP FUNCTION IF EXISTS client_pricing_dirty_chain();
DROP FUNCTION IF EXISTS client_pricing_dirty_eans();

DROP TABLE IF EXISTS client_pricing_dirty;
