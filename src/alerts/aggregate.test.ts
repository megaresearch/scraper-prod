/**
 * A recovery's stats are the day's: each product counted once across the
 * day's run and every recovery under it. Adding the recovery's successes to
 * the stored totals counted a product twice when two recoveries retried it,
 * and a recovery of a recovery merged onto already merged totals.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = await vi.hoisted(async () => (await import('../shared/testing/fakeDb.js')).createFakeDb());
vi.mock('../shared/db.js', () => fake.module);
vi.mock('../orchestrator/recovery.js', () => ({
  scheduleSupermarketRecovery: async () => null,
  shouldAutoRecover: () => false,
}));
vi.mock('./incidents.js', () => ({ raiseIncident: async () => ({}), resolveIncident: async () => false }));

const { loadEffectiveRunStats, mergeDayStats, recordRunStats } = await import('./aggregate.js');

const PRODUCTS = Array.from({ length: 10 }, (_, i) => `p${i}`);

function run(id: string, sourceRunId: string | null, stored?: { total: number; succeeded: number; failed: number }) {
  return {
    id,
    started_at: '2026-11-24T09:00:00.000Z',
    finished_at: null,
    status: 'completed',
    review_status: 'pending_review',
    published_at: null,
    total_jobs: 0,
    succeeded: 0,
    failed: 0,
    retried: 0,
    metadata: {
      ...(sourceRunId ? { recovery: true, source_run_id: sourceRunId } : {}),
      by_supermarket: {},
      ...(stored ? { stats_by_supermarket: { mercadolibre: stored } } : {}),
    },
  };
}

let n = 0;
function jobs(runId: string, succeeded: string[], failed: string[]) {
  return [
    ...succeeded.map((p) => ({ status: 'success', p })),
    ...failed.map((p) => ({ status: 'failed', p })),
  ].map(({ status, p }) => ({
    id: `je-${++n}`,
    scrape_run_id: runId,
    supermarket_product_id: p,
    attempt: 1,
    status,
    error_type: status === 'failed' ? 'rate_limited' : null,
    error_message: null,
    error_stack: null,
    tier_used: null,
    duration_ms: 1,
    started_at: '2026-11-24T10:00:00.000Z',
    finished_at: '2026-11-24T10:00:01.000Z',
  }));
}

beforeEach(() => {
  n = 0;
  const [p0, p1, p2, p3, p4, p5, p6, p7, p8, p9] = PRODUCTS as [string, ...string[]] & string[];
  fake.reset({
    supermarkets: [{ id: 'mercadolibre', name: 'Mercado Libre' }],
    supermarket_products: PRODUCTS.map((id) => ({ id, supermarket_id: 'mercadolibre', external_url: null })),
    scrape_runs: [
      // The day's run already holds the totals merged by recovery A (2 + 5).
      run('root', null, { total: 10, succeeded: 7, failed: 3 }),
      run('a', 'root'),
      run('b', 'root'),
      run('a-of-a', 'a'),
    ],
    job_executions: [
      ...jobs('root', [p0!, p1!], [p2!, p3!, p4!, p5!, p6!, p7!, p8!, p9!]),
      ...jobs('a', [p2!, p3!, p4!, p5!, p6!], [p7!, p8!, p9!]),
      // A second retry of the day's run: the same products, one more fixed.
      ...jobs('b', [p2!, p3!, p4!, p5!, p6!, p7!], [p8!, p9!]),
      // A retry of recovery A.
      ...jobs('a-of-a', [p8!], [p9!]),
    ],
  });
});

describe('mergeDayStats', () => {
  it('keeps the stored total and counts each recovered product once', () => {
    const stat = {
      supermarketId: 'mercadolibre',
      supermarketName: 'Mercado Libre',
      total: 8,
      succeeded: 6,
      failed: 2,
      errorTypeCounts: new Map([['rate_limited', 2]]),
      samples: [],
    };
    const [merged] = mergeDayStats(
      [stat],
      { mercadolibre: { total: 10, succeeded: 7, failed: 3 } },
      new Map([['mercadolibre', new Set(['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'])]]),
    );
    expect(merged).toMatchObject({ total: 10, succeeded: 8, failed: 2 });
    expect(merged!.errorTypeCounts.get('rate_limited')).toBe(2);
  });

  it('leaves a chain the day has no totals for as the recovery saw it', () => {
    const stat = {
      supermarketId: 'coto',
      supermarketName: 'Coto',
      total: 3,
      succeeded: 1,
      failed: 2,
      errorTypeCounts: new Map(),
      samples: [],
    };
    expect(mergeDayStats([stat], {}, new Map())[0]).toBe(stat);
  });
});

describe('loadEffectiveRunStats', () => {
  it('a second retry of the day does not count the first one twice', async () => {
    // Before the retry of A ran: root 2 + a 5 + b 1 (the old sum said 7 + 6, capped at 10).
    fake.tables.scrape_runs = fake.tables.scrape_runs!.filter((r) => r.id !== 'a-of-a');
    fake.tables.job_executions = fake.tables.job_executions!.filter((r) => r.scrape_run_id !== 'a-of-a');
    const stats = await loadEffectiveRunStats('b');
    expect(stats?.rootRunId).toBe('root');
    expect(stats?.stats[0]).toMatchObject({ total: 10, succeeded: 8, failed: 2 });
  });

  it('a recovery of a recovery takes the day of the root', async () => {
    const stats = await loadEffectiveRunStats('a-of-a');
    expect(stats?.rootRunId).toBe('root');
    // root 2 + a 5 + b 1 + a-of-a 1
    expect(stats?.stats[0]).toMatchObject({ total: 10, succeeded: 9, failed: 1 });
  });

  it("stores the day's totals on the recovery and on the day's run", async () => {
    const stats = await loadEffectiveRunStats('a-of-a');
    await recordRunStats(stats!);
    const updated = fake.writes.filter((w) => w.op === 'update').flatMap((w) => w.rows.map((r) => r.id));
    expect(updated.sort()).toEqual(['a-of-a', 'root']);
    const root = fake.tables.scrape_runs!.find((r) => r.id === 'root')!;
    expect((root.metadata as { stats_by_supermarket: unknown }).stats_by_supermarket).toEqual({
      mercadolibre: { total: 10, succeeded: 9, failed: 1 },
    });
  });

  it('leaves the day run as it is', async () => {
    const stats = await loadEffectiveRunStats('root');
    expect(stats?.rootRunId).toBeUndefined();
    expect(stats?.stats[0]).toMatchObject({ total: 10, succeeded: 2, failed: 8 });
  });
});
