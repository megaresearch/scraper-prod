-- =============================================================================
-- 044: monitoring findings (plan 1, 3.2 and 3.3)
--
-- The monitoring (src/monitor/) runs data-quality rules over what the client
-- receives each day: when a run is finalized, before publishing, and again
-- before the 10:30 extraction, which also sends the daily summary.
--
-- monitor_passes: one row per pass (day, phase, run), with its outcome. The
-- summary reads it to say when a pass did not run. phase is 'run' (finalize),
-- 'summary' (before the extraction) or 'backfill' (scripts/monitor-backfill.ts).
--
-- monitor_findings: one row per rule, chain and subject (a product, the chain
-- itself, a bank provider…) while the condition lasts. A pass that sees it
-- again on a later day adds a day (days_count, last_day) without notifying;
-- a pass that evaluates the rule and no longer sees it resolves it
-- (resolved_at, resolved_day). Seen again within reopenWithinDays
-- (src/monitor/thresholds.ts) it reopens, dismissal included; later, it is a
-- new row.
--   status: 'open', 'dismissed' ("Está bien": dismissed_reason, _by, _at;
--   stays quiet while it lasts) or 'resolved'. A dismissed finding keeps
--   'dismissed' when it resolves, so the dismissal counts per rule last.
--   evidence: the values that triggered it, from the latest day.
--   rules_version: MONITOR_RULES_VERSION (rules + thresholds) of that day.
--   supermarket_id NULL: not about one chain (labels, providers, the run).
--
-- At most one live (unresolved) finding per rule, chain and subject.
--
-- Rollback: migrations/rollback/044_monitor_findings.down.sql.
-- Idempotent. Service-role only (RLS on, no policies for anon/authenticated).
-- =============================================================================

CREATE TABLE IF NOT EXISTS monitor_passes (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  day            date        NOT NULL,
  phase          text        NOT NULL CHECK (phase IN ('run', 'summary', 'backfill')),
  scrape_run_id  uuid        REFERENCES scrape_runs(id) ON DELETE SET NULL,
  rules_version  text        NOT NULL,
  status         text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'failed')),
  error          text,
  -- { evaluated: [...], skipped: [...], rule_errors: [...], found, opened, resolved }
  stats          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz
);

CREATE INDEX IF NOT EXISTS idx_monitor_passes_day
  ON monitor_passes (day DESC, phase, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_monitor_passes_run
  ON monitor_passes (scrape_run_id)
  WHERE scrape_run_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS monitor_findings (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id          text        NOT NULL,
  supermarket_id   text        REFERENCES supermarkets(id) ON DELETE CASCADE,
  product_id       uuid        REFERENCES products(id) ON DELETE SET NULL,
  ean              text,
  subject_key      text        NOT NULL,
  subject_label    text,
  status           text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed', 'resolved')),
  reason           text        NOT NULL,
  evidence         jsonb       NOT NULL DEFAULT '{}'::jsonb,
  rules_version    text        NOT NULL,
  first_day        date        NOT NULL,
  last_day         date        NOT NULL,
  days_count       integer     NOT NULL DEFAULT 1,
  first_pass_id    uuid        REFERENCES monitor_passes(id) ON DELETE SET NULL,
  last_pass_id     uuid        REFERENCES monitor_passes(id) ON DELETE SET NULL,
  last_run_id      uuid        REFERENCES scrape_runs(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_seen_at     timestamptz NOT NULL DEFAULT now(),
  resolved_at      timestamptz,
  resolved_day     date,
  dismissed_reason text,
  dismissed_by     text,
  dismissed_at     timestamptz,
  CHECK (last_day >= first_day),
  CHECK (status <> 'dismissed' OR dismissed_at IS NOT NULL)
);

-- One live finding per rule, chain and subject.
CREATE UNIQUE INDEX IF NOT EXISTS uq_monitor_findings_live
  ON monitor_findings (rule_id, COALESCE(supermarket_id, ''), subject_key)
  WHERE resolved_at IS NULL;

-- Findings of a day: first_day <= day <= last_day.
CREATE INDEX IF NOT EXISTS idx_monitor_findings_days
  ON monitor_findings (last_day DESC, first_day);

-- Dismissals per rule.
CREATE INDEX IF NOT EXISTS idx_monitor_findings_rule_first_day
  ON monitor_findings (rule_id, first_day DESC);

CREATE INDEX IF NOT EXISTS idx_monitor_findings_product
  ON monitor_findings (product_id)
  WHERE product_id IS NOT NULL;

ALTER TABLE monitor_passes ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_findings ENABLE ROW LEVEL SECURITY;
