import { describe, expect, it } from 'vitest';
import { manualPricing, toPromotion } from './manualSnapshot.js';

// A Mercado Libre page with $3.418 struck on 19/12.
const last = { regular: 3418, snapshotId: 11, scrapedAt: '2026-12-19T09:31:00Z' };
const discount = { type: 'discount', description: 'Precio con descuento' };

describe('manualPricing: regular typed', () => {
  it('fills the client columns from the typed discount (Promoción_1 used to stay empty)', () => {
    const out = manualPricing({
      price: 20494,
      listPrice: 23452,
      promotions: [{ type: 'discount', description: '12.6% de descuento', discountPct: 12.6 }],
      offerOnly: false,
      history: null,
    });
    expect(out).toMatchObject({ price: 20494, listPrice: 23452, marks: {}, regular: { source: 'typed' } });
    expect(out.flat).toMatchObject({ promotion_1: '12.6% de descuento', offer_price_1: 20494, unit_discount: 0.126 });
  });

  it('a regular alone has no promotion columns', () => {
    const out = manualPricing({ price: 3418, listPrice: null, promotions: [], offerOnly: false, history: last });
    expect(out.listPrice).toBeNull();
    expect(out.flat).toEqual({
      promotion_1: null,
      promotion_2: null,
      offer_price_1: null,
      offer_price_2: null,
      unit_discount: null,
    });
  });
});

describe('manualPricing: offer only', () => {
  it('takes the last regular of 30 days when it is higher, and prices the promotion with the offer', () => {
    const out = manualPricing({ price: 2900, listPrice: null, promotions: [discount], offerOnly: true, history: last });
    expect(out.listPrice).toBe(3418);
    expect(out.promotions).toEqual([{ ...discount, offerPrice: 2900, discountPct: 15.2 }]);
    expect(out.marks).toEqual({
      offer_only: true,
      regular_from_history: { regular: 3418, snapshot_id: 11, scraped_at: '2026-12-19T09:31:00Z', reason: 'manual_offer' },
    });
    expect(out.flat).toMatchObject({ promotion_1: 'Precio con descuento', offer_price_1: 2900 });
    expect(out.regular).toEqual({ source: 'history', regular: 3418, scraped_at: '2026-12-19T09:31:00Z' });
  });

  it('with no regular in the window, the regular goes empty and the offer is the typed price', () => {
    const out = manualPricing({ price: 2900, listPrice: null, promotions: [discount], offerOnly: true, history: null });
    expect(out.listPrice).toBeNull();
    expect(out.marks).toEqual({ offer_only: true, regular_missing: true });
    expect(out.flat).toMatchObject({ promotion_1: 'Precio con descuento', offer_price_1: 2900 });
    expect(out.regular).toEqual({ source: 'missing' });
  });

  it('when the last regular is not higher, the typed price is the regular and goes without the discount', () => {
    const out = manualPricing({ price: 3418, listPrice: null, promotions: [discount], offerOnly: true, history: last });
    expect(out.listPrice).toBeNull();
    expect(out.promotions).toEqual([]);
    expect(out.flat.promotion_1).toBeNull();
    expect(out.marks).toEqual({
      offer_only: true,
      offer_not_below_regular: { regular: 3418, snapshot_id: 11, scraped_at: '2026-12-19T09:31:00Z' },
    });
    expect(out.regular).toEqual({ source: 'offer_is_regular', last_regular: 3418, scraped_at: '2026-12-19T09:31:00Z' });
  });

  it('keeps a price the operator gave the promotion', () => {
    const own = { type: 'discount', description: '2x1', offerPrice: 1709 };
    const out = manualPricing({ price: 3418, listPrice: null, promotions: [own], offerOnly: true, history: null });
    expect(out.promotions).toEqual([own]);
  });
});

describe('toPromotion', () => {
  it('reads only what the promotion math uses, with an unknown type as "unknown"', () => {
    expect(toPromotion({ type: 'raro', description: 'x', discountPct: '10', offerPrice: 100, extra: 1 })).toEqual({
      type: 'unknown',
      description: 'x',
      offerPrice: 100,
    });
  });
});
