-- =============================================================================
-- Test of client_base and client_base_preview after migration 055: they are
-- the visible rows of client_base_all and client_base_all_preview.
--
-- Builds a test chain with one case per rule (the cases of
-- 052_client_base_all.test.sql that do not need keep_history, so it also runs
-- after 056), checks which rows each view shows, and rolls everything back:
-- it leaves nothing behind. Run it on a local copy of the database after 055,
-- never in production:
--
--   psql -X -v ON_ERROR_STOP=1 -f migrations/tests/055_client_base.test.sql
--   (price-scope-docker: make migrar ARCHIVO=.../055_client_base.test.sql)
--
-- It fails with the list of rows that did not give what was expected.
-- =============================================================================

BEGIN;

INSERT INTO supermarkets (id, name, is_active, provincia, zona, canal, cadena_display_name) VALUES
  ('zz-test', 'ZZ Test', true,  'Buenos Aires', 'AMBA', 'MAY', 'ZZ TEST'),
  ('zz-off',  'ZZ Off',  false, 'Buenos Aires', 'AMBA', 'MAY', 'ZZ OFF');

INSERT INTO catalog_base_eans (ean)
SELECT '99000000000' || lpad(n::text, 2, '0') FROM generate_series(1, 12) n;

-- One product per case; products 11 and 12 are out of the listing.
INSERT INTO products (id, name, ean)
SELECT ('00000000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid,
       'Producto de prueba ' || n,
       CASE WHEN n IN (11, 12) THEN '98000000000' || lpad(n::text, 2, '0')
            ELSE '99000000000' || lpad(n::text, 2, '0') END
FROM generate_series(1, 13) n;

INSERT INTO scrape_runs (id, review_status) VALUES
  ('00000000-0000-4000-8000-00000000a001', 'published'),
  ('00000000-0000-4000-8000-00000000a002', 'pending_review');

-- (mapping id, product, chain, external_id, is_active, pause_reason)
INSERT INTO supermarket_products (id, product_id, supermarket_id, external_id, is_active, pause_reason)
SELECT m.id::uuid, ('00000000-0000-4000-8000-0000000000' || m.p)::uuid, m.chain, m.ext, m.act, m.reason
FROM (VALUES
  ('00000000-0000-4000-8000-00000000b011', '01', 'zz-test', 'revista-zz-1',  true,  NULL),
  ('00000000-0000-4000-8000-00000000b012', '01', 'zz-test', 'instore-zz-1',  true,  NULL),
  ('00000000-0000-4000-8000-00000000b021', '02', 'zz-test', 'zz-web-2',      true,  NULL),
  ('00000000-0000-4000-8000-00000000b022', '02', 'zz-test', 'instore-zz-2',  true,  NULL),
  ('00000000-0000-4000-8000-00000000b031', '03', 'zz-test', 'zz-web-3a',     true,  NULL),
  ('00000000-0000-4000-8000-00000000b032', '03', 'zz-test', 'zz-web-3b',     true,  NULL),
  ('00000000-0000-4000-8000-00000000b041', '04', 'zz-test', 'instore-zz-4',  true,  NULL),
  ('00000000-0000-4000-8000-00000000b042', '04', 'zz-test', 'zz-web-4',      true,  NULL),
  ('00000000-0000-4000-8000-00000000b051', '05', 'zz-test', 'zz-web-5',      false, 'operativa'),
  ('00000000-0000-4000-8000-00000000b071', '07', 'zz-test', 'zz-web-7',      false, 'fuera_de_catalogo'),
  ('00000000-0000-4000-8000-00000000b081', '08', 'zz-test', 'zz-web-8',      false, 'mapeo_incorrecto'),
  ('00000000-0000-4000-8000-00000000b091', '09', 'zz-test', 'zz-web-9',      false, NULL),
  ('00000000-0000-4000-8000-00000000b101', '10', 'zz-test', 'zz-web-10a',    true,  NULL),
  ('00000000-0000-4000-8000-00000000b102', '10', 'zz-test', 'zz-web-10b',    false, 'mapeo_incorrecto'),
  ('00000000-0000-4000-8000-00000000b111', '11', 'zz-test', 'zz-web-11',     true,  NULL),
  ('00000000-0000-4000-8000-00000000b121', '12', 'zz-test', 'zz-web-12',     true,  NULL),
  ('00000000-0000-4000-8000-00000000b131', '13', 'zz-off',  'zz-web-13',     true,  NULL)
) AS m(id, p, chain, ext, act, reason);

-- (case label, mapping, run, time on 2026-01-15 UTC, status, raw_data source, localidad)
INSERT INTO price_snapshots (supermarket_product_id, scrape_run_id, scraped_at, status, price, in_stock, tier_used, raw_data)
SELECT s.mp::uuid, CASE s.run WHEN 'pub' THEN '00000000-0000-4000-8000-00000000a001'::uuid
                              WHEN 'pend' THEN '00000000-0000-4000-8000-00000000a002'::uuid END,
       ('2026-01-15 ' || s.at || '+00')::timestamptz, s.status,
       CASE WHEN s.status = 'ok' THEN 100 END, s.status = 'ok', 'test',
       jsonb_strip_nulls(jsonb_build_object('t', s.label, 'source', s.src, 'localidad', s.loc))
FROM (VALUES
  ('1-folleto',          '00000000-0000-4000-8000-00000000b011', NULL,  '10:00', 'ok', 'revista', NULL),
  ('1-local',            '00000000-0000-4000-8000-00000000b012', NULL,  '11:00', 'ok', 'instore', 'Sucursal X'),
  ('2-web',              '00000000-0000-4000-8000-00000000b021', 'pub', '09:00', 'ok', NULL,      NULL),
  ('2-local',            '00000000-0000-4000-8000-00000000b022', NULL,  '12:00', 'ok', 'instore', 'Sucursal X'),
  ('3-web-a',            '00000000-0000-4000-8000-00000000b031', 'pub', '09:00', 'ok', NULL,      NULL),
  ('3-web-b',            '00000000-0000-4000-8000-00000000b032', 'pub', '10:00', 'ok', NULL,      NULL),
  ('4-copia',            '00000000-0000-4000-8000-00000000b041', NULL,  '08:00', 'ok', 'instore-carry-forward', 'Sucursal Y'),
  ('4-visita',           '00000000-0000-4000-8000-00000000b041', NULL,  '07:00', 'ok', 'instore', 'Sucursal X'),
  ('4-web',              '00000000-0000-4000-8000-00000000b042', 'pub', '09:00', 'ok', NULL,      NULL),
  ('5-operativa',        '00000000-0000-4000-8000-00000000b051', 'pub', '09:00', 'ok', NULL,      NULL),
  ('7-pausa-catalogo',   '00000000-0000-4000-8000-00000000b071', 'pub', '09:00', 'ok', NULL,      NULL),
  ('8-pausa-incorrecto', '00000000-0000-4000-8000-00000000b081', 'pub', '09:00', 'ok', NULL,      NULL),
  ('9-sin-motivo',       '00000000-0000-4000-8000-00000000b091', 'pub', '09:00', 'ok', NULL,      NULL),
  ('10-visible',         '00000000-0000-4000-8000-00000000b101', 'pub', '09:00', 'ok', NULL,      NULL),
  ('10-oculta',          '00000000-0000-4000-8000-00000000b102', 'pub', '10:00', 'ok', NULL,      NULL),
  ('11-fuera',           '00000000-0000-4000-8000-00000000b111', 'pub', '09:00', 'ok', NULL,      NULL),
  ('12-fuera-falla',     '00000000-0000-4000-8000-00000000b121', 'pub', '09:00', 'scrape_failed', 'operator_flag', NULL),
  ('3-falla',            '00000000-0000-4000-8000-00000000b031', 'pub', '11:00', 'scrape_failed', 'operator_flag', NULL),
  ('3-sin-publicar',     '00000000-0000-4000-8000-00000000b032', 'pend','12:00', 'ok', NULL,      NULL),
  ('13-cadena-apagada',  '00000000-0000-4000-8000-00000000b131', 'pub', '09:00', 'ok', NULL,      NULL)
) AS s(label, mp, run, at, status, src, loc);

-- Pending in-store entries: only the preview has them, and only in the listing.
INSERT INTO instore_price_entries (supermarket_id, ean, product_id, price, entered_by, created_at, product_name)
VALUES
  ('zz-test', '9900000000002', '00000000-0000-4000-8000-000000000002', 120, 'test', '2026-01-15 13:00+00', 'pendiente-2'),
  ('zz-test', '9800000000011', '00000000-0000-4000-8000-000000000011', 130, 'test', '2026-01-15 13:00+00', 'pendiente-fuera');

DO $$
DECLARE
  got text;
BEGIN
  -- client_base: one row per product, chain, day, zone and source (R2) and the
  -- operativa pause (R3); everything else hidden.
  SELECT string_agg(label, ', ' ORDER BY label COLLATE "C") INTO got
  FROM (
    SELECT ps.raw_data->>'t' AS label
    FROM client_base cb JOIN price_snapshots ps ON ps.id = cb."ID"
    WHERE ps.raw_data ? 't' AND ps.scraped_at >= '2026-01-15' AND ps.scraped_at < '2026-01-16'
  ) x;
  IF got IS DISTINCT FROM '1-folleto, 1-local, 10-visible, 2-local, 2-web, 3-web-b, 4-visita, 4-web, 5-operativa' THEN
    RAISE EXCEPTION 'client_base muestra: %', got;
  END IF;

  -- client_base_preview: no publish gate (3-sin-publicar beats 3-web-b), plus
  -- the pending entry in the listing.
  SELECT string_agg(label, ', ' ORDER BY label COLLATE "C") INTO got
  FROM (
    SELECT COALESCE(ps.raw_data->>'t', cb."Desc_Sku_Sitio") AS label
    FROM client_base_preview cb
    LEFT JOIN price_snapshots ps ON ps.id = cb."ID"
    WHERE cb."Cadena" = 'ZZ TEST' AND cb."Fecha_Relevamiento" = '2026-01-15'
  ) x;
  IF got IS DISTINCT FROM '1-folleto, 1-local, 10-visible, 2-local, 2-web, 3-sin-publicar, 4-visita, 4-web, 5-operativa, Producto de prueba 2' THEN
    RAISE EXCEPTION 'client_base_preview muestra: %', got;
  END IF;

  -- Each one is exactly the visible part of its client_base_all view, column by column.
  SELECT count(*)::text INTO got FROM (
    (SELECT * FROM client_base WHERE "Cadena" IN ('ZZ TEST', 'ZZ OFF')
     EXCEPT ALL
     SELECT "ID", "Fecha_Creacion", "Fecha_Actualizacion", "Provincia", "Zona", "Mes", "Semana",
            "Fecha_Relevamiento", "Canal", "Cadena", "Categoria", "Subcategoria", "Fabricante",
            "Marca", "Formato", "Variedad", "Descripcion_para_Forms", "EAN", "Desc_Sku_Sitio",
            "Estado", "Precio_Regular", "Precio_c_Oferta_1", "Precio_c_Oferta_2", "Promocion_1",
            "Promocion_2", "Descuento_Unitario", "URL", "Precio_MasBajo", "PRECIO_TGT_SPM",
            "PRECIO_TGT_WHS", "PRECIO_TGT_WHS_REG", "IDX_VS_COMPETENCIA", "PRECIO_PRODUCTO_EN_CATEGORIA"
     FROM client_base_all WHERE visible AND "Cadena" IN ('ZZ TEST', 'ZZ OFF'))
    UNION ALL
    (SELECT "ID", "Fecha_Creacion", "Fecha_Actualizacion", "Provincia", "Zona", "Mes", "Semana",
            "Fecha_Relevamiento", "Canal", "Cadena", "Categoria", "Subcategoria", "Fabricante",
            "Marca", "Formato", "Variedad", "Descripcion_para_Forms", "EAN", "Desc_Sku_Sitio",
            "Estado", "Precio_Regular", "Precio_c_Oferta_1", "Precio_c_Oferta_2", "Promocion_1",
            "Promocion_2", "Descuento_Unitario", "URL", "Precio_MasBajo", "PRECIO_TGT_SPM",
            "PRECIO_TGT_WHS", "PRECIO_TGT_WHS_REG", "IDX_VS_COMPETENCIA", "PRECIO_PRODUCTO_EN_CATEGORIA"
     FROM client_base_all WHERE visible AND "Cadena" IN ('ZZ TEST', 'ZZ OFF')
     EXCEPT ALL
     SELECT * FROM client_base WHERE "Cadena" IN ('ZZ TEST', 'ZZ OFF'))
  ) d;
  IF got <> '0' THEN
    RAISE EXCEPTION 'client_base y lo visible de client_base_all difieren en % filas', got;
  END IF;

  SELECT count(*)::text INTO got FROM (
    (SELECT * FROM client_base_preview WHERE "Cadena" IN ('ZZ TEST', 'ZZ OFF')
     EXCEPT ALL
     SELECT "ID", "Fecha_Creacion", "Fecha_Actualizacion", "Provincia", "Zona", "Mes", "Semana",
            "Fecha_Relevamiento", "Canal", "Cadena", "Categoria", "Subcategoria", "Fabricante",
            "Marca", "Formato", "Variedad", "Descripcion_para_Forms", "EAN", "Desc_Sku_Sitio",
            "Estado", "Precio_Regular", "Precio_c_Oferta_1", "Precio_c_Oferta_2", "Promocion_1",
            "Promocion_2", "Descuento_Unitario", "URL", "Precio_MasBajo", "PRECIO_TGT_SPM",
            "PRECIO_TGT_WHS", "PRECIO_TGT_WHS_REG", "IDX_VS_COMPETENCIA", "PRECIO_PRODUCTO_EN_CATEGORIA"
     FROM client_base_all_preview WHERE visible AND "Cadena" IN ('ZZ TEST', 'ZZ OFF'))
    UNION ALL
    (SELECT "ID", "Fecha_Creacion", "Fecha_Actualizacion", "Provincia", "Zona", "Mes", "Semana",
            "Fecha_Relevamiento", "Canal", "Cadena", "Categoria", "Subcategoria", "Fabricante",
            "Marca", "Formato", "Variedad", "Descripcion_para_Forms", "EAN", "Desc_Sku_Sitio",
            "Estado", "Precio_Regular", "Precio_c_Oferta_1", "Precio_c_Oferta_2", "Promocion_1",
            "Promocion_2", "Descuento_Unitario", "URL", "Precio_MasBajo", "PRECIO_TGT_SPM",
            "PRECIO_TGT_WHS", "PRECIO_TGT_WHS_REG", "IDX_VS_COMPETENCIA", "PRECIO_PRODUCTO_EN_CATEGORIA"
     FROM client_base_all_preview WHERE visible AND "Cadena" IN ('ZZ TEST', 'ZZ OFF')
     EXCEPT ALL
     SELECT * FROM client_base_preview WHERE "Cadena" IN ('ZZ TEST', 'ZZ OFF'))
  ) d;
  IF got <> '0' THEN
    RAISE EXCEPTION 'client_base_preview y lo visible de client_base_all_preview difieren en % filas', got;
  END IF;

  RAISE NOTICE 'client_base y client_base_preview: 4 controles bien';
END $$;

ROLLBACK;
