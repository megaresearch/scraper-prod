/**
 * A mapping's lifecycle ('out_of_stock' / 'delisted') goes back to 'active'
 * when a run of the scraper saves a price for it after the lifecycle was set;
 * an operator's marker, a phantom or a typed price never does.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = await vi.hoisted(async () => (await import('../shared/testing/fakeDb.js')).createFakeDb());
vi.mock('../shared/db.js', () => fake.module);

const { isScrapedPrice, mappingsToReactivate, reactivateLifecycleForRun, reactivationNote } = await import(
  './lifecycle.js'
);

function row(over: Record<string, unknown>) {
  return {
    supermarket_product_id: 'sp-1',
    scrape_run_id: 'run-1',
    scraped_at: '2026-12-10T09:10:00.000Z',
    status: 'ok',
    price: 7389,
    tier_used: 'html',
    ...over,
  };
}

function lifecycle(id: string, status: string, changedAt: string | null = '2026-12-01T00:00:00.000Z') {
  return { id, lifecycle_status: status, lifecycle_changed_at: changedAt, lifecycle_note: 'a mano' };
}

describe('isScrapedPrice', () => {
  it('takes an ok row the scraper loaded with a price', () => {
    expect(isScrapedPrice(row({}))).toBe(true);
    expect(isScrapedPrice(row({ price: '7389.00' }))).toBe(true);
  });

  it.each([
    ['out of stock', { status: 'out_of_stock', price: null }],
    ['no price', { price: null }],
    ['a zero price', { price: 0 }],
    ['a marker', { tier_used: 'marker' }],
    ['a phantom', { tier_used: 'phantom' }],
    ['a typed or copied price', { tier_used: 'manual' }],
  ])('ignores %s', (_label, over) => {
    expect(isScrapedPrice(row(over))).toBe(false);
  });
});

describe('mappingsToReactivate', () => {
  it('reactivates a lifecycle with a later scraped price, and nothing else', () => {
    const ids = mappingsToReactivate(
      [
        lifecycle('oos', 'out_of_stock'),
        lifecycle('delisted', 'delisted'),
        lifecycle('set-after-price', 'out_of_stock', '2026-12-10T12:00:00.000Z'),
        lifecycle('no-date', 'out_of_stock', null),
        lifecycle('active', 'active'),
        lifecycle('no-price', 'out_of_stock'),
      ],
      [
        row({ supermarket_product_id: 'oos' }),
        row({ supermarket_product_id: 'delisted' }),
        row({ supermarket_product_id: 'set-after-price' }),
        row({ supermarket_product_id: 'no-date' }),
        row({ supermarket_product_id: 'active' }),
        row({ supermarket_product_id: 'no-price', tier_used: 'manual' }),
      ],
    );
    expect(ids.sort()).toEqual(['delisted', 'no-date', 'oos']);
  });
});

describe('reactivateLifecycleForRun', () => {
  beforeEach(() => {
    fake.reset({
      supermarket_products: [
        lifecycle('priced-here', 'out_of_stock'),
        lifecycle('priced-elsewhere', 'out_of_stock'),
        lifecycle('flagged-here', 'delisted'),
        lifecycle('still-oos', 'out_of_stock'),
        lifecycle('fine', 'active'),
      ],
      price_snapshots: [
        row({ supermarket_product_id: 'priced-here' }),
        row({ supermarket_product_id: 'priced-elsewhere', scrape_run_id: 'run-2' }),
        row({ supermarket_product_id: 'flagged-here', status: 'not_found', price: null, tier_used: 'marker' }),
        row({ supermarket_product_id: 'still-oos', status: 'out_of_stock', price: null }),
        row({ supermarket_product_id: 'fine' }),
      ],
    });
  });

  it("takes back to active only this run's priced mappings, in one update with a note", async () => {
    const result = await reactivateLifecycleForRun('run-1');
    expect(result).toEqual({ candidates: 4, reactivated: 1 });

    const byId = new Map(fake.tables.supermarket_products!.map((m) => [m.id, m]));
    expect(byId.get('priced-here')).toMatchObject({
      lifecycle_status: 'active',
      lifecycle_note: reactivationNote('run-1'),
    });
    expect(byId.get('priced-here')!.lifecycle_changed_at).not.toBe('2026-12-01T00:00:00.000Z');
    for (const id of ['priced-elsewhere', 'still-oos']) expect(byId.get(id)!.lifecycle_status).toBe('out_of_stock');
    expect(byId.get('flagged-here')!.lifecycle_status).toBe('delisted');

    const updates = fake.writes.filter((w) => w.op === 'update');
    expect(updates).toHaveLength(1);
  });

  it('writes nothing when no mapping got a price', async () => {
    const result = await reactivateLifecycleForRun('run-3');
    expect(result.reactivated).toBe(0);
    expect(fake.writes).toHaveLength(0);
  });

  it('keeps the note short and tied to the run', () => {
    expect(reactivationNote('d125033c-7a09-447d-ac35-d1f14428b132')).toBe(
      'Automático: la corrida d125033c trajo precio',
    );
  });
});
