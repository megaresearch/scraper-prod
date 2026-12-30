/**
 * Promo parsing for chains whose promos were never captured (client report
 * Nov 2026): Cencosud's /_v/search-promotions mapping, Átomo's PrestaShop
 * flags, and La Reina's "SIN STOCK" marker. Payload shapes are copied from
 * live responses.
 */

import { describe, it, expect } from 'vitest';
import { mapCencosudPromotions, retypeCencosudPromotions, type BucketedPromo } from './cencosud-promotions.js';
import type { Promotion } from './types.js';
import { extractAtomoPromotions } from './atomo.js';
import { parseLaReinaHtml } from './la-reina.js';
import { flattenPromotions } from '../worker/promotions.js';
import type { Logger } from '../shared/logger.js';

const NOW = new Date('2026-11-07T12:00:00-03:00');

function generic(promo: BucketedPromo['promo']): BucketedPromo {
  return { bucket: 'generic', promo };
}

const pct30: BucketedPromo = generic({
  name: '30% VANISH | Ofertas Trafico',
  type: 'regular',
  discountType: 'percentual',
  code: '30%',
  value: 0,
  effectiveDiscount: '0.30',
  start: '2026-11-06T00:01:00-03:00',
  end: '2026-11-08T23:59:00-03:00',
  days: {},
  providers: [],
});

describe('mapCencosudPromotions', () => {
  it('maps a plain N% promo to an offer price with validity', () => {
    const [p] = mapCencosudPromotions([pct30], 5700, NOW);
    expect(p).toMatchObject({ type: 'discount', discountPct: 30, offerPrice: 3990 });
    expect(p?.description).toBe('30% — vigente 06/11 al 08/11');
    expect(flattenPromotions([p!], 5700)).toMatchObject({ offer_price_1: 3990, unit_discount: 0.3 });
  });

  it('maps multi-unit promos as text, priced per unit when flattened', () => {
    const promos = mapCencosudPromotions(
      [generic({ ...pct30.promo, code: '2do al 70%', effectiveDiscount: '0.35' }), generic({ ...pct30.promo, code: '2x1', effectiveDiscount: '0.50' })],
      4550,
      NOW,
    );
    expect(promos.map((p) => p.type)).toEqual(['bundle', 'bundle']);
    expect(promos.every((p) => p.offerPrice === undefined && p.discountPct === undefined)).toBe(true);
    // Decision 1: the unit price buying the deal's quantity.
    expect(flattenPromotions(promos, 4550)).toMatchObject({
      offer_price_1: 2957.5, // 4550 x 0.65
      offer_price_2: 2275, // 2x1
      unit_discount: 0.5,
    });
  });

  it('uses the fixed-price value as the offer', () => {
    const [p] = mapCencosudPromotions(
      [generic({ ...pct30.promo, discountType: 'fixed_price', code: 'Oferta', value: 7499, effectiveDiscount: '0.36' })],
      11700,
      NOW,
    );
    expect(p).toMatchObject({ type: 'discount', offerPrice: 7499 });
  });

  it('drops a fixed-price "offer" that is not below the price', () => {
    const promos = mapCencosudPromotions(
      [generic({ ...pct30.promo, discountType: 'fixed_price', code: 'Oferta', value: 1850, effectiveDiscount: '0.00' })],
      1850,
      NOW,
    );
    expect(promos).toEqual([]);
  });

  it('keeps card / loyalty / weekday promos as text only', () => {
    const promos = mapCencosudPromotions(
      [
        generic({ ...pct30.promo, providers: ['galicia'] }),
        { bucket: 'jumbo_prime', promo: pct30.promo },
        generic({ ...pct30.promo, days: { monday: true } }),
      ],
      5700,
      NOW,
    );
    expect(promos.map((p) => p.type)).toEqual(['payment_method', 'loyalty', 'unknown']);
    expect(promos.every((p) => p.offerPrice === undefined)).toBe(true);
  });

  it('reads a jumbo_prime "2do al 80%" as the product deal, in Promoción_1 with its unit price (F5.5)', () => {
    const prime: BucketedPromo = {
      bucket: 'jumbo_prime',
      promo: {
        ...pct30.promo,
        name: 'PR PRIME 2do al 80% LIMPIAD | Clientes',
        code: '2do al 80%',
        effectiveDiscount: '0.40',
        start: '2026-11-18T00:01:00-03:00',
        end: '2026-11-24T23:59:00-03:00',
      },
    };
    const promos = mapCencosudPromotions([prime], 3000, new Date('2026-11-18T12:00:00-03:00'));
    expect(promos).toMatchObject([{ type: 'bundle', description: '2do al 80% — vigente 18/11 al 24/11' }]);
    expect(flattenPromotions(promos, 3000)).toEqual({
      promotion_1: '2do al 80% — vigente 18/11 al 24/11',
      promotion_2: null,
      offer_price_1: 1800, // 3000 x (1 - 0.80 / 2)
      offer_price_2: null,
      unit_discount: 0.4,
    });
  });

  it('keeps a card quantity deal as a payment method, in any bucket', () => {
    const promos = mapCencosudPromotions(
      [{ bucket: 'jumbo_prime', promo: { ...pct30.promo, code: '2do al 70%', providers: ['galicia'] } }],
      5700,
      NOW,
    );
    expect(promos.map((p) => p.type)).toEqual(['payment_method']);
  });

  it('skips promos outside their validity window', () => {
    expect(mapCencosudPromotions([pct30], 5700, new Date('2026-11-09T10:00:00-03:00'))).toEqual([]);
  });

  it('puts priced promos before text-only ones', () => {
    const promos = mapCencosudPromotions(
      [generic({ ...pct30.promo, code: '2do al 70%' }), pct30],
      5700,
      NOW,
    );
    expect(promos[0]?.offerPrice).toBe(3990);
  });
});

describe('retypeCencosudPromotions (stored rows)', () => {
  const storedPrime: Promotion = {
    type: 'loyalty',
    description: '2do al 80% — vigente 18/11 al 24/11',
    raw: { bucket: 'jumbo_prime', code: '2do al 80%', categoryType: 'segundo_al', providers: [], days: {} },
  };

  it('types a stored jumbo_prime quantity deal as a bundle', () => {
    const stored = [storedPrime];
    const out = retypeCencosudPromotions(stored);
    expect(out).not.toBe(stored);
    expect(stored[0]!.type).toBe('loyalty');
    expect(out.map((p) => p.type)).toEqual(['bundle']);
    expect(out[0]).toMatchObject({ description: storedPrime.description, raw: storedPrime.raw });
  });

  it('returns the same array when no type changes', () => {
    const percent: Promotion = { ...storedPrime, description: '30%', raw: { bucket: 'jumbo_prime', code: '30%' } };
    const generic: Promotion = { type: 'bundle', description: '2x1', raw: { bucket: 'generic', code: '2x1', providers: [], days: {} } };
    const carrefour: Promotion = { type: 'loyalty', description: 'PROMO-2do al 50% Mi Crf', raw: { Name: 'PROMO-2do al 50% Mi Crf' } };
    const list = [percent, generic, carrefour, { type: 'discount' as const, description: '25%' }];
    expect(retypeCencosudPromotions(list)).toBe(list);
  });
});

describe('extractAtomoPromotions', () => {
  it('flags "En oferta" without a real reduction as text only', () => {
    const html =
      '<body id="product" class="page-product product-on-sale product-id-40035">' +
      '<div data-product="{&quot;price_without_reduction&quot;:3479.99988,&quot;has_discount&quot;:false}">';
    expect(extractAtomoPromotions(html, 3480)).toEqual({
      promotions: [{ type: 'unknown', description: 'En oferta' }],
    });
  });

  it('uses regular_price_amount as list price on a real discount', () => {
    const html =
      '<body class="page-product product-on-sale">' +
      '<div data-product="{&quot;has_discount&quot;:true,&quot;regular_price_amount&quot;:4000}">';
    const r = extractAtomoPromotions(html, 3000);
    expect(r.listPrice).toBe(4000);
    expect(r.promotions[0]).toMatchObject({ type: 'discount', offerPrice: 3000, discountPct: 25 });
  });

  it('returns nothing for a regular product', () => {
    expect(extractAtomoPromotions('<body class="page-product">', 1000)).toEqual({ promotions: [] });
  });
});

describe('parseLaReinaHtml stock', () => {
  const log = { debug: () => undefined } as unknown as Logger;
  const page = (extra: string): string =>
    `<h1 class='seo-title'>Lavandina</h1><div class='TotPreTik'>$4.006,<b>00</b></div>${extra}`;
  const ctx = { externalId: '7798125150139', externalUrl: 'https://www.lareinaonline.com.ar/productosdet.asp?Pr=7798125150139', logger: log };

  it('marks "SIN STOCK" pages out of stock but keeps the price', () => {
    const r = parseLaReinaHtml(
      page('<div style="display:inline-block; color: red; font-size: medium;">SIN STOCK</div>'),
      ctx,
    );
    expect(r).toMatchObject({ inStock: false, price: 4006 });
  });

  it('keeps regular pages in stock', () => {
    expect(parseLaReinaHtml(page(''), ctx).inStock).toBe(true);
  });
});
