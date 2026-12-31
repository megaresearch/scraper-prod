-- =============================================================================
-- What the client was served, row by row, with its logical delete (plan 3).
--
-- The client downloads GET /v1/data/pricing a day at a time and keeps every
-- row; it never learns that a row went away. client_pricing keeps one row per
-- Pricing_Id the client received or can receive, with the values the API
-- serves, so that:
--   - a row that goes out of client_base_all is reported with fl_borrado = 1
--     and its last served values, never dropped (R1);
--   - Fecha_Modificacion is real: it moves when a served value or the flag
--     changes (R5);
--   - the client can ask for what changed since a moment
--     (modificados_desde), whatever the Fecha_Relevamiento.
--
-- A table and not a trigger: many served values come from other tables or are
-- computed when serving (category and brand from products, the listing, the
-- competitor index, the URL). Comparing the served row sees all of them.
--
-- Columns:
--   pricing_id          the served "ID". No FK to price_snapshots, so a
--                       snapshot deleted by hand stays as fl_borrado = 1.
--   fecha_relevamiento, canal, cadena, ean
--                       copies of the served values, to filter and page.
--   fila                the row exactly as the API serves it (strings),
--                       without fl_borrado and the dates below.
--   fl_borrado          0 visible, 1 logically deleted.
--   motivo              internal: why it is deleted (client_base_all.motivo,
--                       borrado_fisico, antes_del_corte). Not served.
--   fecha_creacion      served as Fecha_Creacion. New rows: when they were
--                       published (decision 10); baseline: scraped_at.
--   fecha_modificacion  served as Fecha_Modificacion.
--   cambiado_en         internal: when this row last changed here. What
--                       modificados_desde reads.
--   hash                md5 of fila in the served key order: the sync compares
--                       it, and fl_borrado on its own.
--
-- client_pricing_syncs logs every sync: what it would write, what it wrote,
-- and why it stopped when a run would delete more rows than its cap.
--
-- Only the API (service role) reads or writes them: RLS on with no policy,
-- like catalog_base_eans, and no grants to anon or authenticated.
-- Rollback: migrations/rollback/053_client_pricing.down.sql (drops what the
-- client was served: dump it first). Idempotent: safe to re-run.
-- =============================================================================

CREATE TABLE IF NOT EXISTS client_pricing (
  pricing_id          bigint      PRIMARY KEY,
  fecha_relevamiento  date        NOT NULL,
  canal               text,
  cadena              text,
  ean                 text,
  fila                jsonb       NOT NULL,
  fl_borrado          smallint    NOT NULL DEFAULT 0 CHECK (fl_borrado IN (0, 1)),
  motivo              text,
  fecha_creacion      timestamptz NOT NULL,
  fecha_modificacion  timestamptz NOT NULL,
  cambiado_en         timestamptz NOT NULL DEFAULT now(),
  hash                text        NOT NULL
);

COMMENT ON TABLE client_pricing IS
  'What GET /v1/data/pricing serves, one row per Pricing_Id, with its logical delete (fl_borrado). Kept by src/shared/clientPricingSync.ts from client_base_all.';

-- The API pages by day, newest first: ORDER BY Fecha_Relevamiento DESC, ID DESC.
CREATE INDEX IF NOT EXISTS idx_client_pricing_fecha
  ON client_pricing (fecha_relevamiento DESC, pricing_id DESC);

-- modificados_desde: what changed since a moment, whatever its day.
CREATE INDEX IF NOT EXISTS idx_client_pricing_cambiado
  ON client_pricing (cambiado_en, pricing_id);

CREATE INDEX IF NOT EXISTS idx_client_pricing_canal
  ON client_pricing (canal, fecha_relevamiento);

CREATE INDEX IF NOT EXISTS idx_client_pricing_cadena
  ON client_pricing (cadena, fecha_relevamiento);

CREATE INDEX IF NOT EXISTS idx_client_pricing_ean
  ON client_pricing (ean, fecha_relevamiento);

ALTER TABLE client_pricing ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON client_pricing FROM anon, authenticated;

CREATE TABLE IF NOT EXISTS client_pricing_syncs (
  id            bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  trigger       text        NOT NULL,
  desde         date,
  hasta         date,
  dry_run       boolean     NOT NULL DEFAULT false,
  insertadas    integer     NOT NULL DEFAULT 0,
  modificadas   integer     NOT NULL DEFAULT 0,
  borradas      integer     NOT NULL DEFAULT 0,
  restauradas   integer     NOT NULL DEFAULT 0,
  -- true when it would delete more rows than its cap and wrote nothing.
  bloqueada     boolean     NOT NULL DEFAULT false,
  error         text,
  detalle       jsonb       NOT NULL DEFAULT '{}'::jsonb
);

COMMENT ON TABLE client_pricing_syncs IS
  'One row per client_pricing sync: counts, whether it was blocked by the delete cap, and a sample of what it would change.';

CREATE INDEX IF NOT EXISTS idx_client_pricing_syncs_started
  ON client_pricing_syncs (started_at DESC);

ALTER TABLE client_pricing_syncs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON client_pricing_syncs FROM anon, authenticated;
