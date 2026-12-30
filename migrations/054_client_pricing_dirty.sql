-- =============================================================================
-- Days whose served rows may have changed, for the client_pricing sync (plan 3).
--
-- client_pricing (053) is kept in step with client_base_all day by day: the
-- sync rebuilds a day's served rows and compares them with what it stored. A
-- served value can change from many places (a run published, a flyer approved,
-- an in-store visit, a pause, a product or chain edited in the panel, the
-- listing synced, a target price imported, a correction script, SQL by hand).
-- Instead of calling the sync from each of them, these triggers write the
-- affected days (Fecha_Relevamiento, scraped_at::date in UTC like the views)
-- to client_pricing_dirty, and the orchestrator syncs them a minute later
-- (src/shared/clientPricingSync.ts). A nightly sweep marks every day, for what
-- no trigger sees (the reference maps in the code change with a deploy).
--
-- The triggers only add days: ON CONFLICT DO NOTHING takes no row lock, so
-- concurrent snapshot inserts do not wait on each other. The sync deletes a
-- day before reading it, so a change made while it runs marks the day again.
--
-- Needs 052 (the view) and 053 (client_pricing). Writes nothing else.
-- Rollback: migrations/rollback/054_client_pricing_dirty.down.sql.
-- Idempotent: safe to re-run.
-- =============================================================================

CREATE TABLE IF NOT EXISTS client_pricing_dirty (
  day        date        PRIMARY KEY,
  marked_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE client_pricing_dirty IS
  'Days whose client rows may have changed; src/shared/clientPricingSync.ts syncs and deletes them.';

ALTER TABLE client_pricing_dirty ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON client_pricing_dirty FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- Snapshots: the days of the rows inserted, updated (both sides) or deleted.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION client_pricing_dirty_snapshots()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    INSERT INTO client_pricing_dirty (day)
    SELECT DISTINCT n.scraped_at::date FROM new_rows n
    ON CONFLICT (day) DO NOTHING;
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    INSERT INTO client_pricing_dirty (day)
    SELECT DISTINCT o.scraped_at::date FROM old_rows o
    ON CONFLICT (day) DO NOTHING;
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trg_client_pricing_dirty_snap_ins ON price_snapshots;
CREATE TRIGGER trg_client_pricing_dirty_snap_ins
  AFTER INSERT ON price_snapshots
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION client_pricing_dirty_snapshots();

DROP TRIGGER IF EXISTS trg_client_pricing_dirty_snap_upd ON price_snapshots;
CREATE TRIGGER trg_client_pricing_dirty_snap_upd
  AFTER UPDATE ON price_snapshots
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION client_pricing_dirty_snapshots();

DROP TRIGGER IF EXISTS trg_client_pricing_dirty_snap_del ON price_snapshots;
CREATE TRIGGER trg_client_pricing_dirty_snap_del
  AFTER DELETE ON price_snapshots
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION client_pricing_dirty_snapshots();

-- ---------------------------------------------------------------------------
-- A run published or unpublished: the days of its snapshots.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION client_pricing_dirty_run()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO client_pricing_dirty (day)
  SELECT DISTINCT ps.scraped_at::date FROM price_snapshots ps WHERE ps.scrape_run_id = NEW.id
  ON CONFLICT (day) DO NOTHING;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trg_client_pricing_dirty_run ON scrape_runs;
CREATE TRIGGER trg_client_pricing_dirty_run
  AFTER UPDATE OF review_status ON scrape_runs
  FOR EACH ROW WHEN (OLD.review_status IS DISTINCT FROM NEW.review_status)
  EXECUTE FUNCTION client_pricing_dirty_run();

-- ---------------------------------------------------------------------------
-- A mapping paused, resumed, classified or moved: the days of its snapshots.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION client_pricing_dirty_mapping()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO client_pricing_dirty (day)
  SELECT DISTINCT ps.scraped_at::date FROM price_snapshots ps WHERE ps.supermarket_product_id = NEW.id
  ON CONFLICT (day) DO NOTHING;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trg_client_pricing_dirty_mapping ON supermarket_products;
CREATE TRIGGER trg_client_pricing_dirty_mapping
  AFTER UPDATE OF is_active, keep_history, pause_reason, product_id, supermarket_id, external_id, external_url
  ON supermarket_products
  FOR EACH ROW WHEN (
    OLD.is_active      IS DISTINCT FROM NEW.is_active
    OR OLD.keep_history   IS DISTINCT FROM NEW.keep_history
    OR OLD.pause_reason   IS DISTINCT FROM NEW.pause_reason
    OR OLD.product_id     IS DISTINCT FROM NEW.product_id
    OR OLD.supermarket_id IS DISTINCT FROM NEW.supermarket_id
    OR OLD.external_id    IS DISTINCT FROM NEW.external_id
    OR OLD.external_url   IS DISTINCT FROM NEW.external_url)
  EXECUTE FUNCTION client_pricing_dirty_mapping();

-- ---------------------------------------------------------------------------
-- A product edited (the descriptive columns the client gets, its EAN): the
-- days of every mapping of the product.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION client_pricing_dirty_product()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO client_pricing_dirty (day)
  SELECT DISTINCT ps.scraped_at::date
  FROM supermarket_products sp
  JOIN price_snapshots ps ON ps.supermarket_product_id = sp.id
  WHERE sp.product_id = NEW.id
  ON CONFLICT (day) DO NOTHING;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trg_client_pricing_dirty_product ON products;
CREATE TRIGGER trg_client_pricing_dirty_product
  AFTER UPDATE OF name, ean, category, subcategory, manufacturer, brand, format, variety, description_forms
  ON products
  FOR EACH ROW WHEN (
    OLD.name              IS DISTINCT FROM NEW.name
    OR OLD.ean               IS DISTINCT FROM NEW.ean
    OR OLD.category          IS DISTINCT FROM NEW.category
    OR OLD.subcategory       IS DISTINCT FROM NEW.subcategory
    OR OLD.manufacturer      IS DISTINCT FROM NEW.manufacturer
    OR OLD.brand             IS DISTINCT FROM NEW.brand
    OR OLD.format            IS DISTINCT FROM NEW.format
    OR OLD.variety           IS DISTINCT FROM NEW.variety
    OR OLD.description_forms IS DISTINCT FROM NEW.description_forms)
  EXECUTE FUNCTION client_pricing_dirty_product();

-- ---------------------------------------------------------------------------
-- A chain edited (its label, channel, region, switched on or off): the days of
-- every mapping of the chain.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION client_pricing_dirty_chain()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO client_pricing_dirty (day)
  SELECT DISTINCT ps.scraped_at::date
  FROM supermarket_products sp
  JOIN price_snapshots ps ON ps.supermarket_product_id = sp.id
  WHERE sp.supermarket_id = NEW.id
  ON CONFLICT (day) DO NOTHING;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trg_client_pricing_dirty_chain ON supermarkets;
CREATE TRIGGER trg_client_pricing_dirty_chain
  AFTER UPDATE OF name, cadena_display_name, canal, provincia, zona, is_active
  ON supermarkets
  FOR EACH ROW WHEN (
    OLD.name                IS DISTINCT FROM NEW.name
    OR OLD.cadena_display_name IS DISTINCT FROM NEW.cadena_display_name
    OR OLD.canal               IS DISTINCT FROM NEW.canal
    OR OLD.provincia           IS DISTINCT FROM NEW.provincia
    OR OLD.zona                IS DISTINCT FROM NEW.zona
    OR OLD.is_active           IS DISTINCT FROM NEW.is_active)
  EXECUTE FUNCTION client_pricing_dirty_chain();

-- ---------------------------------------------------------------------------
-- The listing and the target prices, keyed by EAN: the days of every product
-- with that EAN. One function for the three tables; each passes its EANs.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION client_pricing_dirty_eans()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    INSERT INTO client_pricing_dirty (day)
    SELECT DISTINCT ps.scraped_at::date
    FROM (SELECT DISTINCT n.ean FROM new_rows n) e
    JOIN products p              ON p.ean = e.ean
    JOIN supermarket_products sp ON sp.product_id = p.id
    JOIN price_snapshots ps      ON ps.supermarket_product_id = sp.id
    ON CONFLICT (day) DO NOTHING;
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    INSERT INTO client_pricing_dirty (day)
    SELECT DISTINCT ps.scraped_at::date
    FROM (SELECT DISTINCT o.ean FROM old_rows o) e
    JOIN products p              ON p.ean = e.ean
    JOIN supermarket_products sp ON sp.product_id = p.id
    JOIN price_snapshots ps      ON ps.supermarket_product_id = sp.id
    ON CONFLICT (day) DO NOTHING;
  END IF;
  RETURN NULL;
END $$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['catalog_base_eans', 'catalog_extra_eans', 'price_targets'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_client_pricing_dirty_ins ON %I', t);
    EXECUTE format('CREATE TRIGGER trg_client_pricing_dirty_ins AFTER INSERT ON %I
                    REFERENCING NEW TABLE AS new_rows
                    FOR EACH STATEMENT EXECUTE FUNCTION client_pricing_dirty_eans()', t);
    EXECUTE format('DROP TRIGGER IF EXISTS trg_client_pricing_dirty_upd ON %I', t);
    EXECUTE format('CREATE TRIGGER trg_client_pricing_dirty_upd AFTER UPDATE ON %I
                    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
                    FOR EACH STATEMENT EXECUTE FUNCTION client_pricing_dirty_eans()', t);
    EXECUTE format('DROP TRIGGER IF EXISTS trg_client_pricing_dirty_del ON %I', t);
    EXECUTE format('CREATE TRIGGER trg_client_pricing_dirty_del AFTER DELETE ON %I
                    REFERENCING OLD TABLE AS old_rows
                    FOR EACH STATEMENT EXECUTE FUNCTION client_pricing_dirty_eans()', t);
  END LOOP;
END $$;
