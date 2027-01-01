-- =============================================================================
-- Test of client_base_all and client_base_all_preview (migration 052).
--
-- Builds a test chain with one case per rule, checks what the views say about
-- each row, and rolls everything back: it leaves nothing behind. Run it on a
-- local copy of the database after 051 and 052, never in production:
--
--   psql -X -v ON_ERROR_STOP=1 -f migrations/tests/052_client_base_all.test.sql
--   (price-scope-docker: make migrar ARCHIVO=.../052_client_base_all.test.sql)
--
-- It fails with the list of rows that did not give what was expected.
--
-- The check against client_base is the one of the 050 view: it is skipped
-- once client_base reads client_base_all (055; its test is
-- 055_client_base.test.sql). Cases 6 and 8b need keep_history, which 056 drops.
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

-- (mapping id, product, chain, external_id, is_active, keep_history, pause_reason)
INSERT INTO supermarket_products (id, product_id, supermarket_id, external_id, is_active, keep_history, pause_reason)
SELECT m.id::uuid, ('00000000-0000-4000-8000-0000000000' || m.p)::uuid, m.chain, m.ext, m.act, m.keep, m.reason
FROM (VALUES
  ('00000000-0000-4000-8000-00000000b011', '01', 'zz-test', 'revista-zz-1',  true,  false, NULL),
  ('00000000-0000-4000-8000-00000000b012', '01', 'zz-test', 'instore-zz-1',  true,  false, NULL),
  ('00000000-0000-4000-8000-00000000b021', '02', 'zz-test', 'zz-web-2',      true,  false, NULL),
  ('00000000-0000-4000-8000-00000000b022', '02', 'zz-test', 'instore-zz-2',  true,  false, NULL),
  ('00000000-0000-4000-8000-00000000b031', '03', 'zz-test', 'zz-web-3a',     true,  false, NULL),
  ('00000000-0000-4000-8000-00000000b032', '03', 'zz-test', 'zz-web-3b',     true,  false, NULL),
  ('00000000-0000-4000-8000-00000000b041', '04', 'zz-test', 'instore-zz-4',  true,  false, NULL),
  ('00000000-0000-4000-8000-00000000b042', '04', 'zz-test', 'zz-web-4',      true,  false, NULL),
  ('00000000-0000-4000-8000-00000000b051', '05', 'zz-test', 'zz-web-5',      false, false, 'operativa'),
  ('00000000-0000-4000-8000-00000000b061', '06', 'zz-test', 'zz-web-6',      false, true,  NULL),
  ('00000000-0000-4000-8000-00000000b071', '07', 'zz-test', 'zz-web-7',      false, false, 'fuera_de_catalogo'),
  ('00000000-0000-4000-8000-00000000b081', '08', 'zz-test', 'zz-web-8',      false, false, 'mapeo_incorrecto'),
  ('00000000-0000-4000-8000-00000000b082', '08', 'zz-test', 'zz-web-8b',     false, true,  'mapeo_incorrecto'),
  ('00000000-0000-4000-8000-00000000b091', '09', 'zz-test', 'zz-web-9',      false, false, NULL),
  ('00000000-0000-4000-8000-00000000b101', '10', 'zz-test', 'zz-web-10a',    true,  false, NULL),
  ('00000000-0000-4000-8000-00000000b102', '10', 'zz-test', 'zz-web-10b',    false, false, 'mapeo_incorrecto'),
  ('00000000-0000-4000-8000-00000000b111', '11', 'zz-test', 'zz-web-11',     true,  false, NULL),
  ('00000000-0000-4000-8000-00000000b121', '12', 'zz-test', 'zz-web-12',     true,  false, NULL),
  ('00000000-0000-4000-8000-00000000b131', '13', 'zz-off',  'zz-web-13',     true,  false, NULL)
) AS m(id, p, chain, ext, act, keep, reason);

-- (case label, mapping, run, time on 2026-01-15 UTC, status, raw_data source, localidad)
INSERT INTO price_snapshots (supermarket_product_id, scrape_run_id, scraped_at, status, price, in_stock, tier_used, raw_data)
SELECT s.mp::uuid, CASE s.run WHEN 'pub' THEN '00000000-0000-4000-8000-00000000a001'::uuid
                              WHEN 'pend' THEN '00000000-0000-4000-8000-00000000a002'::uuid END,
       ('2026-01-15 ' || s.at || '+00')::timestamptz, s.status,
       CASE WHEN s.status = 'ok' THEN 100 END, s.status = 'ok', 'test',
       jsonb_strip_nulls(jsonb_build_object('t', s.label, 'source', s.src, 'localidad', s.loc))
FROM (VALUES
  -- 1. Flyer and in-store the same day: two rows (R2).
  ('1-folleto',          '00000000-0000-4000-8000-00000000b011', NULL,  '10:00', 'ok', 'revista', NULL),
  ('1-local',            '00000000-0000-4000-8000-00000000b012', NULL,  '11:00', 'ok', 'instore', 'Sucursal X'),
  -- 2. Web and in-store the same day: two rows (R2).
  ('2-web',              '00000000-0000-4000-8000-00000000b021', 'pub', '09:00', 'ok', NULL,      NULL),
  ('2-local',            '00000000-0000-4000-8000-00000000b022', NULL,  '12:00', 'ok', 'instore', 'Sucursal X'),
  -- 3. Two web pages of the product: one row, the later one.
  ('3-web-a',            '00000000-0000-4000-8000-00000000b031', 'pub', '09:00', 'ok', NULL,      NULL),
  ('3-web-b',            '00000000-0000-4000-8000-00000000b032', 'pub', '10:00', 'ok', NULL,      NULL),
  -- 4. A copy of an earlier visit, the real visit (another zone) and the web
  --    row of that day: the visit beats its copy; the web row stays (D3).
  ('4-copia',            '00000000-0000-4000-8000-00000000b041', NULL,  '08:00', 'ok', 'instore-carry-forward', 'Sucursal Y'),
  ('4-visita',           '00000000-0000-4000-8000-00000000b041', NULL,  '07:00', 'ok', 'instore', 'Sucursal X'),
  ('4-web',              '00000000-0000-4000-8000-00000000b042', 'pub', '09:00', 'ok', NULL,      NULL),
  -- 5. and 6. Paused as operativa, or with keep_history: the history stays.
  ('5-operativa',        '00000000-0000-4000-8000-00000000b051', 'pub', '09:00', 'ok', NULL,      NULL),
  ('6-keep-history',     '00000000-0000-4000-8000-00000000b061', 'pub', '09:00', 'ok', NULL,      NULL),
  -- 7. and 8. Paused out of the listing or as the wrong product: hidden, even
  --    with keep_history.
  ('7-pausa-catalogo',   '00000000-0000-4000-8000-00000000b071', 'pub', '09:00', 'ok', NULL,      NULL),
  ('8-pausa-incorrecto', '00000000-0000-4000-8000-00000000b081', 'pub', '09:00', 'ok', NULL,      NULL),
  ('8-incorrecto-keep',  '00000000-0000-4000-8000-00000000b082', 'pub', '10:00', 'ok', NULL,      NULL),
  -- 9. Paused, not classified: hidden, as today.
  ('9-sin-motivo',       '00000000-0000-4000-8000-00000000b091', 'pub', '09:00', 'ok', NULL,      NULL),
  -- 10. A hidden mapping does not beat a visible one.
  ('10-visible',         '00000000-0000-4000-8000-00000000b101', 'pub', '09:00', 'ok', NULL,      NULL),
  ('10-oculta',          '00000000-0000-4000-8000-00000000b102', 'pub', '10:00', 'ok', NULL,      NULL),
  -- 11. EAN out of the listing, and a failed read of one in it.
  ('11-fuera',           '00000000-0000-4000-8000-00000000b111', 'pub', '09:00', 'ok', NULL,      NULL),
  ('12-fuera-falla',     '00000000-0000-4000-8000-00000000b121', 'pub', '09:00', 'scrape_failed', 'operator_flag', NULL),
  ('3-falla',            '00000000-0000-4000-8000-00000000b031', 'pub', '11:00', 'scrape_failed', 'operator_flag', NULL),
  -- 12. Run not published, and a switched-off chain.
  ('3-sin-publicar',     '00000000-0000-4000-8000-00000000b032', 'pend','12:00', 'ok', NULL,      NULL),
  ('13-cadena-apagada',  '00000000-0000-4000-8000-00000000b131', 'pub', '09:00', 'ok', NULL,      NULL)
) AS s(label, mp, run, at, status, src, loc);

CREATE TEMP TABLE expected (label text PRIMARY KEY, visible boolean, motivo text, fuente text, preview_visible boolean);
INSERT INTO expected VALUES
  ('1-folleto',          true,  NULL,                      'Folleto', true),
  ('1-local',            true,  NULL,                      'Local',   true),
  ('2-web',              true,  NULL,                      'Web',     true),
  ('2-local',            true,  NULL,                      'Local',   true),
  ('3-web-a',            false, 'repetida',                'Web',     false),
  ('3-web-b',            true,  NULL,                      'Web',     false),
  ('4-copia',            false, 'repetida',                'Local',   false),
  ('4-visita',           true,  NULL,                      'Local',   true),
  ('4-web',              true,  NULL,                      'Web',     true),
  ('5-operativa',        true,  NULL,                      'Web',     true),
  ('6-keep-history',     true,  NULL,                      'Web',     true),
  ('7-pausa-catalogo',   false, 'pausa_fuera_de_catalogo', 'Web',     false),
  ('8-pausa-incorrecto', false, 'pausa_mapeo_incorrecto',  'Web',     false),
  ('8-incorrecto-keep',  false, 'pausa_mapeo_incorrecto',  'Web',     false),
  ('9-sin-motivo',       false, 'pausa_sin_motivo',        'Web',     false),
  ('10-visible',         true,  NULL,                      'Web',     true),
  ('10-oculta',          false, 'pausa_mapeo_incorrecto',  'Web',     false),
  ('11-fuera',           false, 'fuera_de_catalogo',       'Web',     false),
  ('12-fuera-falla',     false, 'falla_lectura',           'Web',     false),
  ('3-falla',            false, 'falla_lectura',           'Web',     false),
  -- The preview has no publish gate: the unpublished row is the latest web row.
  ('3-sin-publicar',     false, 'sin_publicar',            'Web',     true),
  ('13-cadena-apagada',  false, 'cadena_inactiva',         'Web',     false);

DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(format('%s: esperado visible=%s motivo=%s fuente=%s, dio visible=%s motivo=%s fuente=%s',
                           x.label, x.visible, x.motivo, x.fuente, v.visible, v.motivo, v."Fuente"), E'\n')
  INTO bad
  FROM expected x
  LEFT JOIN price_snapshots ps ON ps.raw_data->>'t' = x.label
                              AND ps.scraped_at >= '2026-01-15' AND ps.scraped_at < '2026-01-16'
  LEFT JOIN client_base_all v ON v."ID" = ps.id
  WHERE v."ID" IS NULL
     OR v.visible IS DISTINCT FROM x.visible
     OR v.motivo IS DISTINCT FROM x.motivo
     OR v."Fuente" IS DISTINCT FROM x.fuente;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION E'client_base_all:\n%', bad;
  END IF;

  SELECT string_agg(format('%s: esperado visible=%s en la previa, dio %s', x.label, x.preview_visible, v.visible), E'\n')
  INTO bad
  FROM expected x
  LEFT JOIN price_snapshots ps ON ps.raw_data->>'t' = x.label
                              AND ps.scraped_at >= '2026-01-15' AND ps.scraped_at < '2026-01-16'
  LEFT JOIN client_base_all_preview v ON v."ID" = ps.id
  WHERE v."ID" IS NULL OR v.visible IS DISTINCT FROM x.preview_visible;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION E'client_base_all_preview:\n%', bad;
  END IF;

  -- Against client_base (the 050 view, before 055): the new view brings back
  -- 1-folleto, 2-web, 4-web (R2) and 5-operativa (R3), and hides
  -- 8-incorrecto-keep, which client_base shows because of keep_history.
  IF NOT EXISTS (
    SELECT 1 FROM pg_depend d JOIN pg_rewrite r ON r.oid = d.objid
    WHERE r.ev_class = 'client_base'::regclass AND d.refobjid = 'client_base_all'::regclass
  ) THEN
    SELECT string_agg(label, ', ' ORDER BY label COLLATE "C") INTO bad
    FROM (
      SELECT ps.raw_data->>'t' AS label
      FROM client_base cb JOIN price_snapshots ps ON ps.id = cb."ID"
      WHERE ps.raw_data ? 't' AND ps.scraped_at >= '2026-01-15' AND ps.scraped_at < '2026-01-16'
    ) got;
    IF bad IS DISTINCT FROM '1-local, 10-visible, 2-local, 3-web-b, 4-visita, 6-keep-history, 8-incorrecto-keep' THEN
      RAISE EXCEPTION 'client_base muestra: %', bad;
    END IF;
  END IF;

  RAISE NOTICE 'client_base_all: % casos bien', (SELECT count(*) FROM expected);
END $$;

ROLLBACK;
