-- =============================================================================
-- keep_history is retired (plan 3, F7.2): pause_reason alone says what a pause
-- does to the client's rows.
--
-- keep_history (050) marked a paused flyer mapping whose past rows stay in the
-- client views. pause_reason (051) replaced it: operativa keeps the rows,
-- fuera_de_catalogo and mapeo_incorrecto send them with fl_borrado = 1, and
-- NULL (not classified) hides them. Until now client_base_all (052) still took
-- keep_history = true without a reason as operativa; 055 gave those mappings
-- the reason, and the code stopped reading and writing the column.
--
-- This migration, in order:
--   1. saves which mappings had keep_history = true, for the rollback, in
--      supermarket_products_keep_history_056, and gives operativa to any paused
--      mapping with keep_history and no reason left (055 did it once; this
--      catches what was paused since). No visible row changes;
--   2. redefines client_base_all and client_base_all_preview without the
--      column (same columns: client_base and its preview, which read them,
--      and the grants are kept);
--   3. redefines idx_smp_product_chain_kept (051) without it and drops
--      idx_smp_product_chain_visible (050), which only the 050 views used;
--   4. redefines trg_client_pricing_dirty_mapping (054), whose UPDATE OF list
--      named it;
--   5. drops the column, without CASCADE: it fails if anything still uses it,
--      instead of dropping that silently (a CASCADE would drop the trigger).
--
-- Run it AFTER deploying the code that neither reads nor writes keep_history:
-- the code before F7.2 writes it on every pause and would fail. No runs in
-- progress: dropping the column locks supermarket_products for a moment.
-- Needs 052, 054 and 055. No snapshot changes.
-- Rollback: migrations/rollback/056_drop_keep_history.down.sql, with the
-- column values saved in step 1. Drop supermarket_products_keep_history_056
-- once nobody will roll this back. Idempotent: safe to re-run.
-- =============================================================================

-- 1. What the rollback needs, and the reason of what is still unclassified.
CREATE TABLE IF NOT EXISTS supermarket_products_keep_history_056 (
  id          uuid    PRIMARY KEY,
  -- true when this migration set its pause_reason to operativa.
  backfilled  boolean NOT NULL DEFAULT false
);

COMMENT ON TABLE supermarket_products_keep_history_056 IS
  'Rollback data of migration 056: the mappings that had keep_history = true. Drop it once 056 is settled.';

ALTER TABLE supermarket_products_keep_history_056 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON supermarket_products_keep_history_056 FROM anon, authenticated;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'supermarket_products' AND column_name = 'keep_history'
  ) THEN
    INSERT INTO supermarket_products_keep_history_056 (id, backfilled)
    SELECT id, (NOT is_active AND pause_reason IS NULL)
    FROM supermarket_products
    WHERE keep_history
    ON CONFLICT (id) DO NOTHING;

    UPDATE supermarket_products
    SET pause_reason = 'operativa'
    WHERE is_active = false
      AND keep_history
      AND pause_reason IS NULL;
  END IF;
END $$;

-- 2. The views of 052 without keep_history.
CREATE OR REPLACE VIEW client_base_all AS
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
  COALESCE(ps.page_url, sp.external_url)            AS "URL",
  LEAST(
    ps.price,
    COALESCE(ps.offer_price_1, ps.price),
    COALESCE(ps.offer_price_2, ps.price)
  )                                                 AS "Precio_MasBajo",
  CASE WHEN s.canal LIKE 'SPM%' THEN pt_spm.edp END AS "PRECIO_TGT_SPM",
  CASE WHEN s.canal LIKE 'MAY%' AND s.canal <> 'MAY REGIONAL' THEN pt_may.edp END AS "PRECIO_TGT_WHS",
  CASE WHEN s.canal = 'MAY REGIONAL' THEN pt_may_reg.edp END AS "PRECIO_TGT_WHS_REG",
  NULL::numeric                                     AS "IDX_VS_COMPETENCIA",
  NULL::numeric                                     AS "PRECIO_PRODUCTO_EN_CATEGORIA",
  CASE
    WHEN sp.external_id LIKE 'instore-%' THEN 'Local'
    WHEN sp.external_id LIKE 'revista-%' THEN 'Folleto'
    ELSE 'Web'
  END                                               AS "Fuente",
  (m.motivo IS NULL)                                AS visible,
  m.motivo                                          AS motivo
FROM price_snapshots ps
JOIN supermarket_products sp ON sp.id = ps.supermarket_product_id
JOIN products p              ON p.id  = sp.product_id
JOIN supermarkets s          ON s.id  = sp.supermarket_id
LEFT JOIN scrape_runs r      ON r.id  = ps.scrape_run_id
LEFT JOIN price_targets pt_spm     ON pt_spm.ean     = p.ean AND pt_spm.canal     = 'SPM'
LEFT JOIN price_targets pt_may     ON pt_may.ean     = p.ean AND pt_may.canal     = 'MAY'
LEFT JOIN price_targets pt_may_reg ON pt_may_reg.ean = p.ean AND pt_may_reg.canal = 'MAY REG'
-- Why the row is hidden before the one-row rule, NULL if it is not. The pause
-- is only read on a paused mapping.
CROSS JOIN LATERAL (
  SELECT CASE
    WHEN r.id IS NOT NULL AND r.review_status <> 'published' THEN 'sin_publicar'
    WHEN ps.status = 'scrape_failed' THEN 'falla_lectura'
    WHEN NOT s.is_active THEN 'cadena_inactiva'
    WHEN COALESCE(p.ean, '') = '' THEN 'sin_ean'
    WHEN p.ean NOT IN (SELECT ean FROM catalog_base_eans UNION ALL SELECT ean FROM catalog_extra_eans)
      THEN 'fuera_de_catalogo'
    WHEN sp.is_active THEN NULL
    WHEN sp.pause_reason = 'operativa' THEN NULL
    WHEN sp.pause_reason IS NOT NULL THEN 'pausa_' || sp.pause_reason
    ELSE 'pausa_sin_motivo'
  END AS motivo
) e
LEFT JOIN snapshot_day_counts dc   ON e.motivo IS NULL
                                  AND dc.product_id     = sp.product_id
                                  AND dc.supermarket_id = sp.supermarket_id
                                  AND dc.day            = ps.scraped_at::date
                                  AND dc.n > 1
-- R2: one row per product, chain, day, zone and source. Only looked up for
-- rows that are not hidden already, on days with more than one snapshot (dc).
LEFT JOIN LATERAL (
    SELECT 1 AS hit
    FROM supermarket_products sp2
    JOIN price_snapshots o   ON o.supermarket_product_id = sp2.id
    LEFT JOIN scrape_runs r2 ON r2.id = o.scrape_run_id
    WHERE dc.product_id IS NOT NULL
      AND sp2.product_id     = sp.product_id
      AND sp2.supermarket_id = sp.supermarket_id
      -- A mapping the client sees: active, or paused as operativa.
      AND (sp2.is_active OR sp2.pause_reason = 'operativa')
      AND o.scraped_at >= ps.scraped_at::date::timestamptz
      AND o.scraped_at <  (ps.scraped_at::date + 1)::timestamptz
      AND o.id <> ps.id
      AND o.status <> 'scrape_failed'
      AND (r2.id IS NULL OR r2.review_status = 'published')
      -- Same source: web, flyer and in-store rows of a day no longer hide
      -- each other (decision 7 of plan 3).
      AND (CASE WHEN sp2.external_id LIKE 'instore-%' THEN 1
                WHEN sp2.external_id LIKE 'revista-%' THEN 2 ELSE 3 END)
        = (CASE WHEN sp.external_id LIKE 'instore-%' THEN 1
                WHEN sp.external_id LIKE 'revista-%' THEN 2 ELSE 3 END)
      AND (
        -- A real visit beats the copies of an earlier visit that day, whatever
        -- the zone (migration 041).
        ((sp2.external_id LIKE 'instore-%' AND COALESCE(o.raw_data->>'source', '') = 'instore')
          AND NOT (sp.external_id LIKE 'instore-%' AND COALESCE(ps.raw_data->>'source', '') = 'instore'))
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
CROSS JOIN LATERAL (
  SELECT COALESCE(e.motivo, CASE WHEN beaten.hit IS NOT NULL THEN 'repetida' END) AS motivo
) m;

CREATE OR REPLACE VIEW client_base_all_preview AS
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
  COALESCE(ps.page_url, sp.external_url)            AS "URL",
  LEAST(
    ps.price,
    COALESCE(ps.offer_price_1, ps.price),
    COALESCE(ps.offer_price_2, ps.price)
  )                                                 AS "Precio_MasBajo",
  CASE WHEN s.canal LIKE 'SPM%' THEN pt_spm.edp END AS "PRECIO_TGT_SPM",
  CASE WHEN s.canal LIKE 'MAY%' AND s.canal <> 'MAY REGIONAL' THEN pt_may.edp END AS "PRECIO_TGT_WHS",
  CASE WHEN s.canal = 'MAY REGIONAL' THEN pt_may_reg.edp END AS "PRECIO_TGT_WHS_REG",
  NULL::numeric                                     AS "IDX_VS_COMPETENCIA",
  NULL::numeric                                     AS "PRECIO_PRODUCTO_EN_CATEGORIA",
  CASE
    WHEN sp.external_id LIKE 'instore-%' THEN 'Local'
    WHEN sp.external_id LIKE 'revista-%' THEN 'Folleto'
    ELSE 'Web'
  END                                               AS "Fuente",
  (m.motivo IS NULL)                                AS visible,
  m.motivo                                          AS motivo
FROM price_snapshots ps
JOIN supermarket_products sp ON sp.id = ps.supermarket_product_id
JOIN products p              ON p.id  = sp.product_id
JOIN supermarkets s          ON s.id  = sp.supermarket_id
LEFT JOIN price_targets pt_spm     ON pt_spm.ean     = p.ean AND pt_spm.canal     = 'SPM'
LEFT JOIN price_targets pt_may     ON pt_may.ean     = p.ean AND pt_may.canal     = 'MAY'
LEFT JOIN price_targets pt_may_reg ON pt_may_reg.ean = p.ean AND pt_may_reg.canal = 'MAY REG'
-- Why the row is hidden before the one-row rule, NULL if it is not. The pause
-- is only read on a paused mapping.
CROSS JOIN LATERAL (
  SELECT CASE
    WHEN ps.status = 'scrape_failed' THEN 'falla_lectura'
    WHEN NOT s.is_active THEN 'cadena_inactiva'
    WHEN COALESCE(p.ean, '') = '' THEN 'sin_ean'
    WHEN p.ean NOT IN (SELECT ean FROM catalog_base_eans UNION ALL SELECT ean FROM catalog_extra_eans)
      THEN 'fuera_de_catalogo'
    WHEN sp.is_active THEN NULL
    WHEN sp.pause_reason = 'operativa' THEN NULL
    WHEN sp.pause_reason IS NOT NULL THEN 'pausa_' || sp.pause_reason
    ELSE 'pausa_sin_motivo'
  END AS motivo
) e
LEFT JOIN snapshot_day_counts dc   ON e.motivo IS NULL
                                  AND dc.product_id     = sp.product_id
                                  AND dc.supermarket_id = sp.supermarket_id
                                  AND dc.day            = ps.scraped_at::date
                                  AND dc.n > 1
-- R2: one row per product, chain, day, zone and source. Only looked up for
-- rows that are not hidden already, on days with more than one snapshot (dc).
LEFT JOIN LATERAL (
    SELECT 1 AS hit
    FROM supermarket_products sp2
    JOIN price_snapshots o   ON o.supermarket_product_id = sp2.id
    WHERE dc.product_id IS NOT NULL
      AND sp2.product_id     = sp.product_id
      AND sp2.supermarket_id = sp.supermarket_id
      -- A mapping the client sees: active, or paused as operativa.
      AND (sp2.is_active OR sp2.pause_reason = 'operativa')
      AND o.scraped_at >= ps.scraped_at::date::timestamptz
      AND o.scraped_at <  (ps.scraped_at::date + 1)::timestamptz
      AND o.id <> ps.id
      AND o.status <> 'scrape_failed'
      -- Same source: web, flyer and in-store rows of a day no longer hide
      -- each other (decision 7 of plan 3).
      AND (CASE WHEN sp2.external_id LIKE 'instore-%' THEN 1
                WHEN sp2.external_id LIKE 'revista-%' THEN 2 ELSE 3 END)
        = (CASE WHEN sp.external_id LIKE 'instore-%' THEN 1
                WHEN sp.external_id LIKE 'revista-%' THEN 2 ELSE 3 END)
      AND (
        -- A real visit beats the copies of an earlier visit that day, whatever
        -- the zone (migration 041).
        ((sp2.external_id LIKE 'instore-%' AND COALESCE(o.raw_data->>'source', '') = 'instore')
          AND NOT (sp.external_id LIKE 'instore-%' AND COALESCE(ps.raw_data->>'source', '') = 'instore'))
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
CROSS JOIN LATERAL (
  SELECT COALESCE(e.motivo, CASE WHEN beaten.hit IS NOT NULL THEN 'repetida' END) AS motivo
) m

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
  NULL::numeric                                     AS "PRECIO_PRODUCTO_EN_CATEGORIA",
  'Local'::text                                     AS "Fuente",
  (m.motivo IS NULL)                                AS visible,
  m.motivo                                          AS motivo
FROM instore_price_entries e
JOIN supermarkets s        ON s.id = e.supermarket_id
LEFT JOIN instore_visits v ON v.id = e.visit_id
LEFT JOIN products p       ON p.id = e.product_id
LEFT JOIN price_targets pt_spm     ON pt_spm.ean     = COALESCE(p.ean, e.ean) AND pt_spm.canal     = 'SPM'
LEFT JOIN price_targets pt_may     ON pt_may.ean     = COALESCE(p.ean, e.ean) AND pt_may.canal     = 'MAY'
LEFT JOIN price_targets pt_may_reg ON pt_may_reg.ean = COALESCE(p.ean, e.ean) AND pt_may_reg.canal = 'MAY REG'
CROSS JOIN LATERAL (
  SELECT CASE
    WHEN NOT s.is_active THEN 'cadena_inactiva'
    WHEN COALESCE(p.ean, e.ean, '') = '' THEN 'sin_ean'
    WHEN COALESCE(p.ean, e.ean) NOT IN (SELECT ean FROM catalog_base_eans UNION ALL SELECT ean FROM catalog_extra_eans)
      THEN 'fuera_de_catalogo'
  END AS motivo
) m
WHERE e.review_status = 'pending';

-- Only the API (service role) reads them: they carry rows the client must not
-- see, with the reason why.
REVOKE ALL ON client_base_all, client_base_all_preview FROM anon, authenticated;

-- 3. The one-row check of client_base_all looks up the other mappings of the
-- product in the chain that the client sees.
DROP INDEX IF EXISTS idx_smp_product_chain_kept;
CREATE INDEX idx_smp_product_chain_kept
  ON supermarket_products (product_id, supermarket_id)
  WHERE is_active OR pause_reason = 'operativa';

DROP INDEX IF EXISTS idx_smp_product_chain_visible;

-- 4. The days of a mapping paused, resumed, classified or moved (054).
DROP TRIGGER IF EXISTS trg_client_pricing_dirty_mapping ON supermarket_products;
CREATE TRIGGER trg_client_pricing_dirty_mapping
  AFTER UPDATE OF is_active, pause_reason, product_id, supermarket_id, external_id, external_url
  ON supermarket_products
  FOR EACH ROW WHEN (
    OLD.is_active      IS DISTINCT FROM NEW.is_active
    OR OLD.pause_reason   IS DISTINCT FROM NEW.pause_reason
    OR OLD.product_id     IS DISTINCT FROM NEW.product_id
    OR OLD.supermarket_id IS DISTINCT FROM NEW.supermarket_id
    OR OLD.external_id    IS DISTINCT FROM NEW.external_id
    OR OLD.external_url   IS DISTINCT FROM NEW.external_url)
  EXECUTE FUNCTION client_pricing_dirty_mapping();

-- 5. Nothing reads it any more. No CASCADE.
ALTER TABLE supermarket_products DROP COLUMN IF EXISTS keep_history;
