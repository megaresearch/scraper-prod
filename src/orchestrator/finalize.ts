/**
 * Run finalizer.
 *
 * Periodically scans scrape_runs that are still 'running'. For each one:
 *   1. Decide whether the run is "done": every planned product has a final
 *      latest outcome (success or failed), and no product's latest outcome is
 *      still retrying.
 *   2. Compute final stats from job_executions and write them to scrape_runs
 *      (totals + per-chain `metadata.stats_by_supermarket`).
 *   3. Evaluate incidents per chain (src/alerts/aggregate.ts + policy.ts).
 *   4. Update each supermarket's `health_status`.
 *   (Before the stats: suppress bogus low prices, and take back to 'active'
 *   the lifecycle of the mappings the run found with a price.)
 *   5. Run the monitoring over the day (src/monitor/pass.ts), before the day
 *      is published, and after the day's main run send the daily summary
 *      (once a day: not after recoveries). Best-effort: it never blocks
 *      finalize or publishing.
 *
 * Why poll instead of triggering off the worker? Two reasons:
 *   - Workers don't reliably know which job is "the last one" (jobs span
 *     multiple queues, retries are scheduled into the future, etc.).
 *   - The orchestrator owning finalization keeps the worker simpler.
 */

import { db } from '../shared/db.js';
import { logger } from '../shared/logger.js';
import {
  generateAlertsForRun,
  loadEffectiveRunStats,
  recordRunStats,
  updateSupermarketHealth,
  type RunStats,
} from '../alerts/aggregate.js';
import { loadRunDiagnostics, type RunProgress } from '../shared/runDiagnostics.js';
import { runAnomalySuppression } from '../shared/priceAnomaly.js';
import { runMonitorAfterRun } from '../monitor/pass.js';
import { reactivateLifecycleForRun } from './lifecycle.js';

/**
 * Short guard for brand-new runs whose total_jobs has not been stamped yet.
 * Once total_jobs is available, finalization is based on latest product
 * outcomes rather than a long "quiet period".
 */
const ENQUEUE_GRACE_MS = 5 * 60 * 1000;

/**
 * Hard ceiling: finalize after this many hours regardless of activity, so a
 * pathological run doesn't sit "running" forever.
 */
const MAX_RUN_AGE_MS = 6 * 60 * 60 * 1000;

interface RunningRun {
  id: string;
  started_at: string;
  total_jobs: number;
  metadata: Record<string, unknown> | null;
}

async function loadRunningRuns(): Promise<RunningRun[]> {
  const { data, error } = await db
    .from('scrape_runs')
    .select('id, started_at, total_jobs, metadata')
    .eq('status', 'running');
  if (error) throw error;
  return (data ?? []) as RunningRun[];
}

/**
 * Decide whether a run can be finalized. A run is "done" when:
 *   - every planned product has started at least once,
 *   - no latest product outcome is still 'retrying',
 *   - every latest product outcome is either success or final failed, OR
 *   - the run is older than MAX_RUN_AGE_MS (force finalize)
 */
function isDone(
  run: RunningRun,
  progress: RunProgress,
  nowMs: number,
): boolean {
  const ageMs = nowMs - new Date(run.started_at).getTime();
  if (ageMs >= MAX_RUN_AGE_MS) return true;

  if (run.total_jobs === 0) return ageMs >= ENQUEUE_GRACE_MS;
  if (progress.pending > 0) return false;
  if (progress.running_or_retrying > 0) return false;
  return progress.completed >= run.total_jobs;
}

/** Mark the run completed and trigger alerts. Idempotent against re-runs. */
async function finalizeRun(
  run: RunningRun,
  progress: RunProgress,
): Promise<void> {
  const log = logger.child({ runId: run.id });

  // 1. Update scrape_runs row.
  //    `review_status` is left alone: a new run starts at its 'pending_review'
  //    default and stays invisible to the client until an operator publishes
  //    it via POST /v1/runs/:id/publish (see src/orchestrator/publish.ts). A
  //    recovery still running when its day was published was already flipped
  //    to 'published'; resetting it here hid its prices.
  const { error: updateErr } = await db
    .from('scrape_runs')
    .update({
      status: 'completed',
      finished_at: new Date().toISOString(),
      succeeded: progress.succeeded,
      failed: progress.failed,
      retried: progress.retried_products,
      // total_jobs was set by the orchestrator at enqueue time
    })
    .eq('id', run.id)
    .eq('status', 'running'); // guard against double-finalize
  if (updateErr) throw updateErr;

  // 1.5. Suppress bogus low prices before the day can be published. Some sites
  //       return a garbage low price for an out-of-stock item WITHOUT an
  //       availability flag (so the persist-layer OOS guard misses it). We
  //       detect those statistical outliers (channel-scoped cross-store /
  //       self-history median) and rewrite them to `out_of_stock` markers so the
  //       client never sees the fake price. Best-effort: never blocks finalize.
  try {
    const flags = await runAnomalySuppression({ runId: run.id });
    if (flags.length > 0) {
      log.warn({ suppressed: flags.length }, 'suppressed anomalous low prices');
    }
  } catch (err) {
    log.error({ err }, 'price-anomaly suppression failed (run still finalized)');
  }

  // 1.6. A mapping whose lifecycle says out of stock or delisted goes back to
  //       'active' when this run found it with a price (after the suppression
  //       above, so a suppressed price doesn't count). Best-effort.
  try {
    const lifecycle = await reactivateLifecycleForRun(run.id);
    if (lifecycle.reactivated > 0) {
      log.info(lifecycle, 'lifecycle back to active after a scraped price');
    }
  } catch (err) {
    log.error({ err }, 'lifecycle reactivation failed (run still finalized)');
  }

  // 2. Per-chain stats (merged with the day's run for recovery runs),
  //    persisted as history for the incident baseline.
  let runStats: RunStats | null = null;
  try {
    runStats = await loadEffectiveRunStats(run.id);
    if (runStats) await recordRunStats(runStats);
  } catch (err) {
    log.error({ err }, 'run stats failed (run still finalized, no alerts/health)');
  }

  if (runStats) {
    // 3. Incidents: only really-broken chains reach Telegram, once per
    //    incident. Transient whole-site failures get a delayed recovery run
    //    first; that run is evaluated on its own finalize.
    try {
      const result = await generateAlertsForRun(runStats);
      log.info({ ...result, isRecoveryRun: runStats.isRecovery }, 'evaluated run incidents');
    } catch (err) {
      log.error({ err }, 'incident evaluation failed (run still finalized)');
    }

    // 4. Update supermarket health flags
    try {
      await updateSupermarketHealth(runStats.stats);
    } catch (err) {
      log.error({ err }, 'health update failed (run still finalized)');
    }
  }

  // 5. Monitoring: data-quality rules over the day's prices, after the
  //    incidents and before publishing. Findings show in Publicación; the rules
  //    marked "al momento" reach Telegram. After the day's main run it also
  //    sends the daily summary, once a day. Never throws (errors go to Sentry).
  await runMonitorAfterRun(run.id);

  log.info(
    {
      total: progress.total_jobs,
      succeeded: progress.succeeded,
      failed: progress.failed,
      retried: progress.retried_products,
    },
    'run finalized',
  );
}

/**
 * One pass of the finalizer. Call from a setInterval, or on demand.
 * Returns how many runs were finalized this pass.
 */
export async function finalizePendingRuns(): Promise<number> {
  const runs = await loadRunningRuns();
  if (runs.length === 0) return 0;

  const now = Date.now();
  let finalized = 0;
  for (const run of runs) {
    const diagnostics = await loadRunDiagnostics(run.id);
    if (!diagnostics) continue;
    const progress = diagnostics.progress;
    if (!isDone(run, progress, now)) continue;
    try {
      await finalizeRun(run, progress);
      finalized += 1;
    } catch (err) {
      logger.error({ err, runId: run.id }, 'failed to finalize run');
    }
  }
  return finalized;
}
