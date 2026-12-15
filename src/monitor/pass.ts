/**
 * Monitoring passes (plan 1, 3.2; docs/MONITOREO.md).
 *
 *   - runMonitorAfterRun: when a run is finalized, after its incidents
 *     (src/orchestrator/finalize.ts), over the day's prices and before
 *     publishing. Rules marked 'immediate' reach Telegram when their alert
 *     opens.
 *   - runMonitorSummary: on MONITOR_CRON, before the client's 10:30
 *     extraction, over what the client receives that day (flyers and in-store
 *     prices approved after the run included). Sends the daily summary.
 *
 * Both are best-effort: a failure goes to the log and Sentry, the run still
 * closes as before, and the summary says the monitoring did not run. The
 * monitoring never blocks publishing (decision 9).
 */

import { env } from '../shared/env.js';
import { db } from '../shared/db.js';
import { logger } from '../shared/logger.js';
import { captureError } from '../shared/sentry.js';
import { notifyAlert } from '../alerts/notify.js';
import { todayInBuenosAires } from '../instore/dates.js';
import { syncMonitorAlerts, type SyncAlertsResult } from './alerts.js';
import { loadDayRuns, loadMonitorInput, type LoadMode, type LoaderCache } from './load.js';
import { evaluateRules, monitorRulesVersion, type EvaluationResult } from './rules.js';
import { loadMonitorThresholds } from './settingsStore.js';
import {
  finishPass,
  loadLiveFindings,
  loadPasses,
  startPass,
  storeFindings,
  type StoreResult,
} from './store.js';
import { buildSummaryMessage } from './summary.js';
import type { MonitorThresholds } from './thresholds.js';
import type { MonitorPhase } from './types.js';

export interface PassArgs {
  phase: MonitorPhase;
  /** Evaluated day, YYYY-MM-DD. */
  day: string;
  runId?: string | null;
  /** Write the rule-and-chain alerts. Default: not in a backfill. */
  alerts?: boolean;
  /** Let 'immediate' rules reach Telegram. Default: not in a backfill. */
  notify?: boolean;
  /** live: the day's preview; historical: what the client got. Default by phase. */
  mode?: LoadMode;
  cache?: LoaderCache;
  /** Only these rules (backfill --rules). The others' findings are left as they are. */
  only?: ReadonlySet<string>;
  /** Thresholds to use. Default: the database settings over the code defaults, read now. */
  thresholds?: MonitorThresholds;
}

export interface PassOutcome {
  passId: string;
  result: EvaluationResult;
  stored: StoreResult;
  alerts: SyncAlertsResult | null;
}

async function chainNames(): Promise<Map<string, string>> {
  const { data, error } = await db.from('supermarkets').select('id, name');
  if (error) throw error;
  return new Map((data ?? []).map((s) => [s.id as string, s.name as string]));
}

/** One pass over one day: load, evaluate, store, alerts. Throws on failure (after recording it). */
export async function runMonitorPass(args: PassArgs): Promise<PassOutcome> {
  const backfill = args.phase === 'backfill';
  const mode = args.mode ?? (backfill ? 'historical' : 'live');
  const runId = args.runId ?? null;
  const log = logger.child({ monitor: args.phase, day: args.day, runId });
  const thresholds = args.thresholds ?? (await loadMonitorThresholds()).thresholds;
  const passId = await startPass({ day: args.day, phase: args.phase, runId, rulesVersion: monitorRulesVersion(thresholds) });
  const started = Date.now();
  try {
    const input = await loadMonitorInput({
      day: args.day,
      mode,
      phase: args.phase,
      thresholds,
      ...(args.cache ? { cache: args.cache } : {}),
    });
    const result = evaluateRules(input, { phase: args.phase, thresholds, ...(args.only ? { only: args.only } : {}) });
    const stored = await storeFindings({ day: args.day, passId, runId, result });
    let alerts: SyncAlertsResult | null = null;
    if (args.alerts ?? !backfill) {
      alerts = await syncMonitorAlerts({
        day: args.day,
        evaluated: result.evaluated,
        live: stored.live,
        chainNames: new Map(input.chains.map((c) => [c.id, c.name])),
        rulesVersion: result.version,
        notify: args.notify ?? !backfill,
        openedIds: new Set(stored.opened.map((f) => f.id)),
      });
    }
    if (result.errors.length > 0) {
      log.error({ ruleErrors: result.errors }, 'monitor rules failed (skipped)');
      captureError(new Error(`monitor rules failed: ${result.errors.map((e) => e.ruleId).join(', ')}`), {
        phase: `monitor-${args.phase}`,
        day: args.day,
        ruleErrors: result.errors,
      });
    }
    const stats = {
      evaluated: result.evaluated,
      skipped: result.skipped,
      rule_errors: result.errors,
      found: result.findings.length,
      opened: stored.opened.length,
      reopened: stored.reopened,
      refreshed: stored.refreshed,
      resolved: stored.resolved.length,
      by_rule: countBy(result.findings.map((f) => f.ruleId)),
      price_thresholds: thresholds.prices,
      alerts,
      ms: Date.now() - started,
    };
    await finishPass(passId, { status: 'ok', stats });
    log.info({ found: stats.found, opened: stats.opened, resolved: stats.resolved, ms: stats.ms }, 'monitor pass done');
    return { passId, result, stored, alerts };
  } catch (err) {
    const message = err instanceof Error ? err.message : String((err as { message?: string })?.message ?? err);
    await finishPass(passId, { status: 'failed', error: message, stats: { ms: Date.now() - started } }).catch(
      (finishErr) => log.error({ err: finishErr }, 'could not record the failed monitor pass'),
    );
    throw err;
  }
}

function countBy(values: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
}

/**
 * Finalize hook: a pass over the run's day. Never throws: the run is already
 * finalized and must stay so.
 */
export async function runMonitorAfterRun(runId: string): Promise<void> {
  if (!env.MONITOR_ENABLED) return;
  try {
    const { data, error } = await db.from('scrape_runs').select('started_at').eq('id', runId).maybeSingle();
    if (error) throw error;
    if (!data) return;
    const day = String(data.started_at).slice(0, 10);
    await runMonitorPass({ phase: 'run', day, runId });
  } catch (err) {
    logger.error({ err, runId }, 'monitor pass failed (run still finalized)');
    captureError(err, { phase: 'monitor-run', runId });
  }
}

/**
 * The pass before the 10:30 extraction, then the daily summary. The summary
 * goes out even when the pass fails, saying so. Never throws.
 */
export async function runMonitorSummary(opts: { day?: string } = {}): Promise<void> {
  if (!env.MONITOR_ENABLED) return;
  const day = opts.day ?? todayInBuenosAires();
  let failure: string | null = null;
  try {
    await runMonitorPass({ phase: 'summary', day });
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
    logger.error({ err, day }, 'monitor summary pass failed');
    captureError(err, { phase: 'monitor-summary', day });
  }
  try {
    await sendSummary(day, failure);
  } catch (err) {
    logger.error({ err, day }, 'monitor summary could not be built');
    captureError(err, { phase: 'monitor-summary-send', day });
    await notifyAlert({
      severity: 'warning',
      title: `Monitoreo del ${day}`,
      body: `El monitoreo no pudo armar el resumen${failure ? ` y la pasada falló (${failure})` : ''}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    }).catch(() => undefined);
  }
}

async function sendSummary(day: string, failure: string | null): Promise<void> {
  const [findings, passes, dayRuns, names, incidents] = await Promise.all([
    loadLiveFindings(),
    loadPasses(day),
    loadDayRuns(day),
    chainNames(),
    db
      .from('alerts')
      .select('title')
      .like('fingerprint', 'scrape:%')
      .in('status', ['open', 'acknowledged'])
      .then(({ data, error }) => {
        if (error) throw error;
        return (data ?? []).map((a) => a.title as string);
      }),
  ]);
  const { title, body } = buildSummaryMessage({
    day,
    findings,
    chainName: (id) => names.get(id) ?? id,
    passes,
    failure,
    dayRuns,
    incidents,
  });
  // warning, not info: with the default TELEGRAM_MIN_SEVERITY, info never arrives.
  const sent = await notifyAlert({ severity: 'warning', title, body });
  logger.info({ day, sent, findings: findings.length }, 'monitor summary sent');
}
