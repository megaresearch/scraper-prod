/**
 * POST /v1/snapshots/manual over real HTTP, against a simulated database: a
 * price typed for a run lands on the run's day, an offer typed alone takes
 * the last regular of 30 days, and the client promotion columns are filled.
 */

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = await vi.hoisted(async () => (await import('../../shared/testing/fakeDb.js')).createFakeDb());
vi.mock('../../shared/db.js', () => fake.module);

const { snapshotsRouter } = await import('./snapshots.js');
const { errorHandler } = await import('../middleware/errorHandler.js');

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/v1/snapshots', snapshotsRouter);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/snapshots`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const MELI = '44444444-4444-4444-8444-444444444444';
const PRODUCT = '55555555-5555-4555-8555-555555555555';
const ROOT = '66666666-6666-4666-8666-666666666666';
const RECOVERY = '77777777-7777-4777-8777-777777777777';

beforeEach(() => {
  fake.reset({
    supermarket_products: [
      { id: MELI, supermarket_id: 'mercadolibre', product_id: PRODUCT, external_id: 'MLA0000001', is_active: true },
    ],
    scrape_runs: [
      // Sunday's run (06:00 in Buenos Aires) and its recovery.
      { id: ROOT, started_at: '2026-12-20T09:00:00.000Z', status: 'completed', review_status: 'pending_review', metadata: {} },
      {
        id: RECOVERY,
        started_at: '2026-12-20T10:05:00.000Z',
        status: 'completed',
        review_status: 'pending_review',
        metadata: { recovery: true, source_run_id: ROOT },
      },
    ],
    price_snapshots: [
      // Saturday: $3.418 struck, $2.221,69 with the offer.
      {
        id: 11,
        supermarket_product_id: MELI,
        scraped_at: '2026-12-19T09:31:00.000Z',
        status: 'ok',
        price: 2221.69,
        list_price: 3418,
        promotion_1: 'Oferta MercadoLibre',
        offer_price_1: 2221.69,
        raw_data: { source: 'ecomodico_pdp' },
      },
    ],
  });
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

async function manual(body: unknown) {
  const res = await fetch(`${base}/manual`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as { data?: Record<string, unknown> } };
}

const inserted = () => fake.tables.price_snapshots!.filter((r) => r.raw_data && (r.raw_data as { source?: string }).source === 'manual');

describe('POST /v1/snapshots/manual: the day', () => {
  it('typed the same day, keeps the real time', async () => {
    vi.setSystemTime(new Date('2026-12-20T15:00:00.000Z'));
    const { status } = await manual({ supermarket_product_id: MELI, scrape_run_id: ROOT, price: 3418 });
    expect(status).toBe(201);
    expect(inserted()[0]).toMatchObject({ scraped_at: '2026-12-20T15:00:00.000Z', price: 3418, list_price: null });
  });

  it("typed days later, lands at the end of the run's day (it resolves that day's gap)", async () => {
    vi.setSystemTime(new Date('2026-12-21T13:00:00.000Z'));
    const { status } = await manual({ supermarket_product_id: MELI, scrape_run_id: ROOT, price: 3418 });
    expect(status).toBe(201);
    expect(inserted()[0]!.scraped_at).toBe('2026-12-20T23:59:59.999Z');
  });

  it("a recovery's price lands on its root's day too", async () => {
    vi.setSystemTime(new Date('2026-12-22T13:00:00.000Z'));
    await manual({ supermarket_product_id: MELI, scrape_run_id: RECOVERY, price: 3418 });
    expect(inserted()[0]!.scraped_at).toBe('2026-12-20T23:59:59.999Z');
  });

  it('without a run, lands now', async () => {
    vi.setSystemTime(new Date('2026-12-21T13:00:00.000Z'));
    await manual({ supermarket_product_id: MELI, price: 3418 });
    expect(inserted()[0]!.scraped_at).toBe('2026-12-21T13:00:00.000Z');
  });

  it('answers 404 for a run that does not exist, and writes nothing', async () => {
    vi.setSystemTime(new Date('2026-12-21T13:00:00.000Z'));
    const { status } = await manual({
      supermarket_product_id: MELI,
      scrape_run_id: '88888888-8888-4888-8888-888888888888',
      price: 3418,
    });
    expect(status).toBe(404);
    expect(inserted()).toHaveLength(0);
  });
});

describe('POST /v1/snapshots/manual: the offer typed alone', () => {
  const offerOnly = (price: number) => ({
    supermarket_product_id: MELI,
    scrape_run_id: ROOT,
    price,
    offer_only: true,
    promotions: [{ type: 'discount', description: 'Precio con descuento' }],
  });

  it('takes the last regular of 30 days before the run day and fills the client columns', async () => {
    vi.setSystemTime(new Date('2026-12-21T13:00:00.000Z'));
    const { status, json } = await manual(offerOnly(2900));
    expect(status).toBe(201);
    expect(json.data!.manual_regular).toEqual({ source: 'history', regular: 3418, scraped_at: '2026-12-19T09:31:00.000Z' });
    expect(inserted()[0]).toMatchObject({
      price: 2900,
      list_price: 3418,
      promotion_1: 'Precio con descuento',
      offer_price_1: 2900,
      raw_data: {
        source: 'manual',
        offer_only: true,
        regular_from_history: { regular: 3418, snapshot_id: 11, reason: 'manual_offer' },
      },
    });
  });

  it('the same price as the last regular is stored as the regular, without the discount', async () => {
    vi.setSystemTime(new Date('2026-12-21T13:00:00.000Z'));
    const { json } = await manual(offerOnly(3418));
    expect(json.data!.manual_regular).toMatchObject({ source: 'offer_is_regular', last_regular: 3418 });
    expect(inserted()[0]).toMatchObject({ price: 3418, list_price: null, promotion_1: null, promotions: [] });
  });

  it('with no regular in the window, the regular goes empty', async () => {
    fake.tables.price_snapshots!.length = 0;
    vi.setSystemTime(new Date('2026-12-21T13:00:00.000Z'));
    const { json } = await manual(offerOnly(2900));
    expect(json.data!.manual_regular).toEqual({ source: 'missing' });
    expect(inserted()[0]).toMatchObject({
      price: 2900,
      list_price: null,
      offer_price_1: 2900,
      raw_data: { offer_only: true, regular_missing: true },
    });
  });

  it('refuses an offer alone that also brings a regular', async () => {
    vi.setSystemTime(new Date('2026-12-21T13:00:00.000Z'));
    const { status } = await manual({ ...offerOnly(2900), list_price: 3418 });
    expect(status).toBe(400);
    expect(inserted()).toHaveLength(0);
  });
});

describe('POST /v1/snapshots/manual: regular and discount typed', () => {
  it('fills Promoción_1 and the offer from the typed discount', async () => {
    vi.setSystemTime(new Date('2026-12-20T15:00:00.000Z'));
    await manual({
      supermarket_product_id: MELI,
      scrape_run_id: ROOT,
      price: 2900,
      list_price: 3418,
      promotions: [{ type: 'discount', description: '15.2% de descuento', discountPct: 15.2, offerPrice: 2900 }],
    });
    expect(inserted()[0]).toMatchObject({
      price: 2900,
      list_price: 3418,
      promotion_1: '15.2% de descuento',
      offer_price_1: 2900,
      unit_discount: 0.152,
    });
    expect(inserted()[0]!.raw_data).not.toHaveProperty('offer_only');
  });
});
