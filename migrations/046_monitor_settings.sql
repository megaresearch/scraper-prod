-- =============================================================================
-- 046: monitoring settings (thresholds editable from the panel)
--
-- The monitoring thresholds live in src/monitor/thresholds.ts. The ones that
-- people tune from the panel move here, so they change without a deploy:
-- GET/PUT /v1/monitor/settings, the "Configuración" page of the dashboard.
--
-- monitor_settings: one row per family of MonitorThresholds. `key` is the
-- family's name in thresholds.ts (`prices` = MONITOR_THRESHOLDS.prices) and
-- `value` is that family's object, merged over the code defaults (a key
-- missing from `value` keeps its default). Today only `prices` is editable:
-- the price rules shared by the monitoring and the price history screen
-- (src/shared/priceRules.ts). Another family is one more row and one more
-- entry in src/monitor/settings.ts, no new migration.
--   updated_by: the API key name of whoever saved it last; NULL = the seed.
--
-- The values are validated by the API (PUT) and again by the loader
-- (src/monitor/settingsStore.ts): a missing or invalid row leaves the code
-- defaults of its family, with a warning in the log and Sentry. Each pass
-- hashes the thresholds it used into the rules version of its findings.
--
-- Seeded with the values the code used until now (the code defaults), so
-- the rules version does not change when this ships.
--
-- Rollback: migrations/rollback/046_monitor_settings.down.sql.
-- Idempotent. Service-role only (RLS on, no policies for anon/authenticated).
-- =============================================================================

CREATE TABLE IF NOT EXISTS monitor_settings (
  key         text        PRIMARY KEY,
  value       jsonb       NOT NULL CHECK (jsonb_typeof(value) = 'object'),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text
);

-- regular_jump 20 % (decision 6), regular_drop_without_offer 10 %,
-- far_from_peers 50 % with at least 2 other chains.
INSERT INTO monitor_settings (key, value)
VALUES ('prices', '{"jumpPct": 20, "dropPct": 10, "peerDeviationPct": 50, "minPeers": 2}'::jsonb)
ON CONFLICT (key) DO NOTHING;

ALTER TABLE monitor_settings ENABLE ROW LEVEL SECURITY;
