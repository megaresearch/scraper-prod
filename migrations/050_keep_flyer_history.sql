-- =============================================================================
-- A flyer product keeps its history when the next flyer replaces it.
--
-- When a new issue of a flyer series arrives, the products that are not in it
-- are paused (supermarket_products.is_active = false). The client views hide a
-- paused mapping with its whole history, so every price those products had in
-- earlier flyers disappeared from the client's base (client mail of
-- 29/12/2026: Vital "3 unidades", Makro offers).
--
-- supermarket_products.keep_history tells the two pauses apart:
--   - false (default): paused because it was wrong or unwanted. Hidden with its
--     history, as since migration 008.
--   - true: paused because its flyer ended. Its past rows stay in the views.
-- It only matters while the mapping is paused. src/revistas/approve.ts sets it
-- when it pauses a flyer mapping; pausing by hand from the API clears it.
--
-- The one-row rule (041, 048) looks at the same mappings the views show, so a
-- row that comes back still gives way to an in-store row of its day.
--
-- Backfill: paused flyer mappings with an approved item on a magazine that was
-- not switched off, all of whose switched-on magazines were superseded. A
-- mapping paused while still on a current magazine was paused by hand: it
-- stays hidden.
--
-- Run BEFORE deploying the code that writes keep_history. Same columns as 049,
-- so CREATE OR REPLACE keeps grants and dependents. No snapshot changes.
-- Rollback: migrations/rollback/050_keep_flyer_history.down.sql (deploy the
-- previous code first). Idempotent: safe to re-run.
-- =============================================================================

ALTER TABLE supermarket_products
  ADD COLUMN IF NOT EXISTS keep_history boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN supermarket_products.keep_history IS
  'Only read while is_active = false: true keeps the mapping''s past rows in the client views (its flyer ended), false hides them (it was wrong or unwanted).';

-- The one-row check looks up the other visible mappings of the product.
CREATE INDEX IF NOT EXISTS idx_smp_product_chain_visible
  ON supermarket_products (product_id, supermarket_id)
  WHERE is_active OR keep_history;

UPDATE supermarket_products sp
SET keep_history = true
WHERE sp.is_active = false
  AND sp.keep_history = false
  AND sp.external_id LIKE 'revista-%'
  AND EXISTS (
    SELECT 1
    FROM revista_review_items i
    JOIN revista_magazines m ON m.id = i.magazine_id
    WHERE i.resulting_supermarket_product_id = sp.id
      AND i.status = 'approved'
      AND m.carry_active)
  AND NOT EXISTS (
    SELECT 1
    FROM revista_review_items i
    JOIN revista_magazines m ON m.id = i.magazine_id
    WHERE i.resulting_supermarket_product_id = sp.id
      AND i.status = 'approved'
      AND m.carry_active
      AND m.superseded_by IS NULL);

CREATE OR REPLACE VIEW client_base AS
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
      AND (sp2.is_active OR sp2.keep_history)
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
          -- A copied in-store row never beats a web or flyer row: it loses to them
          -- above (migration 048). Without this the two hid each other.
          AND NOT (sp2.external_id LIKE 'instore-%'
                   AND COALESCE(o.raw_data->>'source', '') = 'instore-carry-forward'
                   AND sp.external_id NOT LIKE 'instore-%')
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
  AND (sp.is_active OR sp.keep_history)
  AND COALESCE(p.ean, '') <> ''
  -- Only the listing (migration 043): the base listing and the EANs added by hand.
  AND p.ean IN (SELECT ean FROM catalog_base_eans UNION ALL SELECT ean FROM catalog_extra_eans)
  -- One row per product, chain, day and zone (migration 041).
  AND beaten.hit IS NULL;

CREATE OR REPLACE VIEW client_base_preview AS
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
      AND (sp2.is_active OR sp2.keep_history)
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
          -- A copied in-store row never beats a web or flyer row: it loses to them
          -- above (migration 048). Without this the two hid each other.
          AND NOT (sp2.external_id LIKE 'instore-%'
                   AND COALESCE(o.raw_data->>'source', '') = 'instore-carry-forward'
                   AND sp.external_id NOT LIKE 'instore-%')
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
  AND (sp.is_active OR sp.keep_history)
  AND COALESCE(p.ean, '') <> ''
  -- Only the listing (migration 043): the base listing and the EANs added by hand.
  AND p.ean IN (SELECT ean FROM catalog_base_eans UNION ALL SELECT ean FROM catalog_extra_eans)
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
  AND COALESCE(p.ean, e.ean, '') <> ''
  -- Only the listing (migration 043): the base listing and the EANs added by hand.
  AND COALESCE(p.ean, e.ean) IN (SELECT ean FROM catalog_base_eans UNION ALL SELECT ean FROM catalog_extra_eans);
