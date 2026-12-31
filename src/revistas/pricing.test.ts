/**
 * Unit tests for pure revista pricing / dedup helpers (no DB).
 */

import { describe, it, expect } from 'vitest';
import {
  mapSnapshotPrices,
  snapshotPricesFromOverride,
  effectivePrices,
  decideTodayWrite,
  pickWinnerAmongDuplicates,
  losersAmongDuplicates,
  findEanCollisions,
  isRevistaSnapshotSource,
  buenosAiresDate,
  lastBaDays,
  resolveFlyerRegular,
  regularChoiceProblem,
  flyerRegularNeedsHistory,
  clientPriceColumns,
  previewApproval,
  previewFromSnapshot,
  parseRegularChoice,
  choiceFromReviewMark,
  flyerOfferLabel,
  flyerPromotionText,
  refreshFlyerRow,
  storedFlyerPrices,
  storedFlyerPromotion,
} from './pricing.js';

describe('mapSnapshotPrices', () => {
  it('uses regular price when there is no promo', () => {
    expect(mapSnapshotPrices({ price: 1299, promoPrice: null, promoText: null })).toEqual({
      price: 1299,
      list_price: null,
      promotion_1: null,
      offer_price_1: null,
      promotions: [],
    });
  });

  it('puts promo as selling price and regular as list_price on a markdown', () => {
    const mapped = mapSnapshotPrices({
      price: 1299,
      promoPrice: 999,
      promoText: 'OFERTA',
    });
    expect(mapped.price).toBe(999);
    expect(mapped.list_price).toBe(1299);
    expect(mapped.offer_price_1).toBe(999);
    expect(mapped.promotion_1).toBe('OFERTA');
    expect(mapped.promotions).toEqual([{ type: 'unknown', description: 'OFERTA' }]);
  });

  it('falls back to promo_price when regular is missing', () => {
    expect(mapSnapshotPrices({ price: null, promoPrice: 500, promoText: '2x1' }).price).toBe(500);
  });

  it('throws when neither price nor promo is present', () => {
    expect(() => mapSnapshotPrices({ price: null, promoPrice: null, promoText: null })).toThrow(
      /without a price/,
    );
  });

  it('treats empty promo text as absent', () => {
    const mapped = mapSnapshotPrices({ price: 100, promoPrice: null, promoText: '  ' });
    expect(mapped.promotion_1).toBeNull();
    expect(mapped.promotions).toEqual([]);
  });
});

describe('snapshotPricesFromOverride', () => {
  // The AI read off page 70 of the Rosental flyer: a stray "OFERTA" the
  // reviewer deleted, which used to come back in the client Excel.
  const extracted = { price: 569, promoPrice: null, promoText: 'OFERTA' };

  it('clears the promo text when the operator blanked it (key present, null)', () => {
    const prices = snapshotPricesFromOverride(extracted, {
      price: 569,
      promo_price: null,
      promo_text: null,
    });
    expect(prices.promoText).toBeNull();
    // …and that is what reaches the Promocion_1 column.
    expect(mapSnapshotPrices(prices)).toMatchObject({
      price: 569,
      promotion_1: null,
      promotions: [],
    });
  });

  it('clears the promo price too, instead of re-offering it', () => {
    const prices = snapshotPricesFromOverride(
      { price: 2899, promoPrice: 2899, promoText: 'OFERTA' },
      { price: 2899, promo_price: null, promo_text: null },
    );
    expect(prices.promoPrice).toBeNull();
    // Without this the export showed Precio_c_Oferta_1 equal to Precio_Regular.
    expect(mapSnapshotPrices(prices)).toMatchObject({
      price: 2899,
      offer_price_1: null,
      list_price: null,
    });
  });

  it('keeps the text the operator typed', () => {
    expect(
      snapshotPricesFromOverride(extracted, { price: 569, promo_text: '12 unidades' }).promoText,
    ).toBe('12 unidades');
  });

  it('falls back to the AI read for keys the operator never touched', () => {
    expect(snapshotPricesFromOverride(extracted, { price: 569 })).toEqual({
      price: 569,
      promoPrice: null,
      promoText: 'OFERTA',
    });
  });

  it('falls back for the whole read when there is no override at all', () => {
    expect(snapshotPricesFromOverride(extracted, null)).toEqual(extracted);
  });

  it('never reads a null price as "cleared" — a snapshot always needs one', () => {
    // Legacy overrides carry price:null whenever only a promo field was edited.
    expect(
      snapshotPricesFromOverride(extracted, { price: null, promo_text: null }).price,
    ).toBe(569);
  });
});

describe('effectivePrices', () => {
  it('lets override win over extracted without mutating extracted', () => {
    const extracted = { price: 1000, promoPrice: null, promoText: null };
    const effective = effectivePrices(extracted, { price: 900, promoText: 'OFERTA' });
    expect(effective).toEqual({ price: 900, promoPrice: null, promoText: 'OFERTA' });
    expect(extracted.price).toBe(1000);
  });

  it('allows clearing promo via null override', () => {
    const effective = effectivePrices(
      { price: 1000, promoPrice: 800, promoText: 'OFERTA' },
      { promoPrice: null, promoText: null },
    );
    expect(effective.promoPrice).toBeNull();
    expect(effective.promoText).toBeNull();
  });
});

describe('decideTodayWrite', () => {
  it('inserts when there is no snapshot for today', () => {
    expect(decideTodayWrite(null)).toBe('insert');
    expect(decideTodayWrite(undefined)).toBe('insert');
  });

  it('updates in-place when today already has a snapshot', () => {
    expect(decideTodayWrite(42)).toBe('update');
  });
});

describe('pickWinnerAmongDuplicates / losersAmongDuplicates', () => {
  it('prefers the row with OFERTA when prices match', () => {
    const rows = [
      {
        id: 1,
        price: 1129,
        promotion_1: null,
        offer_price_1: null,
        scraped_at: '2026-07-20T10:00:00.000Z',
      },
      {
        id: 2,
        price: 1129,
        promotion_1: 'OFERTA',
        offer_price_1: null,
        scraped_at: '2026-07-20T09:00:00.000Z',
      },
    ];
    expect(pickWinnerAmongDuplicates(rows)?.id).toBe(2);
    expect(losersAmongDuplicates(rows).map((r) => r.id)).toEqual([1]);
  });

  it('on offer tie, picks the most recent scraped_at', () => {
    const rows = [
      {
        id: 'a',
        price: 100,
        promotion_1: 'OFERTA',
        offer_price_1: 90,
        scraped_at: '2026-07-20T08:00:00.000Z',
      },
      {
        id: 'b',
        price: 100,
        promotion_1: 'OFERTA',
        offer_price_1: 90,
        scraped_at: '2026-07-20T12:00:00.000Z',
      },
    ];
    expect(pickWinnerAmongDuplicates(rows)?.id).toBe('b');
  });

  it('without offers, picks the most recent', () => {
    const rows = [
      {
        id: 10,
        price: 1249,
        promotion_1: null,
        offer_price_1: null,
        scraped_at: '2026-07-20T08:00:00.000Z',
      },
      {
        id: 11,
        price: 2649,
        promotion_1: null,
        offer_price_1: null,
        scraped_at: '2026-07-20T09:00:00.000Z',
      },
    ];
    expect(pickWinnerAmongDuplicates(rows)?.id).toBe(11);
  });

  it('returns null for an empty list', () => {
    expect(pickWinnerAmongDuplicates([])).toBeNull();
    expect(losersAmongDuplicates([])).toEqual([]);
  });
});

describe('findEanCollisions', () => {
  it('flags same EAN + chain + day with distinct product_ids (Flexi vs Cierra fácil)', () => {
    const collisions = findEanCollisions([
      {
        ean: '7790117061850',
        supermarket_id: 'rosental',
        day: '2026-07-20',
        product_id: 'prod-flexi',
        name: 'Flexi, cierre',
      },
      {
        ean: '7790117061850',
        supermarket_id: 'rosental',
        day: '2026-07-20',
        product_id: 'prod-cierra',
        name: 'Cierra fácil',
      },
    ]);
    expect(collisions).toHaveLength(1);
    expect(collisions[0]?.product_ids.sort()).toEqual(['prod-cierra', 'prod-flexi']);
  });

  it('does NOT flag same product_id (real duplicate, not a collision)', () => {
    const collisions = findEanCollisions([
      {
        ean: '7793253038106',
        supermarket_id: 'rosental',
        day: '2026-07-20',
        product_id: 'same-prod',
      },
      {
        ean: '7793253038106',
        supermarket_id: 'rosental',
        day: '2026-07-20',
        product_id: 'same-prod',
      },
    ]);
    expect(collisions).toHaveLength(0);
  });

  it('ignores blank EANs and different days/chains', () => {
    expect(
      findEanCollisions([
        { ean: '', supermarket_id: 'rosental', day: '2026-07-20', product_id: 'a' },
        { ean: '', supermarket_id: 'rosental', day: '2026-07-20', product_id: 'b' },
        {
          ean: '7790117000071',
          supermarket_id: 'rosental',
          day: '2026-07-20',
          product_id: 'a',
        },
        {
          ean: '7790117000071',
          supermarket_id: 'makro',
          day: '2026-07-20',
          product_id: 'b',
        },
      ]),
    ).toHaveLength(0);
  });
});

describe('isRevistaSnapshotSource', () => {
  it('recognises revista sources only', () => {
    expect(isRevistaSnapshotSource('revista')).toBe(true);
    expect(isRevistaSnapshotSource('revista-carry-forward')).toBe(true);
    expect(isRevistaSnapshotSource('instore')).toBe(false);
    expect(isRevistaSnapshotSource('manual')).toBe(false);
    expect(isRevistaSnapshotSource(null)).toBe(false);
  });
});

describe('buenosAiresDate', () => {
  it('returns YYYY-MM-DD', () => {
    expect(buenosAiresDate(new Date('2026-07-20T15:00:00.000Z'))).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('lastBaDays', () => {
  it('includes today and the previous N-1 calendar days', () => {
    const days = lastBaDays(3, new Date('2026-07-21T18:00:00.000Z'));
    expect([...days].sort()).toEqual(['2026-07-19', '2026-07-20', '2026-07-21']);
  });

  it('clamps n to at least 1', () => {
    const days = lastBaDays(0, new Date('2026-07-21T18:00:00.000Z'));
    expect([...days]).toEqual(['2026-07-21']);
  });
});

describe('resolveFlyerRegular (decision 3 and the operator choice)', () => {
  const single = mapSnapshotPrices({ price: 1389, promoPrice: null, promoText: '3 unidades' });
  const printed = mapSnapshotPrices({ price: 1915, promoPrice: 1389, promoText: 'OFERTA' });
  const daysAgo = { regular: 1915, snapshotId: 9, scrapedAt: '2026-11-15T13:00:00.000Z' };

  it('a single price is the offer, with the chain regular of days before', () => {
    expect(resolveFlyerRegular({ mapped: single, history: daysAgo })).toEqual({
      listPrice: 1915,
      offerPrice1: 1389,
      marks: {
        regular_from_history: {
          regular: 1915,
          snapshot_id: 9,
          scraped_at: '2026-11-15T13:00:00.000Z',
          reason: 'flyer_single_price',
        },
      },
      source: 'history',
    });
  });

  it('with no regular in 30 days the regular is empty and the price is the offer', () => {
    expect(resolveFlyerRegular({ mapped: single, history: null })).toEqual({
      listPrice: null,
      offerPrice1: 1389,
      marks: { regular_missing: true },
      source: 'missing',
    });
  });

  it('a regular printed next to the offer stays, whatever the history', () => {
    expect(resolveFlyerRegular({ mapped: printed, history: null })).toEqual({
      listPrice: 1915,
      offerPrice1: 1389,
      marks: {},
      source: 'flyer',
    });
  });

  it('a promo price with the chain regular not above it is the regular, with no offer (F5.8)', () => {
    const asPromo = mapSnapshotPrices({ price: null, promoPrice: 1672, promoText: 'OFERTA' });
    const lower = { regular: 1600, snapshotId: 9, scrapedAt: '2026-08-10T13:00:00.000Z' };
    expect(resolveFlyerRegular({ mapped: asPromo, history: lower })).toEqual({
      listPrice: null,
      offerPrice1: null,
      marks: {},
      source: 'flyer',
    });
    expect(clientPriceColumns({ price: 1672, list_price: null, offer_price_1: null, regular_missing: false })).toEqual({
      regular: 1672,
      offer: null,
    });
  });

  it('"the flyer price is the regular": regular, no offer, only the review mark', () => {
    expect(resolveFlyerRegular({ mapped: single, history: daysAgo, choice: { choice: 'flyer_price' } })).toEqual({
      listPrice: null,
      offerPrice1: null,
      marks: { regular_from_review: { regular: 1389, reason: 'flyer_price' } },
      source: 'review_flyer',
    });
  });

  it('"the flyer price is the regular" on a price read as a promo drops the offer too', () => {
    const asPromo = mapSnapshotPrices({ price: null, promoPrice: 1389, promoText: null });
    expect(resolveFlyerRegular({ mapped: asPromo, history: null, choice: { choice: 'flyer_price' } })).toMatchObject({
      listPrice: null,
      offerPrice1: null,
    });
  });

  it('a regular typed by hand is the regular, and the flyer price the offer', () => {
    expect(resolveFlyerRegular({ mapped: single, history: daysAgo, choice: { choice: 'manual', price: 1999 } })).toEqual({
      listPrice: 1999,
      offerPrice1: 1389,
      marks: { regular_from_review: { regular: 1999, reason: 'manual' } },
      source: 'review_manual',
    });
  });

  it('refuses a typed regular not above the flyer price', () => {
    const choice = { choice: 'manual' as const, price: 1389 };
    expect(regularChoiceProblem(single, choice)).toMatch(/mayor/);
    expect(() => resolveFlyerRegular({ mapped: single, history: null, choice })).toThrow();
    expect(regularChoiceProblem(single, { choice: 'manual', price: 1390 })).toBeNull();
    expect(regularChoiceProblem(single, { choice: 'flyer_price' })).toBeNull();
  });

  it('only loads the history when decision 3 needs it', () => {
    expect(flyerRegularNeedsHistory(single, null)).toBe(true);
    expect(flyerRegularNeedsHistory(printed, null)).toBe(false);
    expect(flyerRegularNeedsHistory(single, { choice: 'flyer_price' })).toBe(false);
  });
});

describe('clientPriceColumns (client_base, migration 043)', () => {
  it('empty regular and the price as the offer when flagged regular_missing', () => {
    expect(clientPriceColumns({ price: 1389, list_price: null, offer_price_1: 1389, regular_missing: true })).toEqual({
      regular: null,
      offer: 1389,
    });
  });

  it('the regular above the price, and the lower offer', () => {
    expect(clientPriceColumns({ price: 1389, list_price: 1915, offer_price_1: 1389, regular_missing: false })).toEqual({
      regular: 1915,
      offer: 1389,
    });
  });

  it('a plain price is the regular, with no offer', () => {
    expect(clientPriceColumns({ price: 1389, list_price: null, offer_price_1: null, regular_missing: false })).toEqual({
      regular: 1389,
      offer: null,
    });
  });
});

describe('previewApproval / previewFromSnapshot', () => {
  const prices = { price: 1389, promoPrice: null, promoText: null };
  const daysAgo = { regular: 1915, snapshotId: 9, scrapedAt: '2026-11-15T13:00:00.000Z' };

  it('what approving would send: the chain regular and the offer', () => {
    expect(previewApproval({ prices, history: daysAgo })).toEqual({
      basis: 'approval',
      regular: 1915,
      regular_source: 'history',
      offer: 1389,
      last_regular: { price: 1915, scraped_at: '2026-11-15T13:00:00.000Z', snapshot_id: 9 },
    });
  });

  it('keeps the last regular as context when the operator chose', () => {
    expect(previewApproval({ prices, history: daysAgo, choice: { choice: 'flyer_price' } })).toMatchObject({
      regular: 1389,
      regular_source: 'review_flyer',
      offer: null,
      last_regular: { price: 1915 },
    });
  });

  it('nothing for an item with no price, or with a choice the approval would refuse', () => {
    expect(previewApproval({ prices: { price: null, promoPrice: null, promoText: null }, history: null })).toBeNull();
    expect(previewApproval({ prices, history: null, choice: { choice: 'manual', price: 100 } })).toBeNull();
  });

  it('reads an approved row back from its marks', () => {
    expect(
      previewFromSnapshot({
        price: '1389.00',
        list_price: null,
        offer_price_1: '1389.00',
        raw_data: { source: 'revista', regular_missing: true },
      }),
    ).toEqual({ basis: 'snapshot', regular: null, regular_source: 'missing', offer: 1389, last_regular: null });
    expect(
      previewFromSnapshot({
        price: 1389,
        list_price: 1999,
        offer_price_1: 1389,
        raw_data: { source: 'revista', regular_from_review: { regular: 1999, reason: 'manual' } },
      }),
    ).toMatchObject({ regular: 1999, regular_source: 'review_manual', offer: 1389 });
    expect(
      previewFromSnapshot({ price: 1389, list_price: 1915, offer_price_1: 1389, raw_data: { source: 'revista' } }),
    ).toMatchObject({ regular: 1915, regular_source: 'flyer', offer: 1389 });
  });
});

describe('parseRegularChoice / choiceFromReviewMark', () => {
  it('accepts only well-formed choices', () => {
    expect(parseRegularChoice({ choice: 'flyer_price' })).toEqual({ choice: 'flyer_price' });
    expect(parseRegularChoice({ choice: 'manual', price: 1999 })).toEqual({ choice: 'manual', price: 1999 });
    expect(parseRegularChoice({ choice: 'manual' })).toBeNull();
    expect(parseRegularChoice(null)).toBeNull();
    expect(parseRegularChoice('flyer_price')).toBeNull();
  });

  it('rebuilds the choice from the snapshot mark', () => {
    expect(choiceFromReviewMark({ regular: 1389, reason: 'flyer_price' })).toEqual({ choice: 'flyer_price' });
    expect(choiceFromReviewMark({ regular: 1999, reason: 'manual' })).toEqual({ choice: 'manual', price: 1999 });
    expect(choiceFromReviewMark(undefined)).toBeNull();
  });
});

describe('flyerPromotionText: a flyer offer without a text says "Folleto <chain>" (F5.2)', () => {
  it('labels an offer below the regular, or with the regular empty', () => {
    expect(flyerOfferLabel('Makro')).toBe('Folleto Makro');
    expect(flyerPromotionText({ text: null, chainName: 'Makro', regular: 7406, offer: 5999 })).toBe('Folleto Makro');
    expect(flyerPromotionText({ text: '  ', chainName: 'Rosental', regular: null, offer: 2379 })).toBe('Folleto Rosental');
  });

  it('keeps the text read or typed', () => {
    expect(flyerPromotionText({ text: '3 unidades', chainName: 'Vital', regular: 1172, offer: 879 })).toBe('3 unidades');
  });

  it('no label without an offer, or with an offer not below the regular', () => {
    expect(flyerPromotionText({ text: null, chainName: 'Vital', regular: 1389, offer: null })).toBeNull();
    expect(flyerPromotionText({ text: null, chainName: 'Vital', regular: 1389, offer: 1389 })).toBeNull();
  });

  it('a read text goes too when the row has no offer: no Promoción_1 without its price (F5.8)', () => {
    expect(flyerPromotionText({ text: '3 unidades', chainName: 'Vital', regular: 1356, offer: null })).toBeNull();
    expect(flyerPromotionText({ text: 'Precio especial', chainName: 'Makro', regular: 1672, offer: 1672 })).toBeNull();
  });

  it('a stored label counts as no text: it goes when the offer goes', () => {
    expect(flyerPromotionText({ text: 'Folleto Vital', chainName: 'Vital', regular: 1389, offer: null })).toBeNull();
    expect(flyerPromotionText({ text: 'Folleto Vital', chainName: 'Vital', regular: 1915, offer: 1389 })).toBe('Folleto Vital');
  });

  it('without the chain name the text stays as it is', () => {
    expect(flyerPromotionText({ text: null, chainName: null, regular: 7406, offer: 5999 })).toBeNull();
    expect(flyerPromotionText({ text: 'Folleto Vital', chainName: null, regular: 1389, offer: null })).toBe('Folleto Vital');
  });
});

describe('storedFlyerPrices', () => {
  it('a regular from history or flagged missing was not on the page: a single price', () => {
    const raw = { source: 'revista', regular_from_history: { regular: 1172, snapshot_id: 1 } };
    expect(storedFlyerPrices({ price: 879, list_price: 1172, offer_price_1: 879, promotion_1: '3 unidades', raw_data: raw })).toEqual({
      price: 879,
      promoPrice: null,
      promoText: '3 unidades',
    });
  });

  it('a regular printed next to the offer stays the regular, the offer the promo', () => {
    expect(
      storedFlyerPrices({ price: '5999', list_price: '7406', offer_price_1: '5999', promotion_1: null, raw_data: { source: 'revista' } }),
    ).toEqual({ price: 7406, promoPrice: 5999, promoText: null });
  });
});

describe('refreshFlyerRow: a stored flyer row with the regular known now (F5.1)', () => {
  const visit = { regular: 3350, snapshotId: 185646, scrapedAt: '2026-08-10T14:40:00Z' };
  const flyer = (over: Partial<Parameters<typeof refreshFlyerRow>[0]['row']> = {}) => ({
    price: 2599,
    list_price: null,
    offer_price_1: 2599,
    promotion_1: 'Desde 3 unidades',
    raw_data: { source: 'revista', regular_missing: true } as Record<string, unknown>,
    ...over,
  });

  it('a row left without a regular takes the store visit of that day', () => {
    expect(refreshFlyerRow({ row: flyer(), history: visit })).toEqual({
      list_price: 3350,
      offer_price_1: 2599,
      raw_data: {
        source: 'revista',
        regular_from_history: { regular: 3350, snapshot_id: 185646, scraped_at: '2026-08-10T14:40:00Z', reason: 'flyer_single_price' },
      },
      source: 'history',
    });
  });

  it('the visit of that day replaces the regular of the week before', () => {
    const row = flyer({
      list_price: 3254,
      raw_data: { source: 'revista', regular_from_history: { regular: 3254, snapshot_id: 9, scraped_at: '2026-08-03T14:00:00Z' } },
    });
    expect(refreshFlyerRow({ row, history: visit })).toMatchObject({ list_price: 3350, offer_price_1: 2599, source: 'history' });
  });

  it('nothing to change when it already carries that regular, from that row or another', () => {
    const row = flyer({
      list_price: 3350,
      raw_data: { source: 'revista', regular_from_history: { regular: 3350, snapshot_id: 185646, scraped_at: visit.scrapedAt } },
    });
    expect(refreshFlyerRow({ row, history: visit })).toBeNull();
    expect(refreshFlyerRow({ row, history: { ...visit, snapshotId: 185700 } })).toBeNull();
  });

  it('a flyer price not below the regular of the day goes out without an offer', () => {
    const lower = { ...visit, regular: 2500 };
    expect(refreshFlyerRow({ row: flyer(), history: lower })).toEqual({
      list_price: null,
      offer_price_1: null,
      raw_data: { source: 'revista' },
      source: 'flyer',
    });
  });

  it('leaves alone a regular the flyer printed, or the operator decided', () => {
    expect(
      refreshFlyerRow({ row: flyer({ price: 5999, list_price: 7406, offer_price_1: 5999, raw_data: { source: 'revista' } }), history: visit }),
    ).toBeNull();
    const reviewed = flyer({ list_price: null, offer_price_1: null, raw_data: { source: 'revista', regular_from_review: { regular: 2599, reason: 'flyer_price' } } });
    expect(refreshFlyerRow({ row: reviewed, history: visit })).toBeNull();
    expect(refreshFlyerRow({ row: flyer({ raw_data: { source: 'instore' } }), history: visit })).toBeNull();
  });

  it('with the chain name, Promoción_1 follows the offer', () => {
    const untexted = flyer({ promotion_1: null });
    expect(refreshFlyerRow({ row: untexted, history: visit, chainName: 'Vital' })).toMatchObject({
      promotion_1: 'Folleto Vital',
      promotions: [{ type: 'unknown', description: 'Folleto Vital' }],
    });
    const labeled = flyer({ promotion_1: 'Folleto Vital' });
    const patch = refreshFlyerRow({ row: labeled, history: { ...visit, regular: 2500 }, chainName: 'Vital' });
    expect(patch).toMatchObject({ offer_price_1: null, promotion_1: null, promotions: [] });
    expect(refreshFlyerRow({ row: untexted, history: visit })).not.toHaveProperty('promotion_1');
  });
});

describe('storedFlyerPromotion: the label on the history (F5.2)', () => {
  const makro = { price: '5999', list_price: '7406', offer_price_1: '5999', promotion_1: null, raw_data: { source: 'revista' } };

  it('a regular printed next to the offer, without a text', () => {
    expect(storedFlyerPromotion(makro, 'Makro')).toEqual({
      promotion_1: 'Folleto Makro',
      promotions: [{ type: 'unknown', description: 'Folleto Makro' }],
    });
  });

  it('a single price with the regular empty', () => {
    const rosental = { price: 2379, list_price: null, offer_price_1: 2379, promotion_1: null, raw_data: { source: 'revista', regular_missing: true } };
    expect(storedFlyerPromotion(rosental, 'Rosental')?.promotion_1).toBe('Folleto Rosental');
  });

  it('nothing for a row with a text, with the label already, or without an offer', () => {
    expect(storedFlyerPromotion({ ...makro, promotion_1: 'OFERTA' }, 'Makro')).toBeNull();
    expect(storedFlyerPromotion({ ...makro, promotion_1: 'Folleto Makro' }, 'Makro')).toBeNull();
    expect(storedFlyerPromotion({ ...makro, list_price: null, offer_price_1: null }, 'Makro')).toBeNull();
  });

  it('takes a label off a row left without an offer', () => {
    expect(storedFlyerPromotion({ ...makro, list_price: null, offer_price_1: null, promotion_1: 'Folleto Makro' }, 'Makro')).toEqual({
      promotion_1: null,
      promotions: [],
    });
  });
});
