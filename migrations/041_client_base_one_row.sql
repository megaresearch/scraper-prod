-- =============================================================================
-- One row per product, chain, day and zone in the client views (#3).
--
-- The client gets one row per EAN, chain, day and zone. Two things broke it:
--   1. The same mapping, several rows the same day: a recovery or fix run
--      published the same day as the main run, so the client got the marker of
--      one run ("No encontrado") and the price of the other.
--   2. Two mappings of the product in the chain: in-store plus web or flyer
--      (decision 4), or two web mappings (cleaned up by hand; migration 042
--      stops new ones).
--
-- A row is hidden when another visible row of the same product, chain and day
-- beats it:
--   - Decision 4: an in-store row (raw_data.source = 'instore', a real visit)
--     beats every web or flyer row of that day, whatever the zone: the in-store
--     row carries the visit's zone, the web row the chain's.
--   - An in-store row copied from an earlier visit (instore-carry-forward,
--     only 04-07/08) loses to the web or flyer row of that day, the one seen
--     that day.
--   - Otherwise, within the same zone, the best row by
--       (in-store, has a price, scraped_at, id)
--     "Has a price" is status 'ok' not overridden by an operator flag written
--     later in the same run: there the operator corrected that run's price.
--     A flag from another run only fills that run's gap, and the price wins.
--   The order is total within a zone, so exactly one row survives per zone,
--   except that on a visit day zones without an in-store row lose their
--   web/flyer rows (decision 4), and copied in-store rows give way to the web.
--
-- Speed. The API reads the view by date and also by ID alone, under an 8 s
-- statement timeout, so the rule cannot be a window function (it would compute
-- the whole view first) and cannot run on every row (a month went from 0.2 s
-- to 6 s). snapshot_day_counts keeps, per product, chain and day, how many
-- snapshots exist; the view only runs the exact check where there are two or
-- more (about 3 % of the rows).
--
-- The check tests the mapping (external_id 'instore-...') before reading
-- raw_data: web raw_data is large (3.7 kB on average, mostly TOASTed), and
-- only in-store mappings hold in-store rows.
--
-- snapshot_day_counts is kept by triggers and errs on the high side: inserts,
-- a snapshot moved to another day or mapping, and a mapping moved to another
-- product or chain add to the new day; deletes and the old side of a move are
-- not subtracted. A high count only costs the exact check. Days follow the
-- session time zone (UTC), like Fecha_Relevamiento.
--
-- client_base_preview applies the same rule without the publish gate; its
-- pending in-store entries (branch 2) are left as they were.
--
-- Run it as one transaction (the Supabase SQL editor does; psql with -1): the
-- table is rebuilt from scratch, and the triggers keep it from then on.
-- Rollback: migrations/rollback/041_client_base_one_row.down.sql (the 040
-- views, then the table, triggers and functions dropped). No snapshot changes.
-- Idempotent: safe to re-run.
-- =============================================================================

CREATE TABLE IF NOT EXISTS snapshot_day_counts (
  product_id     uuid    NOT NULL,
  supermarket_id text    NOT NULL,
  day            date    NOT NULL,
  n              integer NOT NULL,
  PRIMARY KEY (product_id, supermarket_id, day)
);

-- The view joins only the days with two or more snapshots.
CREATE INDEX IF NOT EXISTS idx_snapshot_day_counts_repeated
  ON snapshot_day_counts (product_id, supermarket_id, day)
  WHERE n > 1;

-- The exact check looks up the other mappings of the product in the chain.
CREATE INDEX IF NOT EXISTS idx_smp_product_chain_active
  ON supermarket_products (product_id, supermarket_id)
  WHERE is_active;

-- New snapshots (one statement may insert many: publish markers, flyers).
-- Sorted so concurrent statements lock the counters in the same order.
CREATE OR REPLACE FUNCTION snapshot_day_counts_on_insert()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO snapshot_day_counts AS c (product_id, supermarket_id, day, n)
  SELECT sp.product_id, sp.supermarket_id, r.scraped_at::date, count(*)
  FROM new_rows r
  JOIN supermarket_products sp ON sp.id = r.supermarket_product_id
  GROUP BY 1, 2, 3
  ORDER BY 1, 2, 3
  ON CONFLICT (product_id, supermarket_id, day) DO UPDATE SET n = c.n + EXCLUDED.n;
  RETURN NULL;
END $$;

-- A snapshot moved to another day or mapping (a flyer re-approved the same
-- day rewrites scraped_at). Only the new side is added.
CREATE OR REPLACE FUNCTION snapshot_day_counts_on_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO snapshot_day_counts AS c (product_id, supermarket_id, day, n)
  SELECT sp.product_id, sp.supermarket_id, nr.scraped_at::date, count(*)
  FROM new_rows nr
  JOIN old_rows o ON o.id = nr.id
  JOIN supermarket_products sp ON sp.id = nr.supermarket_product_id
  WHERE nr.supermarket_product_id <> o.supermarket_product_id
     OR nr.scraped_at::date <> o.scraped_at::date
  GROUP BY 1, 2, 3
  ORDER BY 1, 2, 3
  ON CONFLICT (product_id, supermarket_id, day) DO UPDATE SET n = c.n + EXCLUDED.n;
  RETURN NULL;
END $$;

-- A mapping moved to another product or chain (an EAN corrected): its
-- snapshots now count for the new pair.
CREATE OR REPLACE FUNCTION snapshot_day_counts_on_mapping_move()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO snapshot_day_counts AS c (product_id, supermarket_id, day, n)
  SELECT NEW.product_id, NEW.supermarket_id, ps.scraped_at::date, count(*)
  FROM price_snapshots ps
  WHERE ps.supermarket_product_id = NEW.id
  GROUP BY 3
  ORDER BY 3
  ON CONFLICT (product_id, supermarket_id, day) DO UPDATE SET n = c.n + EXCLUDED.n;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trg_snapshot_day_counts_insert ON price_snapshots;
CREATE TRIGGER trg_snapshot_day_counts_insert
  AFTER INSERT ON price_snapshots
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION snapshot_day_counts_on_insert();

DROP TRIGGER IF EXISTS trg_snapshot_day_counts_update ON price_snapshots;
CREATE TRIGGER trg_snapshot_day_counts_update
  AFTER UPDATE ON price_snapshots
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION snapshot_day_counts_on_update();

DROP TRIGGER IF EXISTS trg_snapshot_day_counts_mapping ON supermarket_products;
CREATE TRIGGER trg_snapshot_day_counts_mapping
  AFTER UPDATE OF product_id, supermarket_id ON supermarket_products
  FOR EACH ROW
  WHEN (OLD.product_id IS DISTINCT FROM NEW.product_id
     OR OLD.supermarket_id IS DISTINCT FROM NEW.supermarket_id)
  EXECUTE FUNCTION snapshot_day_counts_on_mapping_move();

-- Rebuilt from the snapshots. TRUNCATE locks the table, so a trigger firing
-- meanwhile waits and adds its rows after this.
TRUNCATE snapshot_day_counts;
INSERT INTO snapshot_day_counts (product_id, supermarket_id, day, n)
SELECT sp.product_id, sp.supermarket_id, ps.scraped_at::date, count(*)
FROM price_snapshots ps
JOIN supermarket_products sp ON sp.id = ps.supermarket_product_id
GROUP BY 1, 2, 3;

ANALYZE snapshot_day_counts;

DROP VIEW IF EXISTS client_base;
DROP VIEW IF EXISTS client_base_preview;

CREATE VIEW client_base AS
SELECT
  ps.id                                             AS "ID",
  ps.scraped_at                                     AS "Fecha_Creacion",
  ps.scraped_at                                     AS "Fecha_Actualizacion",
  CASE
    WHEN COALESCE(ps.raw_data->>'source', '') IN ('instore', 'instore-carry-forward')
      THEN COALESCE(
        NULLIF(btrim(ps.raw_data->>'provincia'), ''),
        NULLIF(btrim(ps.raw_data->>'localidad'), ''),
        s.provincia
      )
    ELSE s.provincia
  END                                               AS "Provincia",
  CASE
    WHEN COALESCE(ps.raw_data->>'source', '') IN ('instore', 'instore-carry-forward')
      THEN COALESCE(
        NULLIF(btrim(ps.raw_data->>'localidad'), ''),
        NULLIF(btrim(ps.raw_data->>'provincia'), ''),
        s.zona
      )
    ELSE s.zona
  END                                               AS "Zona",
  (CASE EXTRACT(MONTH FROM ps.scraped_at)::int
     WHEN 1  THEN 'Enero'
     WHEN 2  THEN 'Febrero'
     WHEN 3  THEN 'Marzo'
     WHEN 4  THEN 'Abril'
     WHEN 5  THEN 'Mayo'
     WHEN 6  THEN 'Junio'
     WHEN 7  THEN 'Julio'
     WHEN 8  THEN 'Agosto'
     WHEN 9  THEN 'Septiembre'
     WHEN 10 THEN 'Octubre'
     WHEN 11 THEN 'Noviembre'
     WHEN 12 THEN 'Diciembre'
   END) || ' del ' || EXTRACT(YEAR FROM ps.scraped_at)::int AS "Mes",
  EXTRACT(WEEK FROM ps.scraped_at)::integer         AS "Semana",
  ps.scraped_at::date                               AS "Fecha_Relevamiento",
  s.canal                                           AS "Canal",
  COALESCE(s.cadena_display_name, UPPER(s.name))    AS "Cadena",
  p.category                                        AS "Categoria",
  p.subcategory                                     AS "Subcategoria",
  p.manufacturer                                    AS "Fabricante",
  p.brand                                           AS "Marca",
  p.format                                          AS "Formato",
  p.variety                                         AS "Variedad",
  p.description_forms                               AS "Descripcion_para_Forms",
  p.ean                                             AS "EAN",
  COALESCE(ps.site_product_name, p.name)            AS "Desc_Sku_Sitio",
  CASE ps.status
    WHEN 'ok'           THEN 'Disponible'
    WHEN 'out_of_stock' THEN 'Sin stock'
    WHEN 'not_found'    THEN 'No encontrado'
    WHEN 'delisted'     THEN 'Discontinuado'
    WHEN 'no_price'     THEN 'En stock sin precio'
    ELSE ps.status
  END                                               AS "Estado",
  CASE
    WHEN ps.raw_data->>'regular_missing' = 'true' THEN NULL::numeric
    ELSE COALESCE(ps.list_price, ps.price)
  END                                               AS "Precio_Regular",
  CASE
    WHEN ps.raw_data->>'regular_missing' = 'true'
      OR (ps.list_price IS NOT NULL AND ps.list_price > ps.price)
      THEN LEAST(ps.price, COALESCE(ps.offer_price_1, ps.price))
    ELSE ps.offer_price_1
  END                                               AS "Precio_c_Oferta_1",
  ps.offer_price_2                                  AS "Precio_c_Oferta_2",
  ps.promotion_1                                    AS "Promocion_1",
  ps.promotion_2                                    AS "Promocion_2",
  NULLIF(
    GREATEST(
      COALESCE(ps.unit_discount, 0),
      CASE
        WHEN ps.list_price IS NOT NULL AND ps.list_price > ps.price
          THEN round(((ps.list_price - ps.price) / ps.list_price)::numeric, 4)
        ELSE 0
      END
    ),
    0
  )                                                 AS "Descuento_Unitario",
  sp.external_url                                   AS "URL",
  LEAST(
    ps.price,
    COALESCE(ps.offer_price_1, ps.price),
    COALESCE(ps.offer_price_2, ps.price)
  )                                                 AS "Precio_MasBajo",
  CASE WHEN s.canal LIKE 'SPM%' THEN pt_spm.edp END AS "PRECIO_TGT_SPM",
  CASE WHEN s.canal LIKE 'MAY%' AND s.canal <> 'MAY REGIONAL' THEN pt_may.edp END AS "PRECIO_TGT_WHS",
  CASE WHEN s.canal = 'MAY REGIONAL' THEN pt_may_reg.edp END AS "PRECIO_TGT_WHS_REG",
  NULL::numeric                                     AS "IDX_VS_COMPETENCIA",
  NULL::numeric                                     AS "PRECIO_PRODUCTO_EN_CATEGORIA"
FROM price_snapshots ps
JOIN supermarket_products sp ON sp.id = ps.supermarket_product_id
JOIN products p              ON p.id  = sp.product_id
JOIN supermarkets s          ON s.id  = sp.supermarket_id
LEFT JOIN scrape_runs r      ON r.id  = ps.scrape_run_id
LEFT JOIN price_targets pt_spm     ON pt_spm.ean     = p.ean AND pt_spm.canal     = 'SPM'
LEFT JOIN price_targets pt_may     ON pt_may.ean     = p.ean AND pt_may.canal     = 'MAY'
LEFT JOIN price_targets pt_may_reg ON pt_may_reg.ean = p.ean AND pt_may_reg.canal = 'MAY REG'
LEFT JOIN snapshot_day_counts dc   ON dc.product_id     = sp.product_id
                                  AND dc.supermarket_id = sp.supermarket_id
                                  AND dc.day            = ps.scraped_at::date
                                  AND dc.n > 1
-- One row per product, chain, day and zone (migration 041): is there a better
-- row? Only looked up on days with more than one snapshot (dc). A LATERAL join
-- and not a correlated NOT EXISTS, so the planner can still run it in parallel.
LEFT JOIN LATERAL (
    SELECT 1 AS hit
    FROM supermarket_products sp2
    JOIN price_snapshots o   ON o.supermarket_product_id = sp2.id
    LEFT JOIN scrape_runs r2 ON r2.id = o.scrape_run_id
    WHERE dc.product_id IS NOT NULL
      AND sp2.product_id     = sp.product_id
      AND sp2.supermarket_id = sp.supermarket_id
      AND sp2.is_active = true
      AND o.scraped_at >= ps.scraped_at::date::timestamptz
      AND o.scraped_at <  (ps.scraped_at::date + 1)::timestamptz
      AND o.id <> ps.id
      AND o.status <> 'scrape_failed'
      AND (r2.id IS NULL OR r2.review_status = 'published')
      AND (
        ((sp2.external_id LIKE 'instore-%' AND COALESCE(o.raw_data->>'source', '') = 'instore') AND NOT (sp.external_id LIKE 'instore-%' AND COALESCE(ps.raw_data->>'source', '') = 'instore'))
        OR ((sp.external_id LIKE 'instore-%' AND COALESCE(ps.raw_data->>'source', '') = 'instore-carry-forward') AND sp2.external_id NOT LIKE 'instore-%')
        OR (
          (CASE WHEN sp2.external_id LIKE 'instore-%'
                  AND COALESCE(o.raw_data->>'source', '') IN ('instore', 'instore-carry-forward')
                 THEN COALESCE(NULLIF(btrim(o.raw_data->>'localidad'), ''),
                               NULLIF(btrim(o.raw_data->>'provincia'), ''), s.zona)
                 ELSE s.zona END)
            IS NOT DISTINCT FROM
          (CASE WHEN sp.external_id LIKE 'instore-%'
                  AND COALESCE(ps.raw_data->>'source', '') IN ('instore', 'instore-carry-forward')
                 THEN COALESCE(NULLIF(btrim(ps.raw_data->>'localidad'), ''),
                               NULLIF(btrim(ps.raw_data->>'provincia'), ''), s.zona)
                 ELSE s.zona END)
          AND ROW((sp2.external_id LIKE 'instore-%' AND COALESCE(o.raw_data->>'source', '') = 'instore'),
                  (o.status = 'ok' AND NOT EXISTS (
                    SELECT 1 FROM price_snapshots f
                    WHERE f.supermarket_product_id = o.supermarket_product_id
                      AND f.scrape_run_id = o.scrape_run_id
                      AND f.raw_data->>'source' = 'operator_flag'
                      AND f.scraped_at > o.scraped_at
                      AND f.scraped_at < (o.scraped_at::date + 1)::timestamptz)),
                  o.scraped_at, o.id)
            > ROW((sp.external_id LIKE 'instore-%' AND COALESCE(ps.raw_data->>'source', '') = 'instore'),
                  (ps.status = 'ok' AND NOT EXISTS (
                    SELECT 1 FROM price_snapshots f
                    WHERE f.supermarket_product_id = ps.supermarket_product_id
                      AND f.scrape_run_id = ps.scrape_run_id
                      AND f.raw_data->>'source' = 'operator_flag'
                      AND f.scraped_at > ps.scraped_at
                      AND f.scraped_at < (ps.scraped_at::date + 1)::timestamptz)),
                  ps.scraped_at, ps.id)
        )
      )
    LIMIT 1
) beaten ON true
WHERE (r.id IS NULL OR r.review_status = 'published')
  AND ps.status <> 'scrape_failed'
  AND s.is_active = true
  AND sp.is_active = true
  AND COALESCE(p.ean, '') <> ''
  -- One row per product, chain, day and zone (migration 041).
  AND beaten.hit IS NULL;

CREATE VIEW client_base_preview AS
-- Branch 1: snapshots, no publish gate.
SELECT
  ps.id                                             AS "ID",
  ps.scraped_at                                     AS "Fecha_Creacion",
  ps.scraped_at                                     AS "Fecha_Actualizacion",
  CASE
    WHEN COALESCE(ps.raw_data->>'source', '') IN ('instore', 'instore-carry-forward')
      THEN COALESCE(
        NULLIF(btrim(ps.raw_data->>'provincia'), ''),
        NULLIF(btrim(ps.raw_data->>'localidad'), ''),
        s.provincia
      )
    ELSE s.provincia
  END                                               AS "Provincia",
  CASE
    WHEN COALESCE(ps.raw_data->>'source', '') IN ('instore', 'instore-carry-forward')
      THEN COALESCE(
        NULLIF(btrim(ps.raw_data->>'localidad'), ''),
        NULLIF(btrim(ps.raw_data->>'provincia'), ''),
        s.zona
      )
    ELSE s.zona
  END                                               AS "Zona",
  (CASE EXTRACT(MONTH FROM ps.scraped_at)::int
     WHEN 1  THEN 'Enero'
     WHEN 2  THEN 'Febrero'
     WHEN 3  THEN 'Marzo'
     WHEN 4  THEN 'Abril'
     WHEN 5  THEN 'Mayo'
     WHEN 6  THEN 'Junio'
     WHEN 7  THEN 'Julio'
     WHEN 8  THEN 'Agosto'
     WHEN 9  THEN 'Septiembre'
     WHEN 10 THEN 'Octubre'
     WHEN 11 THEN 'Noviembre'
     WHEN 12 THEN 'Diciembre'
   END) || ' del ' || EXTRACT(YEAR FROM ps.scraped_at)::int AS "Mes",
  EXTRACT(WEEK FROM ps.scraped_at)::integer         AS "Semana",
  ps.scraped_at::date                               AS "Fecha_Relevamiento",
  s.canal                                           AS "Canal",
  COALESCE(s.cadena_display_name, UPPER(s.name))    AS "Cadena",
  p.category                                        AS "Categoria",
  p.subcategory                                     AS "Subcategoria",
  p.manufacturer                                    AS "Fabricante",
  p.brand                                           AS "Marca",
  p.format                                          AS "Formato",
  p.variety                                         AS "Variedad",
  p.description_forms                               AS "Descripcion_para_Forms",
  p.ean                                             AS "EAN",
  COALESCE(ps.site_product_name, p.name)            AS "Desc_Sku_Sitio",
  CASE ps.status
    WHEN 'ok'           THEN 'Disponible'
    WHEN 'out_of_stock' THEN 'Sin stock'
    WHEN 'not_found'    THEN 'No encontrado'
    WHEN 'delisted'     THEN 'Discontinuado'
    WHEN 'no_price'     THEN 'En stock sin precio'
    ELSE ps.status
  END                                               AS "Estado",
  CASE
    WHEN ps.raw_data->>'regular_missing' = 'true' THEN NULL::numeric
    ELSE COALESCE(ps.list_price, ps.price)
  END                                               AS "Precio_Regular",
  CASE
    WHEN ps.raw_data->>'regular_missing' = 'true'
      OR (ps.list_price IS NOT NULL AND ps.list_price > ps.price)
      THEN LEAST(ps.price, COALESCE(ps.offer_price_1, ps.price))
    ELSE ps.offer_price_1
  END                                               AS "Precio_c_Oferta_1",
  ps.offer_price_2                                  AS "Precio_c_Oferta_2",
  ps.promotion_1                                    AS "Promocion_1",
  ps.promotion_2                                    AS "Promocion_2",
  NULLIF(
    GREATEST(
      COALESCE(ps.unit_discount, 0),
      CASE
        WHEN ps.list_price IS NOT NULL AND ps.list_price > ps.price
          THEN round(((ps.list_price - ps.price) / ps.list_price)::numeric, 4)
        ELSE 0
      END
    ),
    0
  )                                                 AS "Descuento_Unitario",
  sp.external_url                                   AS "URL",
  LEAST(
    ps.price,
    COALESCE(ps.offer_price_1, ps.price),
    COALESCE(ps.offer_price_2, ps.price)
  )                                                 AS "Precio_MasBajo",
  CASE WHEN s.canal LIKE 'SPM%' THEN pt_spm.edp END AS "PRECIO_TGT_SPM",
  CASE WHEN s.canal LIKE 'MAY%' AND s.canal <> 'MAY REGIONAL' THEN pt_may.edp END AS "PRECIO_TGT_WHS",
  CASE WHEN s.canal = 'MAY REGIONAL' THEN pt_may_reg.edp END AS "PRECIO_TGT_WHS_REG",
  NULL::numeric                                     AS "IDX_VS_COMPETENCIA",
  NULL::numeric                                     AS "PRECIO_PRODUCTO_EN_CATEGORIA"
FROM price_snapshots ps
JOIN supermarket_products sp ON sp.id = ps.supermarket_product_id
JOIN products p              ON p.id  = sp.product_id
JOIN supermarkets s          ON s.id  = sp.supermarket_id
LEFT JOIN scrape_runs r      ON r.id  = ps.scrape_run_id
LEFT JOIN price_targets pt_spm     ON pt_spm.ean     = p.ean AND pt_spm.canal     = 'SPM'
LEFT JOIN price_targets pt_may     ON pt_may.ean     = p.ean AND pt_may.canal     = 'MAY'
LEFT JOIN price_targets pt_may_reg ON pt_may_reg.ean = p.ean AND pt_may_reg.canal = 'MAY REG'
LEFT JOIN snapshot_day_counts dc   ON dc.product_id     = sp.product_id
                                  AND dc.supermarket_id = sp.supermarket_id
                                  AND dc.day            = ps.scraped_at::date
                                  AND dc.n > 1
-- One row per product, chain, day and zone (migration 041): is there a better
-- row? Only looked up on days with more than one snapshot (dc). A LATERAL join
-- and not a correlated NOT EXISTS, so the planner can still run it in parallel.
LEFT JOIN LATERAL (
    SELECT 1 AS hit
    FROM supermarket_products sp2
    JOIN price_snapshots o   ON o.supermarket_product_id = sp2.id
    WHERE dc.product_id IS NOT NULL
      AND sp2.product_id     = sp.product_id
      AND sp2.supermarket_id = sp.supermarket_id
      AND sp2.is_active = true
      AND o.scraped_at >= ps.scraped_at::date::timestamptz
      AND o.scraped_at <  (ps.scraped_at::date + 1)::timestamptz
      AND o.id <> ps.id
      AND o.status <> 'scrape_failed'
      AND (
        ((sp2.external_id LIKE 'instore-%' AND COALESCE(o.raw_data->>'source', '') = 'instore') AND NOT (sp.external_id LIKE 'instore-%' AND COALESCE(ps.raw_data->>'source', '') = 'instore'))
        OR ((sp.external_id LIKE 'instore-%' AND COALESCE(ps.raw_data->>'source', '') = 'instore-carry-forward') AND sp2.external_id NOT LIKE 'instore-%')
        OR (
          (CASE WHEN sp2.external_id LIKE 'instore-%'
                  AND COALESCE(o.raw_data->>'source', '') IN ('instore', 'instore-carry-forward')
                 THEN COALESCE(NULLIF(btrim(o.raw_data->>'localidad'), ''),
                               NULLIF(btrim(o.raw_data->>'provincia'), ''), s.zona)
                 ELSE s.zona END)
            IS NOT DISTINCT FROM
          (CASE WHEN sp.external_id LIKE 'instore-%'
                  AND COALESCE(ps.raw_data->>'source', '') IN ('instore', 'instore-carry-forward')
                 THEN COALESCE(NULLIF(btrim(ps.raw_data->>'localidad'), ''),
                               NULLIF(btrim(ps.raw_data->>'provincia'), ''), s.zona)
                 ELSE s.zona END)
          AND ROW((sp2.external_id LIKE 'instore-%' AND COALESCE(o.raw_data->>'source', '') = 'instore'),
                  (o.status = 'ok' AND NOT EXISTS (
                    SELECT 1 FROM price_snapshots f
                    WHERE f.supermarket_product_id = o.supermarket_product_id
                      AND f.scrape_run_id = o.scrape_run_id
                      AND f.raw_data->>'source' = 'operator_flag'
                      AND f.scraped_at > o.scraped_at
                      AND f.scraped_at < (o.scraped_at::date + 1)::timestamptz)),
                  o.scraped_at, o.id)
            > ROW((sp.external_id LIKE 'instore-%' AND COALESCE(ps.raw_data->>'source', '') = 'instore'),
                  (ps.status = 'ok' AND NOT EXISTS (
                    SELECT 1 FROM price_snapshots f
                    WHERE f.supermarket_product_id = ps.supermarket_product_id
                      AND f.scrape_run_id = ps.scrape_run_id
                      AND f.raw_data->>'source' = 'operator_flag'
                      AND f.scraped_at > ps.scraped_at
                      AND f.scraped_at < (ps.scraped_at::date + 1)::timestamptz)),
                  ps.scraped_at, ps.id)
        )
      )
    LIMIT 1
) beaten ON true
WHERE ps.status <> 'scrape_failed'
  AND s.is_active = true
  AND sp.is_active = true
  AND COALESCE(p.ean, '') <> ''
  -- One row per product, chain, day and zone (migration 041).
  AND beaten.hit IS NULL

UNION ALL

-- Branch 2: pending in-store entries. Region comes from the visit.
SELECT
  ('x' || substr(md5(e.id::text), 1, 15))::bit(60)::bigint AS "ID",
  e.created_at                                      AS "Fecha_Creacion",
  e.created_at                                      AS "Fecha_Actualizacion",
  COALESCE(
    NULLIF(btrim(v.provincia), ''),
    NULLIF(btrim(v.localidad), ''),
    s.provincia
  )                                                 AS "Provincia",
  COALESCE(
    NULLIF(btrim(v.localidad), ''),
    NULLIF(btrim(v.provincia), ''),
    s.zona
  )                                                 AS "Zona",
  (CASE EXTRACT(MONTH FROM e.created_at)::int
     WHEN 1  THEN 'Enero'
     WHEN 2  THEN 'Febrero'
     WHEN 3  THEN 'Marzo'
     WHEN 4  THEN 'Abril'
     WHEN 5  THEN 'Mayo'
     WHEN 6  THEN 'Junio'
     WHEN 7  THEN 'Julio'
     WHEN 8  THEN 'Agosto'
     WHEN 9  THEN 'Septiembre'
     WHEN 10 THEN 'Octubre'
     WHEN 11 THEN 'Noviembre'
     WHEN 12 THEN 'Diciembre'
   END) || ' del ' || EXTRACT(YEAR FROM e.created_at)::int AS "Mes",
  EXTRACT(WEEK FROM e.created_at)::integer          AS "Semana",
  e.created_at::date                                AS "Fecha_Relevamiento",
  s.canal                                           AS "Canal",
  COALESCE(s.cadena_display_name, UPPER(s.name))    AS "Cadena",
  p.category                                        AS "Categoria",
  p.subcategory                                     AS "Subcategoria",
  p.manufacturer                                    AS "Fabricante",
  p.brand                                           AS "Marca",
  p.format                                          AS "Formato",
  p.variety                                         AS "Variedad",
  p.description_forms                               AS "Descripcion_para_Forms",
  COALESCE(p.ean, e.ean)                            AS "EAN",
  COALESCE(p.name, e.product_name)                  AS "Desc_Sku_Sitio",
  CASE WHEN e.no_price THEN 'En stock sin precio' ELSE 'Disponible' END AS "Estado",
  e.price                                           AS "Precio_Regular",
  e.promo_price                                     AS "Precio_c_Oferta_1",
  NULL::numeric                                     AS "Precio_c_Oferta_2",
  e.promo_text                                      AS "Promocion_1",
  NULL::text                                        AS "Promocion_2",
  NULL::numeric                                     AS "Descuento_Unitario",
  NULL::text                                        AS "URL",
  LEAST(e.price, COALESCE(e.promo_price, e.price))  AS "Precio_MasBajo",
  CASE WHEN s.canal LIKE 'SPM%' THEN pt_spm.edp END AS "PRECIO_TGT_SPM",
  CASE WHEN s.canal LIKE 'MAY%' AND s.canal <> 'MAY REGIONAL' THEN pt_may.edp END AS "PRECIO_TGT_WHS",
  CASE WHEN s.canal = 'MAY REGIONAL' THEN pt_may_reg.edp END AS "PRECIO_TGT_WHS_REG",
  NULL::numeric                                     AS "IDX_VS_COMPETENCIA",
  NULL::numeric                                     AS "PRECIO_PRODUCTO_EN_CATEGORIA"
FROM instore_price_entries e
JOIN supermarkets s        ON s.id = e.supermarket_id
LEFT JOIN instore_visits v ON v.id = e.visit_id
LEFT JOIN products p       ON p.id = e.product_id
LEFT JOIN price_targets pt_spm     ON pt_spm.ean     = COALESCE(p.ean, e.ean) AND pt_spm.canal     = 'SPM'
LEFT JOIN price_targets pt_may     ON pt_may.ean     = COALESCE(p.ean, e.ean) AND pt_may.canal     = 'MAY'
LEFT JOIN price_targets pt_may_reg ON pt_may_reg.ean = COALESCE(p.ean, e.ean) AND pt_may_reg.canal = 'MAY REG'
WHERE e.review_status = 'pending'
  AND s.is_active = true
  AND COALESCE(p.ean, e.ean, '') <> '';
