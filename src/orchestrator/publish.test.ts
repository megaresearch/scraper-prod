/**
 * Publication of a day: the lifecycle only on content errors, the gaps of the
 * whole recovery tree (a recovery of a recovery included), a gap resolved only
 * by a row of the same day, the error each gap shows, and markers stamped on
 * the day they describe.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = await vi.hoisted(async () => (await import('../shared/testing/fakeDb.js')).createFakeDb());
vi.mock('../shared/db.js', () => fake.module);
vi.mock('../revistas/summary.js', () => ({
  revistaRunSummary: async () => ({
    pending_magazines: 0,
    approved_today: 0,
    carried_today: 0,
    products_today: 0,
    by_chain: [],
  }),
}));

const {
  computeRunReview,
  isFailedAttempt,
  latestFailureByProduct,
  markerStatusForGap,
  publishRun,
  resolvedMappings,
  shortErrorMessage,
  SNAPSHOT_STATUSES,
} = await import('./publish.js');
const { utcDayOf } = await import('../shared/runFamily.js');

const DAY = utcDayOf('2026-11-24T09:00:00.000Z');

describe('markerStatusForGap', () => {
  it.each([
    // lifecycle, error, status
    ['out_of_stock', 'rate_limited', 'scrape_failed'],
    ['out_of_stock', 'network_error', 'scrape_failed'],
    ['out_of_stock', 'selector_failed', 'scrape_failed'],
    ['delisted', 'auth_required', 'scrape_failed'],
    ['out_of_stock', null, 'scrape_failed'],
    ['out_of_stock', 'product_not_found', 'out_of_stock'],
    ['out_of_stock', 'region_unavailable', 'scrape_failed'],
    ['out_of_stock', 'price_missing', 'scrape_failed'],
    ['delisted', 'region_unavailable', 'delisted'],
    ['delisted', 'price_missing', 'delisted'],
    ['active', 'product_not_found', 'not_found'],
    ['active', 'region_unavailable', 'scrape_failed'],
    ['active', 'price_missing', 'scrape_failed'],
    ['active', 'site_server_error', 'scrape_failed'],
    [null, 'product_not_found', 'not_found'],
  ])('lifecycle %s and error %s → %s', (lifecycle, error, status) => {
    expect(markerStatusForGap(lifecycle, error)).toBe(status);
  });

  it('publishes a product without a price as not found only at the chains that asked for it', () => {
    expect(markerStatusForGap('active', 'price_missing', 'la-genovesa')).toBe('not_found');
    expect(markerStatusForGap(null, 'price_missing', 'la-genovesa')).toBe('not_found');
    expect(markerStatusForGap('out_of_stock', 'price_missing', 'la-genovesa')).toBe('out_of_stock');
    expect(markerStatusForGap('delisted', 'price_missing', 'la-genovesa')).toBe('delisted');
    // Only a missing price: a zone that hides it, or a load failure, stays as everywhere.
    expect(markerStatusForGap('active', 'region_unavailable', 'la-genovesa')).toBe('scrape_failed');
    expect(markerStatusForGap('active', 'rate_limited', 'la-genovesa')).toBe('scrape_failed');
    // The other chains keep the rule of 16/12: no row that day.
    expect(markerStatusForGap('active', 'price_missing', 'another-chain')).toBe('scrape_failed');
    expect(markerStatusForGap('active', 'price_missing', null)).toBe('scrape_failed');
    expect(markerStatusForGap('active', 'price_missing')).toBe('scrape_failed');
  });

  it('only gives statuses the database accepts (migration 047)', () => {
    for (const lifecycle of ['active', 'out_of_stock', 'delisted']) {
      for (const error of ['product_not_found', 'rate_limited', null]) {
        expect(SNAPSHOT_STATUSES).toContain(markerStatusForGap(lifecycle, error));
      }
    }
  });
});

function attempt(over: Partial<Parameters<typeof isFailedAttempt>[0]> & Record<string, unknown>) {
  return {
    supermarket_product_id: 'p1',
    scrape_run_id: 'root',
    status: 'failed',
    attempt: 1,
    error_type: 'rate_limited',
    error_message: 'blocked',
    started_at: '2026-11-24T09:00:00.000Z',
    ...over,
  };
}

describe('latestFailureByProduct', () => {
  it('takes the last failed attempt, across runs', () => {
    const latest = latestFailureByProduct([
      attempt({ error_type: 'selector_failed', started_at: '2026-11-24T09:00:00.000Z' }),
      attempt({ scrape_run_id: 'rec', error_type: 'rate_limited', started_at: '2026-11-24T13:00:00.000Z' }),
    ]);
    expect(latest.get('p1')?.error_type).toBe('rate_limited');
  });

  it('counts a retried attempt with its error, never a running one or a success', () => {
    expect(isFailedAttempt({ status: 'retrying', error_type: 'network_error' })).toBe(true);
    expect(isFailedAttempt({ status: 'retrying', error_type: null })).toBe(false);
    expect(isFailedAttempt({ status: 'success', error_type: null })).toBe(false);
    const latest = latestFailureByProduct([
      attempt({ status: 'retrying', attempt: 1, error_type: 'network_error', started_at: '2026-11-24T09:00:00.000Z' }),
      attempt({ status: 'retrying', attempt: 2, error_type: null, started_at: '2026-11-24T09:05:00.000Z' }),
    ]);
    expect(latest.get('p1')?.error_type).toBe('network_error');
  });

  it('prefers an attempt of the day under review over a later day', () => {
    const latest = latestFailureByProduct(
      [
        attempt({ error_type: 'product_not_found', started_at: '2026-11-24T09:00:00.000Z' }),
        attempt({ scrape_run_id: 'late', error_type: 'rate_limited', started_at: '2026-11-26T09:00:00.000Z' }),
      ],
      DAY,
    );
    expect(latest.get('p1')?.error_type).toBe('product_not_found');
  });
});

describe('resolvedMappings', () => {
  it('counts a row of the same day, and a run marker of any day', () => {
    const resolved = resolvedMappings(
      [
        { supermarket_product_id: 'same-day', scraped_at: '2026-11-24T17:00:00.000Z', source: null },
        { supermarket_product_id: 'next-day', scraped_at: '2026-11-25T12:00:00.000Z', source: null },
        { supermarket_product_id: 'late-flag', scraped_at: '2026-11-26T12:00:00.000Z', source: 'operator_flag' },
        { supermarket_product_id: 'late-manual', scraped_at: '2026-11-26T12:00:00.000Z', source: 'manual' },
      ],
      DAY,
    );
    expect([...resolved].sort()).toEqual(['late-flag', 'same-day']);
  });
});

describe('shortErrorMessage', () => {
  it('keeps one short line', () => {
    expect(shortErrorMessage('  HTTP 429\n  from   proxy ')).toBe('HTTP 429 from proxy');
    expect(shortErrorMessage('x'.repeat(500))).toHaveLength(200);
    expect(shortErrorMessage('')).toBeNull();
    expect(shortErrorMessage(null)).toBeNull();
  });
});

// =============================================================================
// A day with a recovery of a recovery, against a simulated database
// =============================================================================

function run(id: string, startedAt: string, sourceRunId?: string, review = 'pending_review') {
  return {
    id,
    started_at: startedAt,
    finished_at: startedAt,
    status: 'completed',
    review_status: review,
    published_at: review === 'published' ? '2026-11-24T21:00:00.000Z' : null,
    published_by: review === 'published' ? 'first' : null,
    total_jobs: sourceRunId ? 1 : 6,
    succeeded: 0,
    failed: 0,
    retried: 0,
    metadata: sourceRunId
      ? { recovery: true, source_run_id: sourceRunId, by_supermarket: { mercadolibre: 1 } }
      : { by_supermarket: { mercadolibre: 6 } },
  };
}

let jobId = 0;
function job(runId: string, mapping: string, status: string, startedAt: string, errorType: string | null = null) {
  jobId += 1;
  return {
    id: `je-${jobId}`,
    scrape_run_id: runId,
    supermarket_product_id: mapping,
    attempt: 1,
    status,
    error_type: errorType,
    error_message: errorType ? `${errorType} on ${runId}` : null,
    error_stack: null,
    tier_used: status === 'success' ? 'html' : null,
    duration_ms: 10,
    started_at: startedAt,
    finished_at: startedAt,
  };
}

function snap(mapping: string, runId: string, scrapedAt: string, status = 'ok', source?: string) {
  return {
    supermarket_product_id: mapping,
    scrape_run_id: runId,
    scraped_at: scrapedAt,
    status,
    price: status === 'ok' ? 100 : null,
    tier_used: source ? 'marker' : 'html',
    raw_data: source ? { source } : {},
  };
}

function mapping(id: string, lifecycle: string) {
  return {
    id,
    supermarket_id: 'mercadolibre',
    external_url: `https://example.test/${id}`,
    lifecycle_status: lifecycle,
    products: { name: `Producto ${id}`, ean: '779' },
  };
}

function seed() {
  jobId = 0;
  fake.reset({
    scrape_runs: [
      run('root', '2026-11-24T09:00:00.000Z'),
      run('rec', '2026-11-24T13:00:00.000Z', 'root', 'published'),
      run('rec-of-rec', '2026-11-24T16:55:00.000Z', 'rec'),
      run('next-day', '2026-11-25T12:00:00.000Z', 'root'),
    ],
    supermarket_products: [
      mapping('fixed-by-chain', 'out_of_stock'),
      mapping('fixed-next-day', 'active'),
      mapping('blocked-later', 'out_of_stock'),
      mapping('content-oos', 'out_of_stock'),
      mapping('flagged-late', 'active'),
      mapping('priced', 'active'),
    ],
    job_executions: [
      job('root', 'fixed-by-chain', 'failed', '2026-11-24T09:01:00.000Z', 'rate_limited'),
      job('root', 'fixed-next-day', 'failed', '2026-11-24T09:02:00.000Z', 'product_not_found'),
      job('root', 'blocked-later', 'failed', '2026-11-24T09:03:00.000Z', 'region_unavailable'),
      job('root', 'content-oos', 'failed', '2026-11-24T09:04:00.000Z', 'product_not_found'),
      job('root', 'flagged-late', 'failed', '2026-11-24T09:05:00.000Z', 'network_error'),
      job('root', 'priced', 'success', '2026-11-24T09:06:00.000Z'),
      job('rec', 'fixed-by-chain', 'failed', '2026-11-24T13:01:00.000Z', 'rate_limited'),
      job('rec', 'blocked-later', 'failed', '2026-11-24T13:02:00.000Z', 'rate_limited'),
      job('rec-of-rec', 'fixed-by-chain', 'success', '2026-11-24T16:56:00.000Z'),
      job('next-day', 'fixed-next-day', 'success', '2026-11-25T12:01:00.000Z'),
    ],
    price_snapshots: [
      snap('priced', 'root', '2026-11-24T09:06:00.000Z'),
      snap('fixed-by-chain', 'rec-of-rec', '2026-11-24T16:56:00.000Z'),
      snap('fixed-next-day', 'next-day', '2026-11-25T12:01:00.000Z'),
      // Flagged on Monday under the old stamping: still the decision on the gap.
      snap('flagged-late', 'root', '2026-11-26T10:00:00.000Z', 'not_found', 'operator_flag'),
    ],
  });
}

beforeEach(() => {
  seed();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-26T10:00:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('computeRunReview over the recovery tree', () => {
  it('sees a recovery of a recovery, and only same-day rows resolve a gap', async () => {
    const review = await computeRunReview('root');
    expect(review.recovery_run_ids).toEqual(['rec', 'rec-of-rec', 'next-day']);
    expect(review.day).toBe('2026-11-24');
    expect(review.coverage).toMatchObject({ succeeded: 1, resolved_by_fix: 2, gaps: 3 });
    expect(review.gaps.map((g) => g.supermarket_product_id).sort()).toEqual([
      'blocked-later',
      'content-oos',
      'fixed-next-day',
    ]);
  });

  it('shows the last failed attempt of the day, and its kind', async () => {
    const review = await computeRunReview('root');
    const byId = new Map(review.gaps.map((g) => [g.supermarket_product_id, g]));
    expect(byId.get('blocked-later')).toMatchObject({
      error_type: 'rate_limited',
      error_message: 'rate_limited on rec',
      error_kind: 'load',
      lifecycle_status: 'out_of_stock',
      resolved_status: 'scrape_failed',
    });
    expect(byId.get('content-oos')).toMatchObject({
      error_type: 'product_not_found',
      error_kind: 'content',
      resolved_status: 'out_of_stock',
    });
    expect(byId.get('fixed-next-day')).toMatchObject({
      error_type: 'product_not_found',
      resolved_status: 'not_found',
    });
  });

  it('reviews the day when asked for one of its recoveries', async () => {
    const review = await computeRunReview('rec-of-rec');
    expect(review.run.id).toBe('root');
    expect(review.gaps).toHaveLength(3);
  });
});

describe('publishRun', () => {
  it('asks before publishing gaps', async () => {
    const result = await publishRun({ runId: 'root', publishedBy: 'op' });
    expect(result).toMatchObject({ published: false, gaps: 3 });
    expect(fake.writes).toHaveLength(0);
  });

  it('publishes the whole tree from any of its runs, markers stamped on the day', async () => {
    const result = await publishRun({ runId: 'rec-of-rec', publishedBy: 'op', force: true });
    expect(result).toMatchObject({
      published: true,
      root_run_id: 'root',
      markers_inserted: 3,
      published_run_ids: ['root', 'rec', 'rec-of-rec', 'next-day'],
    });

    const insert = fake.writes.find((w) => w.table === 'price_snapshots' && w.op === 'insert')!;
    expect(insert.rows).toHaveLength(3);
    for (const row of insert.rows) {
      expect(row).toMatchObject({ scrape_run_id: 'root', scraped_at: '2026-11-24T23:59:59.999Z', price: null });
    }
    const blocked = insert.rows.find((r) => r.supermarket_product_id === 'blocked-later')!;
    expect(blocked.status).toBe('scrape_failed');
    expect(blocked.raw_data).toEqual({
      source: 'publish_reconcile',
      error_type: 'rate_limited',
      error_message: 'rate_limited on rec',
      note: null,
    });

    const runs = new Map(fake.tables.scrape_runs!.map((r) => [r.id, r]));
    for (const id of ['root', 'rec-of-rec', 'next-day']) {
      expect(runs.get(id)).toMatchObject({ review_status: 'published', published_by: 'op' });
    }
    // Already published: keeps its first publication.
    expect(runs.get('rec')).toMatchObject({ review_status: 'published', published_by: 'first' });
  });

  it('publishes a recovery that finished after its day went out, without new markers', async () => {
    await publishRun({ runId: 'root', publishedBy: 'op', force: true });
    fake.tables.scrape_runs!.push({
      ...run('late', '2026-11-24T22:00:00.000Z', 'rec-of-rec'),
    });
    fake.writes.length = 0;

    const again = await publishRun({ runId: 'late', publishedBy: 'op2' });
    expect(again).toMatchObject({ published: true, markers_inserted: 0 });
    expect(fake.tables.scrape_runs!.find((r) => r.id === 'late')).toMatchObject({
      review_status: 'published',
      published_by: 'op2',
    });
    expect(fake.tables.scrape_runs!.find((r) => r.id === 'root')).toMatchObject({ published_by: 'op' });
  });
});
