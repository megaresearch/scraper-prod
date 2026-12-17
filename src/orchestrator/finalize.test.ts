/**
 * Finalizing a run: it no longer resets review_status (a recovery published
 * with its day while still running stayed hidden), and it takes back to
 * 'active' the lifecycle of the mappings the run priced, after the anomaly
 * suppression.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = await vi.hoisted(async () => (await import('../shared/testing/fakeDb.js')).createFakeDb());
const calls = vi.hoisted(() => [] as string[]);

vi.mock('../shared/db.js', () => fake.module);
vi.mock('../shared/logger.js', () => {
  const log = { info() {}, warn() {}, error() {}, debug() {}, child: () => log };
  return { logger: log };
});
vi.mock('../shared/runDiagnostics.js', () => ({
  loadRunDiagnostics: async () => ({
    progress: {
      total_jobs: 2,
      distinct_started: 2,
      completed: 2,
      pending: 0,
      succeeded: 2,
      failed: 0,
      running_or_retrying: 0,
      retried_products: 0,
      latest_activity_at: null,
      ms_since_latest_activity: null,
      by_supermarket: {},
    },
  }),
}));
vi.mock('../shared/priceAnomaly.js', () => ({
  runAnomalySuppression: async () => {
    calls.push('anomaly');
    return [];
  },
}));
vi.mock('./lifecycle.js', () => ({
  reactivateLifecycleForRun: async (runId: string) => {
    calls.push(`lifecycle:${runId}`);
    return { candidates: 3, reactivated: 1 };
  },
}));
vi.mock('../alerts/aggregate.js', () => ({
  loadEffectiveRunStats: async () => {
    calls.push('stats');
    return null;
  },
  recordRunStats: async () => {},
  generateAlertsForRun: async () => ({}),
  updateSupermarketHealth: async () => {},
}));
vi.mock('../monitor/pass.js', () => ({ runMonitorAfterRun: async () => {} }));

const { finalizePendingRuns } = await import('./finalize.js');

function run(id: string, reviewStatus: string) {
  return {
    id,
    started_at: new Date().toISOString(),
    status: 'running',
    review_status: reviewStatus,
    published_at: reviewStatus === 'published' ? '2026-11-24T21:27:46.400Z' : null,
    total_jobs: 2,
    metadata: { recovery: true, source_run_id: 'root' },
  };
}

beforeEach(() => {
  calls.length = 0;
  fake.reset({
    scrape_runs: [run('published-while-running', 'published'), run('fresh', 'pending_review')],
  });
});

describe('finalizePendingRuns', () => {
  it('completes the runs without touching their publication', async () => {
    expect(await finalizePendingRuns()).toBe(2);
    const byId = new Map(fake.tables.scrape_runs!.map((r) => [r.id, r]));
    expect(byId.get('published-while-running')).toMatchObject({ status: 'completed', review_status: 'published' });
    expect(byId.get('fresh')).toMatchObject({ status: 'completed', review_status: 'pending_review' });
    for (const write of fake.writes) expect(write.payload).not.toHaveProperty('review_status');
  });

  it('reactivates lifecycles after the anomaly suppression and before the stats', async () => {
    await finalizePendingRuns();
    expect(calls.slice(0, 3)).toEqual(['anomaly', 'lifecycle:published-while-running', 'stats']);
  });
});
