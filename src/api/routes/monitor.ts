/**
 * Monitoring routes (docs/MONITOREO.md): the findings of the data-quality
 * rules, for the "Controles del día" box in Publicación.
 *
 *   GET  /v1/monitor/findings?day=|run_id=   a day's findings, grouped by rule
 *   GET  /v1/monitor/findings/:id            one finding
 *   POST /v1/monitor/findings/:id/dismiss    "Está bien", with a reason
 *   GET  /v1/monitor/rules?days=30           the rules, thresholds and how
 *                                            often each one is dismissed
 *   GET  /v1/monitor/settings                the thresholds editable from the
 *                                            panel (today the price rules)
 *   PUT  /v1/monitor/settings/:key           change one family of them
 *
 * Panel only: full-access keys. Scoped keys (the client's, the in-store
 * app's, promos) are already stopped by enforceScopes; the settings routes
 * check it again, since they change what the monitoring marks.
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { db, fetchAllPages } from '../../shared/db.js';
import { logger } from '../../shared/logger.js';
import { addDays } from '../../monitor/load.js';
import { resolveAlertIfQuiet } from '../../monitor/alerts.js';
import { todayInBuenosAires } from '../../instore/dates.js';
import {
  MONITOR_RULES,
  monitorRulesVersion,
  RULES_LOGIC_VERSION,
  ruleDescription,
  ruleMeta,
  type RuleMeta,
} from '../../monitor/rules.js';
import {
  isMonitorSettingKey,
  MONITOR_SETTING_KEYS,
  MONITOR_SETTING_LIMITS,
  MONITOR_SETTING_SCHEMAS,
  type MonitorSettingKey,
  type ResolvedMonitorSetting,
  type ResolvedMonitorThresholds,
} from '../../monitor/settings.js';
import { loadMonitorThresholds, saveMonitorSetting } from '../../monitor/settingsStore.js';
import { FINDING_COLUMNS, loadFindingsOfDay, loadPasses, type StoredFinding } from '../../monitor/store.js';
import type { MonitorThresholds } from '../../monitor/thresholds.js';
import { ApiError } from '../lib/apiError.js';
import { success } from '../lib/envelope.js';
import { parseBody, parseQuery } from '../lib/parseQuery.js';

export const monitorRouter = Router();

const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');

function pathParam(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw ApiError.badRequest(`Missing path parameter: ${name}`);
  }
  return value;
}

async function chainNames(): Promise<Map<string, string>> {
  const { data, error } = await db.from('supermarkets').select('id, name');
  if (error) throw error;
  return new Map((data ?? []).map((s) => [s.id as string, s.name as string]));
}

/** A rule as the panel shows it; its description quotes the thresholds in use. */
function ruleView(meta: RuleMeta, thresholds: MonitorThresholds) {
  return {
    id: meta.id,
    title: meta.title,
    group: meta.group,
    description: ruleDescription(meta, thresholds),
    request: meta.request,
    notify: meta.notify,
    severity: meta.severity,
  };
}

/** A finding as the panel shows it. `day` decides `is_new`. */
function findingView(f: StoredFinding, names: ReadonlyMap<string, string>, day: string | null) {
  return {
    id: f.id,
    rule_id: f.rule_id,
    supermarket_id: f.supermarket_id,
    supermarket_name: f.supermarket_id ? (names.get(f.supermarket_id) ?? f.supermarket_id) : null,
    product_id: f.product_id,
    ean: f.ean,
    subject_key: f.subject_key,
    subject_label: f.subject_label,
    reason: f.reason,
    evidence: f.evidence,
    status: f.status,
    is_new: day !== null && f.first_day === day,
    first_day: f.first_day,
    last_day: f.last_day,
    days_count: f.days_count,
    rules_version: f.rules_version,
    resolved_day: f.resolved_day,
    dismissed_reason: f.dismissed_reason,
    dismissed_by: f.dismissed_by,
    dismissed_at: f.dismissed_at,
    link: f.product_id ? { product_id: f.product_id, supermarket_id: f.supermarket_id } : null,
  };
}

async function loadFinding(id: string): Promise<StoredFinding> {
  const { data, error } = await db.from('monitor_findings').select(FINDING_COLUMNS).eq('id', id).maybeSingle();
  if (error) {
    // A malformed uuid is a 400 from Postgres (22P02): treat it as not found.
    if ((error as { code?: string }).code === '22P02') throw ApiError.notFound('Finding');
    throw error;
  }
  if (!data) throw ApiError.notFound('Finding');
  return data as unknown as StoredFinding;
}

// =============================================================================
// GET /v1/monitor/findings
//
// The findings present on a day (first_day ≤ day ≤ last_day), with their
// current status, grouped by rule in the rules' order. With run_id, the day
// is the run's (UTC date of started_at, like the run pass). Default: today in
// Buenos Aires.
// =============================================================================

const FindingsQuery = z.object({
  day: DAY.optional(),
  run_id: z.string().uuid().optional(),
  status: z.enum(['open', 'dismissed', 'resolved']).optional(),
  rule: z.string().trim().min(1).optional(),
  supermarket: z.string().trim().min(1).optional(),
});

monitorRouter.get('/findings', async (req: Request, res: Response) => {
  const q = parseQuery(req, FindingsQuery);
  let day = q.day ?? null;
  if (q.run_id) {
    const { data, error } = await db.from('scrape_runs').select('started_at').eq('id', q.run_id).maybeSingle();
    if (error) throw error;
    if (!data) throw ApiError.notFound('Run');
    const runDay = String(data.started_at).slice(0, 10);
    if (day && day !== runDay) throw ApiError.badRequest(`run_id is from ${runDay}, not ${day}`);
    day = runDay;
  }
  day ??= todayInBuenosAires();

  const [all, passes, names, { thresholds }] = await Promise.all([
    loadFindingsOfDay(day),
    loadPasses(day),
    chainNames(),
    loadMonitorThresholds(),
  ]);
  const findings = all.filter(
    (f) =>
      (!q.status || f.status === q.status) &&
      (!q.rule || f.rule_id === q.rule) &&
      (!q.supermarket || f.supermarket_id === q.supermarket),
  );

  const views = findings.map((f) => findingView(f, names, day));
  const byRule = new Map<string, typeof views>();
  for (const v of views) {
    const list = byRule.get(v.rule_id) ?? [];
    list.push(v);
    byRule.set(v.rule_id, list);
  }
  const order = [...MONITOR_RULES.map((r) => r.meta.id), ...[...byRule.keys()].sort()];
  const groups = [...new Set(order)]
    .filter((id) => byRule.has(id))
    .map((id) => {
      const list = byRule.get(id)!.sort(
        (a, b) =>
          Number(b.is_new) - Number(a.is_new) ||
          (a.supermarket_name ?? '').localeCompare(b.supermarket_name ?? '') ||
          (a.subject_label ?? '').localeCompare(b.subject_label ?? ''),
      );
      const meta = ruleMeta(id);
      return {
        rule: meta ? ruleView(meta, thresholds) : { id, title: id, group: null, description: null, request: null, notify: null, severity: null },
        counts: countStatuses(list),
        findings: list,
      };
    });

  res.json(
    success({
      day,
      run_id: q.run_id ?? null,
      rules_version: monitorRulesVersion(thresholds),
      passes: passes.map((p) => ({
        id: p.id,
        phase: p.phase,
        status: p.status,
        scrape_run_id: p.scrape_run_id,
        rules_version: p.rules_version,
        error: p.error,
        started_at: p.started_at,
        finished_at: p.finished_at,
      })),
      counts: countStatuses(views),
      groups,
    }),
  );
});

function countStatuses(list: Array<{ status: string; is_new: boolean }>) {
  return {
    total: list.length,
    new: list.filter((f) => f.is_new).length,
    open: list.filter((f) => f.status === 'open').length,
    dismissed: list.filter((f) => f.status === 'dismissed').length,
    resolved: list.filter((f) => f.status === 'resolved').length,
  };
}

// =============================================================================
// GET /v1/monitor/findings/:id
// =============================================================================

monitorRouter.get('/findings/:id', async (req: Request, res: Response) => {
  const finding = await loadFinding(pathParam(req, 'id'));
  const [names, { thresholds }] = await Promise.all([chainNames(), loadMonitorThresholds()]);
  const meta = ruleMeta(finding.rule_id);
  res.json(success({ ...findingView(finding, names, null), rule: meta ? ruleView(meta, thresholds) : null }));
});

// =============================================================================
// POST /v1/monitor/findings/:id/dismiss
//
// Body: { reason: string }. "Está bien": the finding stays live (and keeps
// adding days while the rule finds it) but no longer counts as open, so it
// does not notify again; once its rule and chain have nothing open, their
// alert resolves. Idempotent: dismissing a dismissed finding returns it as is.
// A resolved finding cannot be dismissed (409).
// =============================================================================

const DismissBody = z.object({
  reason: z.string().trim().min(1).max(500),
});

monitorRouter.post('/findings/:id/dismiss', async (req: Request, res: Response) => {
  const body = parseBody(req, DismissBody);
  const id = pathParam(req, 'id');
  const finding = await loadFinding(id);
  const names = await chainNames();
  if (finding.status === 'dismissed') {
    res.json(success(findingView(finding, names, null)));
    return;
  }
  if (finding.status === 'resolved' || finding.resolved_at) {
    throw ApiError.conflict('The finding is already resolved: the rule no longer finds it');
  }

  const { data, error } = await db
    .from('monitor_findings')
    .update({
      status: 'dismissed',
      dismissed_reason: body.reason,
      dismissed_by: req.apiKey?.name ?? null,
      dismissed_at: new Date().toISOString(),
    })
    .eq('id', id)
    .eq('status', 'open')
    .select(FINDING_COLUMNS)
    .maybeSingle();
  if (error) throw error;
  // Lost a race with a pass that resolved it, or another dismissal.
  if (!data) {
    const now = await loadFinding(id);
    if (now.status === 'dismissed') {
      res.json(success(findingView(now, names, null)));
      return;
    }
    throw ApiError.conflict('The finding is already resolved: the rule no longer finds it');
  }
  const updated = data as unknown as StoredFinding;
  try {
    await resolveAlertIfQuiet(updated);
  } catch (err) {
    logger.error({ err, findingId: id }, 'could not resolve the monitoring alert after a dismissal');
  }
  res.json(success(findingView(updated, names, null)));
});

// =============================================================================
// GET /v1/monitor/rules?days=30
//
// The rule catalog with its thresholds, and per rule how many findings
// opened in the window and how many of them were dismissed: a rule that is
// almost always dismissed needs tuning or turning off.
// =============================================================================

const RulesQuery = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
});

monitorRouter.get('/rules', async (req: Request, res: Response) => {
  const q = parseQuery(req, RulesQuery);
  const today = todayInBuenosAires();
  const since = addDays(today, -(q.days - 1));
  const [rows, { thresholds }] = await Promise.all([
    fetchAllPages<{ rule_id: string; status: string }>((from, to) =>
      db
        .from('monitor_findings')
        .select('rule_id, status')
        .gte('first_day', since)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    loadMonitorThresholds(),
  ]);
  const stats = new Map<string, { findings: number; open: number; dismissed: number; resolved: number }>();
  for (const r of rows) {
    const s = stats.get(r.rule_id) ?? { findings: 0, open: 0, dismissed: 0, resolved: 0 };
    s.findings += 1;
    if (r.status === 'open') s.open += 1;
    else if (r.status === 'dismissed') s.dismissed += 1;
    else if (r.status === 'resolved') s.resolved += 1;
    stats.set(r.rule_id, s);
  }

  res.json(
    success({
      rules_version: monitorRulesVersion(thresholds),
      logic_version: RULES_LOGIC_VERSION,
      thresholds,
      window: { days: q.days, from: since, to: today },
      rules: MONITOR_RULES.map((r) => {
        const s = stats.get(r.meta.id) ?? { findings: 0, open: 0, dismissed: 0, resolved: 0 };
        return {
          ...ruleView(r.meta, thresholds),
          alert_type: r.meta.alertType,
          phases: r.meta.phases,
          stats: {
            ...s,
            dismissed_pct: s.findings > 0 ? Math.round((s.dismissed / s.findings) * 1000) / 10 : null,
          },
        };
      }),
    }),
  );
});

// =============================================================================
// GET /v1/monitor/settings
// PUT /v1/monitor/settings/:key
//
// The thresholds editable from the panel (monitor_settings, migration 046;
// src/monitor/settings.ts). Today one family, `prices`: the price rules shared
// by the monitoring and the price history screen. Each entry says what the
// rules use now (`value`), the code defaults, where the value comes from
// ('db', or 'default' with the problem: no row, an invalid row, the table
// unreadable), who saved it and when, and the allowed ranges.
//
// PUT takes the whole family (every field, nothing else), validated against
// the ranges, and records the API key's name and the time. The next pass and
// the next price history request use it. Returns the same as the GET.
// =============================================================================

/** Settings change what the monitoring marks: full-access (panel) keys only. */
function requirePanelKey(req: Request): void {
  const scopes = req.apiKey?.scopes;
  if (scopes && scopes.length > 0) {
    throw ApiError.forbidden('Monitoring settings require a full-access API key');
  }
}

function settingView<K extends MonitorSettingKey>(s: ResolvedMonitorSetting<K>) {
  return {
    key: s.key,
    value: s.value,
    defaults: s.defaults,
    source: s.source,
    problem: s.problem,
    updated_at: s.updatedAt,
    updated_by: s.updatedBy,
    limits: MONITOR_SETTING_LIMITS[s.key],
  };
}

function settingsView(resolved: ResolvedMonitorThresholds) {
  return {
    rules_version: monitorRulesVersion(resolved.thresholds),
    settings: Object.fromEntries(MONITOR_SETTING_KEYS.map((key) => [key, settingView(resolved.settings[key])])),
  };
}

monitorRouter.get('/settings', async (req: Request, res: Response) => {
  requirePanelKey(req);
  res.json(success(settingsView(await loadMonitorThresholds())));
});

monitorRouter.put('/settings/:key', async (req: Request, res: Response) => {
  requirePanelKey(req);
  const key = pathParam(req, 'key');
  if (!isMonitorSettingKey(key)) throw ApiError.notFound(`Setting "${key}"`);
  const value = parseBody(req, MONITOR_SETTING_SCHEMAS[key]);
  const before = await loadMonitorThresholds();
  const by = req.apiKey?.name ?? null;
  await saveMonitorSetting(key, value, by);
  const after = await loadMonitorThresholds();
  logger.info(
    {
      key,
      before: before.settings[key].value,
      after: after.settings[key].value,
      by,
      rulesVersion: monitorRulesVersion(after.thresholds),
    },
    'monitor setting changed',
  );
  res.json(success(settingsView(after)));
});
