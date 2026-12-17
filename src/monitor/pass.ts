/**
 * Monitoring passes (plan 1, 3.2; docs/MONITOREO.md).
 *
 *   - runMonitorAfterRun: when a run is finalized, after its incidents
 *     (src/orchestrator/finalize.ts), over the day's prices and before
 *     publishing. Rules marked 'immediate' reach Telegram when their alert
 *     opens. After the day's main run it also sends the daily summary, so the
 *     review gets the largest window before the client's extraction.
 *   - runMonitorSummary: the control pass on MONITOR_CRON, before the client's
 *     10:30 extraction, over what the client receives that day (flyers and
 *     in-store prices approved after the run included). Sends the summary only
 *     if no pass of the day sent it (the main run did not finish, or the send
 *     after it failed).
 *
 * The summary goes out once a day: the pass that sends it records it in its
 * stats (`stats.summary`, store.ts), and the others of the day read that.
 * Recovery runs and runs scoped to one chain never send it.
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
  findSummarySent,
  loadLiveFindings,
  loadPasses,
  markSummarySent,
  startPass,
  storeFindings,
  type PassRow,
  type StoreResult,
} from './store.js';
import { buildSummaryMessage } from './summary.js';
import type { MonitorThresholds } from './thresholds.js';
import type { MonitorPhase, SummaryTrigger } from './types.js';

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
 * Whether a run is the day's main run, the one whose close sends the summary:
 * not a recovery (re-run of a chain's failed products, `metadata.recovery`,
 * src/orchestrator/recovery.ts and POST /v1/runs/:id/retry-failed) nor a run
 * scoped to one chain (`--run-now --supermarket=`, `metadata.filter_supermarket`).
 */
export function isMainRun(metadata: unknown): boolean {
  if (typeof metadata !== 'object' || metadata === null) return true;
  const m = metadata as Record<string, unknown>;
  return m.recovery !== true && !m.filter_supermarket;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String((err as { message?: string })?.message ?? err);
}

/**
 * Finalize hook: a pass over the run's day and, after the day's main run, the
 * daily summary (once a day). Never throws: the run is already finalized and
 * must stay so.
 */
export async function runMonitorAfterRun(runId: string): Promise<void> {
  if (!env.MONITOR_ENABLED) return;
  let day: string | null = null;
  let main = false;
  let passId: string | null = null;
  let failure: string | null = null;
  try {
    const { data, error } = await db.from('scrape_runs').select('started_at, metadata').eq('id', runId).maybeSingle();
    if (error) throw error;
    if (!data) return;
    day = String(data.started_at).slice(0, 10);
    main = isMainRun(data.metadata);
    passId = (await runMonitorPass({ phase: 'run', day, runId })).passId;
  } catch (err) {
    failure = errorMessage(err);
    logger.error({ err, runId }, 'monitor pass failed (run still finalized)');
    captureError(err, { phase: 'monitor-run', runId });
  }
  // Without the run's row there is no day: the control pass sends it.
  if (day !== null && main) await sendDailySummary({ day, trigger: 'run', runId, passId, failure });
}

/**
 * The control pass before the 10:30 extraction, then the daily summary if no
 * pass of the day sent it. The summary goes out even when the pass fails,
 * saying so. `force` (--monitor-now) sends it again anyway. Never throws.
 */
export async function runMonitorSummary(opts: { day?: string; force?: boolean } = {}): Promise<void> {
  if (!env.MONITOR_ENABLED) return;
  const day = opts.day ?? todayInBuenosAires();
  let passId: string | null = null;
  let failure: string | null = null;
  try {
    passId = (await runMonitorPass({ phase: 'summary', day })).passId;
  } catch (err) {
    failure = errorMessage(err);
    logger.error({ err, day }, 'monitor summary pass failed');
    captureError(err, { phase: 'monitor-summary', day });
  }
  await sendDailySummary({ day, trigger: opts.force ? 'manual' : 'cron', runId: null, passId, failure });
}

interface SummaryRequest {
  day: string;
  trigger: SummaryTrigger;
  /** The run whose close sends it (trigger 'run'). */
  runId: string | null;
  /** The pass that sends it, when it returned; else looked up among the day's passes. */
  passId: string | null;
  /** This pass's error, when it failed. */
  failure: string | null;
}

/**
 * Send the day's summary unless a pass of the day already did ('manual' sends
 * it anyway), and record it on this pass. Never throws.
 */
async function sendDailySummary(req: SummaryRequest): Promise<void> {
  const { day, failure } = req;
  const log = logger.child({ monitor: 'summary', day, trigger: req.trigger, runId: req.runId });
  let passes: PassRow[];
  let sent: boolean;
  try {
    passes = await loadPasses(day);
    const already = findSummarySent(passes);
    if (already && req.trigger !== 'manual') {
      log.info({ sentAt: already.sent_at, by: already.trigger }, 'monitor summary already sent for the day');
      return;
    }
    sent = await sendSummary(day, req.trigger, failure, passes);
  } catch (err) {
    log.error({ err }, 'monitor summary could not be built');
    captureError(err, { phase: 'monitor-summary-send', day, trigger: req.trigger });
    await notifyAlert({
      severity: 'warning',
      title: `Monitoreo del ${day}`,
      body: `El monitoreo no pudo armar el resumen${failure ? ` y la pasada falló (${failure})` : ''}: ${errorMessage(err)}`,
    }).catch(() => undefined);
    return;
  }
  if (!sent) {
    // Telegram off, or the send failed: not recorded, so the control pass tries again.
    log.warn('monitor summary not delivered');
    return;
  }
  const phase: MonitorPhase = req.trigger === 'run' ? 'run' : 'summary';
  const own = req.passId ?? passes.find((p) => p.phase === phase && p.scrape_run_id === req.runId)?.id ?? null;
  if (!own) {
    log.warn('monitor summary sent, but its pass is not recorded: the control pass may send it again');
    return;
  }
  try {
    await markSummarySent(own, { sent_at: new Date().toISOString(), trigger: req.trigger });
  } catch (err) {
    log.error({ err, passId: own }, 'could not record the monitor summary as sent');
    captureError(err, { phase: 'monitor-summary-mark', day, passId: own });
  }
}

/** Build and send the summary. Whether Telegram got it. */
async function sendSummary(
  day: string,
  trigger: SummaryTrigger,
  failure: string | null,
  passes: PassRow[],
): Promise<boolean> {
  const [findings, dayRuns, names, incidents] = await Promise.all([
    loadLiveFindings(),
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
    trigger,
    failure,
    dayRuns,
    incidents,
  });
  // warning, not info: with the default TELEGRAM_MIN_SEVERITY, info never arrives.
  const sent = await notifyAlert({ severity: 'warning', title, body });
  logger.info({ day, trigger, sent, findings: findings.length }, 'monitor summary sent');
  return sent;
}
