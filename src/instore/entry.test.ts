/** The snapshot of an approved in-store entry: when the wholesale price is an offer. */

import { describe, expect, it, vi } from 'vitest';

vi.mock('../shared/db.js', () => ({ db: {} }));
vi.mock('./resolve.js', () => ({}));

const { buildSnapshotRow } = await import('./entry.js');

const META = { enteredBy: 'Ana', ean: '7790000000017', apiKeyId: null, note: null, visitId: null, location: null };
const row = (price: number, wholesalePrice: number | null): Record<string, unknown> =>
  buildSnapshotRow('sp-1', { price, wholesalePrice, wholesaleMinUnits: 4, noPrice: false }, META);

describe('buildSnapshotRow and the wholesale price', () => {
  it('writes a lower wholesale price as the offer, with its text', () => {
    expect(row(1000, 900)).toMatchObject({ price: 1000, offer_price_1: 900, promotion_1: 'Precio mayorista desde 4 u.' });
  });

  it('writes no offer and no text when it equals the regular', () => {
    expect(row(1000, 1000)).toMatchObject({ price: 1000, offer_price_1: null, promotion_1: null, promotions: [] });
  });

  it('writes no offer above the regular, and keeps the typed price in raw_data (F5.8)', () => {
    const r = row(1000, 1200);
    expect(r).toMatchObject({ price: 1000, offer_price_1: null, promotion_1: null, promotions: [] });
    expect(r.raw_data).toMatchObject({ wholesale_not_below_regular: 1200, wholesale_min_units: 4 });
  });

  it('marks nothing when the wholesale price is lower or equal', () => {
    expect((row(1000, 900).raw_data as Record<string, unknown>).wholesale_not_below_regular).toBeUndefined();
    expect((row(1000, 1000).raw_data as Record<string, unknown>).wholesale_not_below_regular).toBeUndefined();
  });
});
