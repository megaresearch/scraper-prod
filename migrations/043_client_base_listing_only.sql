-- =============================================================================
-- The client views keep only the products of the listing (#8, decision 5).
--
-- Until now every product with an EAN reached the client, in the listing or
-- not (Vanish Multiuso 650 at ChangoMás came out with the chain's category).
-- Decided: products outside the listing leave the client base; the team keeps
-- seeing them (monitor rule "Fuera del listado"). The listing is the base
-- listing of src/shared/taxonomy.ts plus the EANs added by hand
-- (catalog_extra_eans), which count as listing.
--
-- The base listing lives in code, so it is copied to catalog_base_eans: seeded
-- here with the 213 EANs of taxonomy.ts at the time of writing, and kept in step
-- by the API at startup (src/shared/catalogBaseSync.ts), so a listing change
-- reaches the view with the next deploy.
--
-- Tell the client which products stop appearing BEFORE applying it (plan 6.1).
-- Built on 041 (one row per product, chain, day and zone).
-- Rollback: migrations/rollback/043_client_base_listing_only.down.sql (the 041
-- views, then the table). No snapshot changes. Idempotent: safe to re-run.
-- =============================================================================

CREATE TABLE IF NOT EXISTS catalog_base_eans (
  ean       text        PRIMARY KEY,
  synced_at timestamptz NOT NULL DEFAULT now()
);

-- Only the API (service role) and the views, which run as their owner, read or
-- write it: with no policy, the anon and authenticated roles see nothing.
ALTER TABLE catalog_base_eans ENABLE ROW LEVEL SECURITY;

INSERT INTO catalog_base_eans (ean) VALUES
  ('7702626214825'), ('7702626214832'), ('7790117000071'), ('7790117000231'), ('7790117061836'), ('7790117061843'),
  ('7790117061850'), ('7790132009158'), ('7790132072206'), ('7790132098459'), ('7790520009494'), ('7790520010445'),
  ('7790520025395'), ('7790520025401'), ('7790520025869'), ('7790520028655'), ('7790520028662'), ('7790520028679'),
  ('7790520028730'), ('7790520028792'), ('7790520028938'), ('7790520028952'), ('7790520031020'), ('7790520031044'),
  ('7790520995162'), ('7790520995186'), ('7790520995209'), ('7790520995216'), ('7790520995285'), ('7790520995308'),
  ('7790520996145'), ('7790520996381'), ('7790520996428'), ('7790520996466'), ('7790520996473'), ('7790520997654'),
  ('7790520998880'), ('7791130001748'), ('7791130002240'), ('7791130002752'), ('7791130002776'), ('7791130683524'),
  ('7791130683661'), ('7791130683753'), ('7791130683760'), ('7791130683784'), ('7791130683845'), ('7791130683852'),
  ('7791130962025'), ('7791130963299'), ('7791274198762'), ('7791274200434'), ('7791290647176'), ('7791290794160'),
  ('7791290794955'), ('7791290794962'), ('7791290795570'), ('7791290795587'), ('7791290795594'), ('7791290795600'),
  ('7791290795648'), ('7791290795655'), ('7791290795778'), ('7791290795785'), ('7791905002512'), ('7791905002529'),
  ('7791905003663'), ('7791905023203'), ('7791905023227'), ('7791905023784'), ('7791905024057'), ('7791905024064'),
  ('7791905024248'), ('7791905024927'), ('7792389000322'), ('7792389001510'), ('7793253000349'), ('7793253000363'),
  ('7793253000370'), ('7793253000509'), ('7793253000516'), ('7793253000905'), ('7793253000912'), ('7793253000929'),
  ('7793253001162'), ('7793253001186'), ('7793253001605'), ('7793253002527'), ('7793253002565'), ('7793253002589'),
  ('7793253003234'), ('7793253003241'), ('7793253003258'), ('7793253003265'), ('7793253003272'), ('7793253003418'),
  ('7793253003425'), ('7793253003500'), ('7793253003517'), ('7793253003524'), ('7793253003548'), ('7793253003555'),
  ('7793253003562'), ('7793253003579'), ('7793253003586'), ('7793253003715'), ('7793253003722'), ('7793253003739'),
  ('7793253003746'), ('7793253003753'), ('7793253003760'), ('7793253003777'), ('7793253003784'), ('7793253003791'),
  ('7793253003807'), ('7793253003838'), ('7793253003869'), ('7793253003876'), ('7793253003913'), ('7793253004231'),
  ('7793253004255'), ('7793253004361'), ('7793253004699'), ('7793253004705'), ('7793253004712'), ('7793253004729'),
  ('7793253004736'), ('7793253004743'), ('7793253004750'), ('7793253004774'), ('7793253004781'), ('7793253005054'),
  ('7793253005061'), ('7793253005122'), ('7793253005146'), ('7793253005153'), ('7793253005221'), ('7793253005238'),
  ('7793253005276'), ('7793253005283'), ('7793253005290'), ('7793253005306'), ('7793253005313'), ('7793253005467'),
  ('7793253005474'), ('7793253005481'), ('7793253005498'), ('7793253005726'), ('7793253005856'), ('7793253005863'),
  ('7793253006709'), ('7793253006716'), ('7793253006792'), ('7793253006808'), ('7793253006822'), ('7793253007065'),
  ('7793253007072'), ('7793253007089'), ('7793253007096'), ('7793253007102'), ('7793253007119'), ('7793253007126'),
  ('7793253007133'), ('7793253007140'), ('7793253007249'), ('7793253007379'), ('7793253007386'), ('7793253007409'),
  ('7793253007416'), ('7793253007591'), ('7793253007607'), ('7793253007614'), ('7793253007621'), ('7793253007638'),
  ('7793253007645'), ('7793253038106'), ('7793253038526'), ('7793253092276'), ('7793253098773'), ('7793253170622'),
  ('7793253174200'), ('7793253300081'), ('7793253385712'), ('7793253386160'), ('7793253400163'), ('7793253401030'),
  ('7793699000675'), ('7794321550209'), ('7794321550216'), ('7794440002399'), ('7794440003303'), ('7794440003310'),
  ('7794440003341'), ('7794440005109'), ('7794440045426'), ('7794440045433'), ('7794440101702'), ('7794440994205'),
  ('7794440994212'), ('7797470130162'), ('7798023697415'), ('7798125150139'), ('7798125150238'), ('7798131250045'),
  ('7798131250052'), ('7798184680080'), ('7798270245445'), ('7798270247142'), ('7799044030991'), ('7891035000683'),
  ('7891035000690'), ('8480017163226'), ('8480017252869')
ON CONFLICT (ean) DO NOTHING;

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
  -- Only the listing (migration 043): the base listing and the EANs added by hand.
  AND p.ean IN (SELECT ean FROM catalog_base_eans UNION ALL SELECT ean FROM catalog_extra_eans)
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
