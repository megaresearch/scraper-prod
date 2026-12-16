/**
 * POST /v1/runs/:id/snapshots/flag over real HTTP, against a simulated
 * database: the same request as before, and each marker now keeps the error
 * of the product's last failed attempt of the day (in the run or a recovery
 * under it), and lands on the run's day even when flagged days later.
 */

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = await vi.hoisted(async () => (await import('../../shared/testing/fakeDb.js')).createFakeDb());
vi.mock('../../shared/db.js', () => fake.module);
vi.mock('../../shared/queue.js', () => ({ defaultJobOptions: () => ({}), getQueue: () => ({ addBulk: async () => [] }) }));
vi.mock('../../shared/priceOutliers.js', () => ({ computeRunPriceOutliers: async () => ({}) }));
vi.mock('../../shared/promoHealthQuery.js', () => ({ computeRunPromoHealth: async () => ({}) }));

const { runsRouter } = await import('./runs.js');
const { errorHandler } = await import('../middleware/errorHandler.js');

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/v1/runs', runsRouter);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/runs`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const SP_BLOCKED = '11111111-1111-4111-8111-111111111111';
const SP_GONE = '22222222-2222-4222-8222-222222222222';
const SP_PRICED = '33333333-3333-4333-8333-333333333333';

function job(runId: string, mapping: string, status: string, startedAt: string, errorType: string | null, message?: string) {
  return {
    id: `${runId}-${mapping}-${startedAt}`,
    scrape_run_id: runId,
    supermarket_product_id: mapping,
    attempt: 1,
    status,
    error_type: errorType,
    error_message: message ?? null,
    started_at: startedAt,
  };
}

beforeEach(() => {
  fake.reset({
    scrape_runs: [
      { id: 'root', started_at: '2026-11-21T09:00:00.000Z', status: 'completed', review_status: 'pending_review', metadata: {} },
      {
        id: 'rec',
        started_at: '2026-11-21T13:00:00.000Z',
        status: 'completed',
        review_status: 'pending_review',
        metadata: { recovery: true, source_run_id: 'root' },
      },
    ],
    job_executions: [
      job('root', SP_BLOCKED, 'failed', '2026-11-21T09:01:00.000Z', 'product_not_found', '404'),
      job('rec', SP_BLOCKED, 'retrying', '2026-11-21T13:01:00.000Z', 'rate_limited', 'HTTP 429\n   captcha page'),
      job('root', SP_GONE, 'failed', '2026-11-21T09:02:00.000Z', 'product_not_found', 'redirect to home'),
      job('root', SP_PRICED, 'success', '2026-11-21T09:03:00.000Z', null),
    ],
    price_snapshots: [],
    supermarket_products: [SP_BLOCKED, SP_GONE, SP_PRICED].map((id) => ({
      id,
      lifecycle_status: 'active',
      lifecycle_note: null,
      lifecycle_changed_at: null,
    })),
  });
  // Flagged on Monday, for Friday's run.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-24T12:00:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

async function flag(runId: string, body: unknown) {
  const res = await fetch(`${base}/${runId}/snapshots/flag`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe('POST /v1/runs/:id/snapshots/flag', () => {
  it('keeps the last failed attempt of the day on each marker, on the run day', async () => {
    const { status, json } = await flag('root', {
      status: 'not_found',
      supermarket_product_ids: [SP_BLOCKED, SP_GONE, SP_PRICED, SP_GONE],
      note: 'revisado',
    });
    expect(status).toBe(200);
    expect(json.data).toEqual({ inserted: 3, lifecycle_updated: 0 });

    const rows = new Map(fake.tables.price_snapshots!.map((r) => [r.supermarket_product_id, r]));
    expect(rows.get(SP_BLOCKED)).toMatchObject({
      scrape_run_id: 'root',
      status: 'not_found',
      scraped_at: '2026-11-21T23:59:59.999Z',
      raw_data: { source: 'operator_flag', error_type: 'rate_limited', error_message: 'HTTP 429 captcha page', note: 'revisado' },
    });
    expect(rows.get(SP_GONE)!.raw_data).toMatchObject({ error_type: 'product_not_found', error_message: 'redirect to home' });
    // A product without a failed attempt (an operator overriding a price) keeps no error.
    expect(rows.get(SP_PRICED)!.raw_data).toMatchObject({ error_type: null, error_message: null });
  });

  it('flags on a recovery look at the whole day too', async () => {
    await flag('rec', { status: 'not_found', supermarket_product_ids: [SP_GONE] });
    expect(fake.tables.price_snapshots![0]).toMatchObject({
      scrape_run_id: 'rec',
      raw_data: { error_type: 'product_not_found' },
    });
  });

  it('still pins the lifecycle when asked', async () => {
    const { json } = await flag('root', {
      status: 'out_of_stock',
      supermarket_product_ids: [SP_GONE],
      set_lifecycle: true,
    });
    expect(json.data).toEqual({ inserted: 1, lifecycle_updated: 1 });
    expect(fake.tables.supermarket_products!.find((m) => m.id === SP_GONE)).toMatchObject({
      lifecycle_status: 'out_of_stock',
    });
  });

  it('answers 404 for a run that does not exist', async () => {
    const { status } = await flag('nope', { status: 'not_found', supermarket_product_ids: [SP_GONE] });
    expect(status).toBe(404);
    expect(fake.tables.price_snapshots).toHaveLength(0);
  });
});
