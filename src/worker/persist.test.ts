/**
 * recordJobSuccess writes an adapter's unparsed offer into
 * price_snapshots.raw_data.unparsed_offer, next to the other marks, and
 * never turns it into a price.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScrapeResult } from '../adapters/types.js';
import { recordJobSuccess } from './persist.js';

const inserted = vi.hoisted(() => [] as Array<{ table: string; row: Record<string, unknown> }>);

vi.mock('../shared/db.js', () => ({
  db: {
    from: (table: string) => ({
      insert: (row: Record<string, unknown>) => {
        inserted.push({ table, row });
        return Promise.resolve({ error: null });
      },
      update: () => ({ eq: () => Promise.resolve({ error: null }) }),
    }),
  },
}));

function result(extra: Partial<ScrapeResult>): ScrapeResult {
  return {
    price: 4006,
    inStock: true,
    currency: 'ARS',
    tierUsed: 'html',
    promotions: [],
    rawData: {},
    ...extra,
  };
}

async function snapshotFor(r: ScrapeResult): Promise<Record<string, unknown>> {
  await recordJobSuccess({
    jobExecutionId: 'job-1',
    scrapeRunId: 'run-1',
    supermarketProductId: 'sp-1',
    supermarketId: 'la-reina',
    productId: 'p-1',
    result: r,
    durationMs: 10,
  });
  const row = inserted.find((i) => i.table === 'price_snapshots')?.row;
  if (!row) throw new Error('no snapshot inserted');
  return row;
}

beforeEach(() => {
  inserted.length = 0;
});

describe('recordJobSuccess and unparsed offers', () => {
  const offer = { kind: 'la-reina-oferta-det' as const, detail: '2x1 en Lavandinas' };

  it('stores the mark in raw_data and leaves the prices alone', async () => {
    const row = await snapshotFor(result({ unparsedOffer: offer }));
    expect(row.raw_data).toEqual({ zoneUsed: 'default', unparsed_offer: offer });
    expect(row).toMatchObject({
      status: 'ok',
      price: 4006,
      list_price: null,
      offer_price_1: null,
      promotion_1: null,
    });
  });

  it('keeps the mark on an out-of-stock reading too', async () => {
    const row = await snapshotFor(
      result({ inStock: false, unparsedOffer: { kind: 'la-genovesa-promo-type', detail: 'tipo=1 promo=812' } }),
    );
    expect(row.status).toBe('out_of_stock');
    expect((row.raw_data as Record<string, unknown>).unparsed_offer).toEqual({
      kind: 'la-genovesa-promo-type',
      detail: 'tipo=1 promo=812',
    });
  });

  it('adds nothing when the adapter saw no offer', async () => {
    const row = await snapshotFor(result({}));
    expect(row.raw_data).toEqual({ zoneUsed: 'default' });
  });
});
