import { describe, expect, it, vi } from 'vitest';

// priceAnomaly.ts opens the database client on import; only its pure
// canalFamily is used here, to check channelFamily stays in step with it.
vi.mock('./db.js', () => ({ db: {}, fetchAllPages: vi.fn() }));

import { canalFamily } from './priceAnomaly.js';
import {
  checkFarFromPeers,
  checkOfferNotBelowRegular,
  checkRegularDropWithoutOffer,
  checkRegularInferred,
  checkRegularJump,
  channelFamily,
  DEFAULT_PRICE_RULE_OPTIONS,
  describePriceFlag,
  evaluatePeerDay,
  evaluateSeries,
  evaluateSeriesSet,
  isProductPromotion,
  priceSourceOf,
  pricePointFromClientRow,
  pricePointFromSnapshot,
  type PricePoint,
} from './priceRules.js';

const point = (date: string, over: Partial<PricePoint> = {}): PricePoint => ({
  date,
  available: true,
  regular: 1000,
  offer: null,
  offer2: null,
  lowest: over.regular ?? 1000,
  source: 'web',
  promotions: [null, null],
  regularFromHistory: null,
  regularMissing: false,
  ...over,
});

const rules = (flags: { rule: string; date: string }[]) => flags.map((f) => `${f.date} ${f.rule}`);

// Poett aerosol in Maxi Carrefour (#2 of the December 2026 report): 3229 until
// 29/10; on 30/10 the site shows 2199 under "Folleto Maxi", without the struck price.
const POETT_BEFORE = ['2026-10-27', '2026-10-28', '2026-10-29'].map((d) =>
  point(d, { regular: 3229, lowest: 3229 }),
);

const poettAsPublished: PricePoint[] = [
  ...POETT_BEFORE,
  point('2026-10-30', { regular: 2199, lowest: 2199, promotions: ['Folleto Maxi', null] }),
  point('2026-10-31', { regular: 2199, lowest: 2199, promotions: ['Folleto Maxi', null] }),
];

const fromHistory = {
  regular: 3229,
  snapshot_id: 459857,
  scraped_at: '2026-10-29T09:03:20.376+00:00',
  reason: 'offer_badge',
};

const poettCorrected: PricePoint[] = [
  ...POETT_BEFORE,
  point('2026-10-30', {
    regular: 3229,
    offer: 2199,
    lowest: 2199,
    promotions: ['Folleto Maxi', null],
    regularFromHistory: fromHistory,
  }),
  point('2026-10-31', {
    regular: 3229,
    offer: 2199,
    lowest: 2199,
    promotions: ['Folleto Maxi', null],
    regularFromHistory: fromHistory,
  }),
];

describe('defaults', () => {
  it('match the decisions: 20 % jump, 10 % drop', () => {
    expect(DEFAULT_PRICE_RULE_OPTIONS).toEqual({
      jumpPct: 20,
      dropPct: 10,
      peerDeviationPct: 50,
      minPeers: 2,
    });
  });
});

describe('Poett aerosol in Maxi Carrefour', () => {
  it('as published: 30/10 is a regular jump and a drop without offer', () => {
    const flags = evaluateSeries(poettAsPublished);
    expect(rules(flags)).toEqual([
      '2026-10-30 regular_jump',
      '2026-10-30 regular_drop_without_offer',
    ]);
    const [jump, drop] = flags;
    expect(jump).toMatchObject({
      value: 2199,
      reference: 3229,
      changePct: -31.9,
      referenceDate: '2026-10-29',
    });
    expect(drop).toMatchObject({ value: 2199, reference: 3229, referenceDate: '2026-10-29' });
  });

  it('corrected: 30/10 carries the regular of days back, and nothing jumps', () => {
    const flags = evaluateSeries(poettCorrected);
    expect(rules(flags)).toEqual(['2026-10-30 regular_inferred', '2026-10-31 regular_inferred']);
    expect(flags[0]).toMatchObject({
      value: 3229,
      reference: 2199,
      referenceDate: '2026-10-29',
      detail: { kind: 'from_history', reason: 'offer_badge', daysBack: 1 },
    });
    expect(flags[1]!.detail).toMatchObject({ daysBack: 2 });
  });

  it('says it in words', () => {
    const [jump] = evaluateSeries(poettAsPublished);
    expect(describePriceFlag(jump!)).toBe(
      'El regular pasó de $3.229 (29/10) a $2.199 (−31,9 %).',
    );
    const [inferred] = evaluateSeries(poettCorrected);
    expect(describePriceFlag(inferred!)).toBe(
      'La fuente mostró solo la oferta ($2.199): el regular $3.229 es el del 29/10.',
    );
  });
});

describe('checkRegularJump', () => {
  const prev = point('2026-11-01', { regular: 1000 });

  it('flags a change of more than 20 %, up or down', () => {
    expect(checkRegularJump(prev, point('2026-11-02', { regular: 1201 }))).toMatchObject({
      rule: 'regular_jump',
      changePct: 20.1,
      detail: { direction: 'up' },
    });
    expect(checkRegularJump(prev, point('2026-11-02', { regular: 799 }))).toMatchObject({
      detail: { direction: 'down' },
    });
  });

  it('does not flag exactly 20 % or less', () => {
    expect(checkRegularJump(prev, point('2026-11-02', { regular: 1200 }))).toBeNull();
    expect(checkRegularJump(prev, point('2026-11-02', { regular: 800 }))).toBeNull();
  });

  it('takes the threshold as a parameter', () => {
    expect(checkRegularJump(prev, point('2026-11-02', { regular: 1150 }), 10)).not.toBeNull();
  });

  it('compares with the last earlier day that had a regular', () => {
    const flags = evaluateSeries([
      point('2026-11-01', { regular: 1000 }),
      point('2026-11-02', { available: false, regular: null, lowest: null }),
      point('2026-11-03', { regular: null, regularMissing: true, offer: 900, lowest: 900 }),
      point('2026-11-04', { regular: 1500 }),
    ]);
    expect(flags.find((f) => f.rule === 'regular_jump')).toMatchObject({
      date: '2026-11-04',
      reference: 1000,
      referenceDate: '2026-11-01',
    });
  });

  it('does not judge a day without a regular or without stock', () => {
    expect(checkRegularJump(prev, point('2026-11-02', { regular: null }))).toBeNull();
    expect(checkRegularJump(prev, point('2026-11-02', { regular: 500, available: false }))).toBeNull();
    expect(checkRegularJump(null, point('2026-11-02', { regular: 500 }))).toBeNull();
  });
});

describe('checkRegularDropWithoutOffer', () => {
  const prev = point('2026-11-01', { regular: 1000 });

  it('flags a drop of more than 10 % with nothing on the page', () => {
    expect(checkRegularDropWithoutOffer(prev, point('2026-11-02', { regular: 899 }))).toMatchObject({
      rule: 'regular_drop_without_offer',
      value: 899,
      reference: 1000,
    });
    expect(checkRegularDropWithoutOffer(prev, point('2026-11-02', { regular: 900 }))).toBeNull();
  });

  it('a struck price or an offer explains the drop', () => {
    expect(
      checkRegularDropWithoutOffer(prev, point('2026-11-02', { regular: 850, offer: 800 })),
    ).toBeNull();
    expect(
      checkRegularDropWithoutOffer(prev, point('2026-11-02', { regular: 850, offer2: 800 })),
    ).toBeNull();
  });

  it('a product promotion with its price explains it; a card deal or an offer badge does not', () => {
    const at = (promo: string, over: Partial<PricePoint> = {}) =>
      checkRegularDropWithoutOffer(prev, point('2026-11-02', { regular: 850, promotions: [promo, null], ...over }));
    expect(at('2do al 70%', { offer: 553 })).toBeNull();
    expect(at('25% Tarjeta Carrefour')).not.toBeNull();
    // The card's own price in Precio_c_Oferta_2 does not explain it either.
    expect(
      checkRegularDropWithoutOffer(
        prev,
        point('2026-11-02', { regular: 850, offer2: 722.5, promotions: [null, 'Tarjeta Carrefour 15%'] }),
      ),
    ).not.toBeNull();
    expect(
      checkRegularDropWithoutOffer(prev, point('2026-11-02', { regular: 850, offer2: 553, promotions: ['25%', '2do al 70%'] })),
    ).toBeNull();
    // On the web, a product promotion without a price is an offer badge, in any chain.
    expect(at('Folleto Maxi')).not.toBeNull();
    expect(at('En oferta')).not.toBeNull();
    expect(at('Promoción')).not.toBeNull();
  });

  it('in a flyer or a store visit, a condition without a price explains it', () => {
    const at = (source: PricePoint['source']) =>
      checkRegularDropWithoutOffer(prev, point('2026-11-02', { regular: 850, source, promotions: ['12 unidades', null] }));
    expect(at('revista')).toBeNull();
    expect(at('instore')).toBeNull();
    expect(at('web')).not.toBeNull();
  });

  it('a regular carried from history is not a drop', () => {
    expect(
      checkRegularDropWithoutOffer(
        prev,
        point('2026-11-02', { regular: 850, regularFromHistory: fromHistory }),
      ),
    ).toBeNull();
  });

  it('does not flag a rise', () => {
    expect(checkRegularDropWithoutOffer(prev, point('2026-11-02', { regular: 1500 }))).toBeNull();
  });
});

describe('checkRegularInferred', () => {
  it('flags a regular taken from history, with the day it was read', () => {
    expect(
      checkRegularInferred(
        point('2026-11-20', { regular: 3229, offer: 2199, regularFromHistory: fromHistory }),
      ),
    ).toMatchObject({
      rule: 'regular_inferred',
      value: 3229,
      reference: 2199,
      changePct: -31.9,
      referenceDate: '2026-10-29',
      detail: { kind: 'from_history', daysBack: 22 },
    });
  });

  it('flags a missing regular, with the offer the source showed', () => {
    expect(
      checkRegularInferred(point('2026-11-20', { regular: null, offer: 1416, lowest: 1416, regularMissing: true })),
    ).toMatchObject({ value: null, reference: 1416, detail: { kind: 'missing' } });
  });

  it('leaves a regular read off the source alone', () => {
    expect(checkRegularInferred(point('2026-11-20'))).toBeNull();
  });
});

describe('checkOfferNotBelowRegular', () => {
  it('flags an offer equal to or above the regular', () => {
    expect(checkOfferNotBelowRegular(point('2026-11-02', { offer: 1000 }))).toMatchObject({
      rule: 'offer_not_below_regular',
      value: 1000,
      reference: 1000,
      changePct: 0,
      detail: { column: 'Precio_c_Oferta_1' },
    });
    expect(checkOfferNotBelowRegular(point('2026-11-02', { offer: 900, offer2: 1100 }))).toMatchObject({
      value: 1100,
      detail: { column: 'Precio_c_Oferta_2' },
    });
  });

  it('leaves an offer below the regular, or a day without a regular', () => {
    expect(checkOfferNotBelowRegular(point('2026-11-02', { offer: 999 }))).toBeNull();
    expect(checkOfferNotBelowRegular(point('2026-11-02', { regular: null, offer: 999 }))).toBeNull();
  });
});

describe('far from the other chains', () => {
  it('checkFarFromPeers: 50 % or more from the median, either way', () => {
    expect(checkFarFromPeers('2026-11-02', 1500, [1000, 1000])).toMatchObject({
      rule: 'far_from_peers',
      value: 1500,
      reference: 1000,
      changePct: 50,
      detail: { peers: 2 },
    });
    expect(checkFarFromPeers('2026-11-02', 500, [1000, 990, 1010])).toMatchObject({ changePct: -50 });
    expect(checkFarFromPeers('2026-11-02', 1490, [1000, 1000])).toBeNull();
  });

  it('needs enough peers', () => {
    expect(checkFarFromPeers('2026-11-02', 5000, [1000])).toBeNull();
    expect(checkFarFromPeers('2026-11-02', 5000, [1000], { minPeers: 1 })).not.toBeNull();
  });

  it('compares within the channel family, one vote per chain', () => {
    const flags = evaluatePeerDay('2026-11-02', [
      { key: 'coto', supermarketId: 'coto', canal: 'SPM NACIONAL', price: 1000 },
      { key: 'dia', supermarketId: 'dia', canal: 'SPM NACIONAL', price: 1050 },
      { key: 'josimar', supermarketId: 'josimar', canal: 'SPM REGIONAL', price: 2000 },
      // Wholesalers are structurally cheaper: they never count against supermarkets.
      { key: 'makro', supermarketId: 'makro', canal: 'MAY NACIONAL', price: 400 },
      { key: 'vital', supermarketId: 'vital', canal: 'MAY NACIONAL', price: 410 },
      { key: 'parodi', supermarketId: 'parodi', canal: 'MAY REGIONAL', price: 420 },
    ]);
    expect([...flags.keys()]).toEqual(['josimar']);
    expect(flags.get('josimar')).toMatchObject({ reference: 1025, detail: { peers: 2 } });
  });

  it('channelFamily groups like priceAnomaly.canalFamily', () => {
    for (const canal of ['SPM NACIONAL', 'SPM REGIONAL', 'MAY NACIONAL', 'MAY REGIONAL', 'may regional', '', null, 'OTRO']) {
      expect(channelFamily(canal)).toBe(canalFamily(canal));
    }
  });
});

describe('evaluateSeriesSet', () => {
  it('runs every rule and orders each series by day and rule', () => {
    const days = ['2026-11-01', '2026-11-02'];
    const flat = (supermarketId: string, canal: string, regular: number) => ({
      key: `${supermarketId}|779`,
      supermarketId,
      ean: '779',
      canal,
      points: days.map((d) => point(d, { regular, lowest: regular })),
    });
    const out = evaluateSeriesSet([
      flat('coto', 'SPM NACIONAL', 1000),
      flat('dia', 'SPM NACIONAL', 1000),
      {
        key: 'josimar|779',
        supermarketId: 'josimar',
        ean: '779',
        canal: 'SPM REGIONAL',
        points: [point('2026-11-01', { regular: 1000 }), point('2026-11-02', { regular: 1600, offer: 1600 })],
      },
    ]);
    expect([...out.keys()]).toEqual(['josimar|779']);
    expect(rules(out.get('josimar|779')!)).toEqual([
      '2026-11-02 regular_jump',
      '2026-11-02 offer_not_below_regular',
      '2026-11-02 far_from_peers',
    ]);
  });
});

describe('building points', () => {
  it('reads a client_base row and its raw_data marks', () => {
    const p = pricePointFromClientRow(
      {
        Fecha_Relevamiento: '2026-10-30',
        Estado: 'Disponible',
        Precio_Regular: '3229.00',
        Precio_c_Oferta_1: 2199,
        Precio_c_Oferta_2: null,
        Precio_MasBajo: 2199,
        Promocion_1: 'Folleto Maxi',
        Promocion_2: null,
      },
      { source: null, regular_from_history: JSON.stringify(fromHistory), regular_missing: null },
    );
    expect(p).toEqual({
      date: '2026-10-30',
      available: true,
      regular: 3229,
      offer: 2199,
      offer2: null,
      lowest: 2199,
      source: 'web',
      promotions: ['Folleto Maxi', null],
      regularFromHistory: fromHistory,
      regularMissing: false,
    });
  });

  it('reads a raw snapshot with the view formulas', () => {
    const base = {
      scraped_at: '2026-10-30T09:03:22.270Z',
      status: 'ok',
      offer_price_1: null,
      offer_price_2: null,
      promotion_1: null,
      promotion_2: null,
      raw_data: {},
    };
    // Corrected Poett: struck regular from history, the offer is the price.
    expect(
      pricePointFromSnapshot({
        ...base,
        price: 2199,
        list_price: 3229,
        promotion_1: 'Folleto Maxi',
        raw_data: { regular_from_history: fromHistory },
      }),
    ).toMatchObject({ date: '2026-10-30', regular: 3229, offer: 2199, lowest: 2199, regularFromHistory: fromHistory });
    // A flyer with no regular in 30 days: empty regular, the price as the offer.
    expect(
      pricePointFromSnapshot({ ...base, price: 1416, list_price: null, raw_data: { source: 'revista', regular_missing: true } }),
    ).toMatchObject({ regular: null, offer: 1416, lowest: 1416, source: 'revista', regularMissing: true });
    // A plain price with a "2do al 70%" unit price.
    expect(
      pricePointFromSnapshot({ ...base, price: 1000, list_price: null, offer_price_1: 650, promotion_1: '2do al 70%' }),
    ).toMatchObject({ regular: 1000, offer: 650, lowest: 650 });
    expect(pricePointFromSnapshot({ ...base, status: 'out_of_stock', price: null, list_price: null })).toMatchObject({
      available: false,
      regular: null,
      lowest: null,
    });
  });

  it('names the sources', () => {
    expect(priceSourceOf('revista-carry-forward')).toBe('revista');
    expect(priceSourceOf('instore')).toBe('instore');
    expect(priceSourceOf('operator_flag')).toBe('web');
    expect(priceSourceOf(undefined)).toBe('web');
  });

  it('tells product promotions from card and loyalty deals', () => {
    expect(isProductPromotion('2do al 70%')).toBe(true);
    expect(isProductPromotion('Folleto Maxi')).toBe(true);
    expect(isProductPromotion('Tarjeta Coto 20%')).toBe(false);
    expect(isProductPromotion('PROMO-2do al 50% Mi Crf Max 8 unidades')).toBe(false);
    expect(isProductPromotion('  ')).toBe(false);
  });
});
