-- =============================================================================
-- client_base and client_base_preview follow the rules of plan 3 (F7.2).
--
-- Until now two sets of rules lived side by side: client_base_all (052) has
-- the rules of plan 3 and feeds client_pricing, which GET /v1/data/pricing
-- reads; client_base and its preview kept the rules of 050, and the
-- pre-publish checks (src/monitor), the panel (catalog overview, export) and
-- the price history still read them. After this migration both are the
-- visible part of client_base_all and client_base_all_preview, so every
-- reader sees what the client gets:
--   R2  one row per product, chain, day, zone and source (decision 7);
--   R3  a paused mapping keeps its history only as operativa;
--   R4  failed reads, rows out of the listing and wrong mappings stay hidden.
--
-- The columns stay exactly the same, in the same order and with the same
-- types (CREATE OR REPLACE VIEW only allows adding columns at the end), so no
-- reader breaks and the grants are kept. Fuente, visible and motivo stay in
-- client_base_all: whoever needs the source reads that view.
--
-- keep_history (050) still counts as operativa in client_base_all while the
-- column exists. Paused mappings with keep_history and no pause_reason are set
-- to operativa here, so that from now on pause_reason alone says what a pause
-- does and the code can stop reading keep_history before 056 drops it. This
-- changes no visible row: keep_history already made them visible in both the
-- old client_base and client_base_all. In production, save their ids first:
--   SELECT id FROM supermarket_products
--   WHERE NOT is_active AND keep_history AND pause_reason IS NULL;
--
-- Needs 052 (client_base_all). client_base now depends on client_base_all:
-- the 052 rollback has to go after this one's.
-- Rollback: migrations/rollback/055_client_base_from_all.down.sql (the 050
-- definitions). No snapshot changes. Idempotent: safe to re-run.
-- =============================================================================

-- Only while the column exists, so this stays safe to re-run after 056.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'supermarket_products' AND column_name = 'keep_history'
  ) THEN
    UPDATE supermarket_products
    SET pause_reason = 'operativa'
    WHERE is_active = false
      AND keep_history
      AND pause_reason IS NULL;
  END IF;
END $$;

CREATE OR REPLACE VIEW client_base AS
SELECT
  "ID",
  "Fecha_Creacion",
  "Fecha_Actualizacion",
  "Provincia",
  "Zona",
  "Mes",
  "Semana",
  "Fecha_Relevamiento",
  "Canal",
  "Cadena",
  "Categoria",
  "Subcategoria",
  "Fabricante",
  "Marca",
  "Formato",
  "Variedad",
  "Descripcion_para_Forms",
  "EAN",
  "Desc_Sku_Sitio",
  "Estado",
  "Precio_Regular",
  "Precio_c_Oferta_1",
  "Precio_c_Oferta_2",
  "Promocion_1",
  "Promocion_2",
  "Descuento_Unitario",
  "URL",
  "Precio_MasBajo",
  "PRECIO_TGT_SPM",
  "PRECIO_TGT_WHS",
  "PRECIO_TGT_WHS_REG",
  "IDX_VS_COMPETENCIA",
  "PRECIO_PRODUCTO_EN_CATEGORIA"
FROM client_base_all
WHERE visible;

-- Same without the publish gate, plus the pending in-store entries.
CREATE OR REPLACE VIEW client_base_preview AS
SELECT
  "ID",
  "Fecha_Creacion",
  "Fecha_Actualizacion",
  "Provincia",
  "Zona",
  "Mes",
  "Semana",
  "Fecha_Relevamiento",
  "Canal",
  "Cadena",
  "Categoria",
  "Subcategoria",
  "Fabricante",
  "Marca",
  "Formato",
  "Variedad",
  "Descripcion_para_Forms",
  "EAN",
  "Desc_Sku_Sitio",
  "Estado",
  "Precio_Regular",
  "Precio_c_Oferta_1",
  "Precio_c_Oferta_2",
  "Promocion_1",
  "Promocion_2",
  "Descuento_Unitario",
  "URL",
  "Precio_MasBajo",
  "PRECIO_TGT_SPM",
  "PRECIO_TGT_WHS",
  "PRECIO_TGT_WHS_REG",
  "IDX_VS_COMPETENCIA",
  "PRECIO_PRODUCTO_EN_CATEGORIA"
FROM client_base_all_preview
WHERE visible;
