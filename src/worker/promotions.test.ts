/**
 * Regression tests for promotion flattening.
 *
 * The headline case is the bug that took out every Carrefour product: a 15%
 * "Tarjeta Carrefour" teaser (discountPct = 15) was being written straight into
 * `unit_discount numeric(5,4)`, which can only hold values < 10 -> Postgres
 * 22003 "numeric field overflow". These tests pin the percent->fraction
 * conversion, the clamping safety net, and the offer-price math.
 */

import { describe, it, expect } from 'vitest';
import {
  bundleUnitFactor,
  flattenPromotions,
  discountPctToFraction,
  installmentsInterestFree,
  textDiscountPct,
  withDirectMarkdown,
  DIRECT_MARKDOWN_TEXT,
} from './promotions.js';
import type { Promotion } from '../adapters/types.js';
import { pricePointFromSnapshot } from '../shared/priceRules.js';

const promo = (over: Partial<Promotion>): Promotion => ({
  type: 'discount',
  description: 'test',
  ...over,
});

describe('discountPctToFraction', () => {
  it('converts a percentage to a fraction', () => {
    expect(discountPctToFraction(15)).toBe(0.15);
    expect(discountPctToFraction(7.5)).toBe(0.075);
  });

  it('returns null for missing / zero / negative / NaN', () => {
    expect(discountPctToFraction(null)).toBeNull();
    expect(discountPctToFraction(undefined)).toBeNull();
    expect(discountPctToFraction(0)).toBeNull();
    expect(discountPctToFraction(-5)).toBeNull();
    expect(discountPctToFraction(Number.NaN)).toBeNull();
  });

  it('clamps malformed percentages so unit_discount can never overflow', () => {
    // A bad teaser of "150%" must clamp to 1.0 (fits numeric(5,4)), not 1.5.
    expect(discountPctToFraction(150)).toBe(1);
    expect(discountPctToFraction(100)).toBe(1);
  });
});

describe('flattenPromotions', () => {
  it('stores a 15% shelf discount as the fraction 0.15 (the overflow regression)', () => {
    const flat = flattenPromotions(
      [promo({ description: '15% off', discountPct: 15 })],
      1000,
    );
    expect(flat.unit_discount).toBe(0.15);
    // and must be small enough to fit numeric(5,4)
    expect(Math.abs(flat.unit_discount as number)).toBeLessThan(10);
  });

  it('puts a card deal behind the product promo, each with its own price', () => {
    const flat = flattenPromotions(
      [
        promo({
          type: 'payment_method',
          description: 'Tarjeta Carrefour 15%',
          discountPct: 15,
        }),
        promo({
          type: 'payment_method',
          description: 'Cuenta Digital Carrefour 15% Off Viernes',
          discountPct: 15,
        }),
        promo({ description: 'PROMO-2do al 70% Max 8 unidades' }),
      ],
      3239,
    );
    expect(flat.promotion_1).toBe('PROMO-2do al 70% Max 8 unidades');
    expect(flat.promotion_2).toBe('Tarjeta Carrefour 15%');
    // Poett Brisa Polar, Carrefour: two for 3239 + 971.70, so 65% each.
    expect(flat.offer_price_1).toBe(2105.35);
    // The card on its own: 15% off the selling price, not on top of slot 1.
    expect(flat.offer_price_2).toBe(2753.15);
    // The card never drives the unit discount.
    expect(flat.unit_discount).toBe(0.35);
  });

  it('computes offer price from a percentage discount (not as a fraction)', () => {
    const flat = flattenPromotions(
      [promo({ description: '15% off', discountPct: 15 })],
      1000,
    );
    // 1000 * (1 - 0.15) = 850, NOT 1000 * (1 - 15) = -14000
    expect(flat.offer_price_1).toBe(850);
  });

  it('prefers an exact published offerPrice over a rounded percentage', () => {
    // Coto publishes both "20%Dto" and the exact "$1520.00" — trust the exact
    // price for Precio_c_Oferta_1, but still derive unit_discount from the %.
    const flat = flattenPromotions(
      [promo({ description: '20%Dto', discountPct: 20, offerPrice: 1520 })],
      1900,
    );
    expect(flat.offer_price_1).toBe(1520);
    expect(flat.unit_discount).toBe(0.2);
  });

  it('computes offer price from an absolute discount amount', () => {
    const flat = flattenPromotions(
      [promo({ description: '$200 off', discountAmount: 200 })],
      1000,
    );
    expect(flat.offer_price_1).toBe(800);
    expect(flat.unit_discount).toBeNull();
  });

  it('never produces a negative offer price', () => {
    const flat = flattenPromotions(
      [promo({ description: 'huge', discountAmount: 5000 })],
      1000,
    );
    expect(flat.offer_price_1).toBe(0);
  });

  it('picks the largest discount across promotions for unit_discount', () => {
    const flat = flattenPromotions(
      [
        promo({ description: 'a', discountPct: 10 }),
        promo({ description: 'b', discountPct: 25 }),
      ],
      1000,
    );
    expect(flat.unit_discount).toBe(0.25);
    expect(flat.promotion_1).toBe('a');
    expect(flat.promotion_2).toBe('b');
  });

  it('returns all-null for no promotions', () => {
    const flat = flattenPromotions([], 1000);
    expect(flat).toEqual({
      promotion_1: null,
      promotion_2: null,
      offer_price_1: null,
      offer_price_2: null,
      unit_discount: null,
    });
  });
});

describe('bundleUnitFactor', () => {
  it.each([
    ['PROMO-2do al 70% Max 8 unidades Combinable AYUDIN-Reg-2-70-B', 0.65],
    ['PROMO-2do al 50% Mi Crf Max 8 unidades Combinable CIF-Reg-2-50-Giga', 0.75],
    ['2do al 80% — vigente 20/11 al 22/11', 0.6],
    ['2da Unidad al 50%', 0.75],
    ['50% Dto en la 2da Unidad', 0.75],
    ['Promo 2do80 Porc (2al80descuento)', 0.6],
    ['3x2 FOLDER 03/12 al 09/12', 2 / 3],
    ['3X2 FOLDER 26-11 AL 02-12', 2 / 3],
    ['2x1 — vigente 20/11 al 22/11', 0.5],
    ['Lleva 3 Pagá 2', 2 / 3],
  ])('prices %s', (text, factor) => {
    expect(bundleUnitFactor(text)).toBeCloseTo(factor, 6);
  });

  it.each([
    ['Tarjeta Carrefour 15%'],
    ['En oferta'],
    ['Pack 6x1L'],
    ['Precio mayorista desde 3 u.'],
    ['vigente 04/12 al 06/12'],
    [''],
  ])('leaves %s alone', (text) => {
    expect(bundleUnitFactor(text)).toBeNull();
  });
});

describe('flattenPromotions with a struck price', () => {
  it('does not apply the site badge twice (La Coope "- 35%")', () => {
    // List 8500, selling 5525: the badge is the markdown itself.
    const flat = flattenPromotions([promo({ description: '- 35%', discountPct: 35 })], 5525, 8500);
    expect(flat.offer_price_1).toBe(5525);
    expect(flat.unit_discount).toBe(0.35);
  });

  it('prices a multi-unit deal on the regular and keeps the lower of the two', () => {
    // Regular 1000, selling 900. "2do al 70%" on the regular is 650 < 900.
    const deal = flattenPromotions([promo({ type: 'bundle', description: '2do al 70%' })], 900, 1000);
    expect(deal.offer_price_1).toBe(650);
    // "2do al 10%" on the regular is 950 > 900: the struck selling price wins.
    const small = flattenPromotions([promo({ type: 'bundle', description: '2do al 10%' })], 900, 1000);
    expect(small.offer_price_1).toBe(900);
  });

  it('ignores a list price that is not above the selling price', () => {
    const flat = flattenPromotions([promo({ type: 'bundle', description: '3x2' })], 1200, 1200);
    expect(flat.offer_price_1).toBe(800);
  });
});

describe('withDirectMarkdown: a struck price with no product deal (F5.6)', () => {
  const named = (promos: Promotion[], price: number, list: number | null) =>
    withDirectMarkdown(flattenPromotions(promos, price, list), price, list);

  it('names it in Promoción_1 at the selling price', () => {
    // Carrefour, regular $1.278,67 struck, selling $959.
    expect(named([], 959, 1278.67)).toEqual({
      promotion_1: DIRECT_MARKDOWN_TEXT,
      promotion_2: null,
      offer_price_1: 959,
      offer_price_2: null,
      unit_discount: null,
    });
  });

  it('keeps a card or loyalty deal in Promoción_2', () => {
    const card = promo({ type: 'payment_method', description: 'Tarjeta Carrefour 15%' });
    expect(named([card], 1000, 1250)).toMatchObject({
      promotion_1: DIRECT_MARKDOWN_TEXT,
      offer_price_1: 1000,
      promotion_2: card.description,
      offer_price_2: 850,
    });
  });

  it('leaves a product deal in Promoción_1 alone', () => {
    const deal = promo({ type: 'bundle', description: '2do al 70%' });
    expect(named([deal], 900, 1000)).toMatchObject({ promotion_1: '2do al 70%', offer_price_1: 650 });
  });

  it('invents no text without a struck price', () => {
    expect(named([], 959, null).promotion_1).toBeNull();
    expect(named([], 959, 959).promotion_1).toBeNull();
    expect(named([], 0, 100).promotion_1).toBeNull();
  });
});

describe('an offer that is not below the regular is not an offer (F5.8)', () => {
  it('drops a promotion priced at or above the selling price, text and price', () => {
    const same = promo({ description: 'Precio especial', offerPrice: 1000 });
    expect(flattenPromotions([same], 1000)).toEqual({
      promotion_1: null,
      promotion_2: null,
      offer_price_1: null,
      offer_price_2: null,
      unit_discount: null,
    });
    expect(flattenPromotions([promo({ description: 'Oferta', offerPrice: 1100 })], 1000).promotion_1).toBeNull();
  });

  it('lets the next promotion take the slot', () => {
    const same = promo({ description: 'Precio especial', offerPrice: 1000 });
    const deal = promo({ type: 'bundle', description: '2do al 70%' });
    expect(flattenPromotions([same, deal], 1000)).toMatchObject({ promotion_1: '2do al 70%', offer_price_1: 650, promotion_2: null });
  });

  it('compares with the struck price when there is one', () => {
    // Struck 1200, selling 1000: an offer of 1100 is below the regular and stays (shown as the lower, 1000).
    expect(flattenPromotions([promo({ description: 'Oferta', offerPrice: 1100 })], 1000, 1200).promotion_1).toBe('Oferta');
    expect(flattenPromotions([promo({ description: 'Oferta', offerPrice: 1200 })], 1000, 1200).promotion_1).toBeNull();
  });

  it('keeps interest-free installments at the selling price', () => {
    const cuotas = promo({ type: 'payment_method', description: '3 cuotas de $1476.33' });
    expect(flattenPromotions([cuotas], 4429)).toMatchObject({ promotion_2: cuotas.description, offer_price_2: 4429 });
  });

  it('keeps the offer when the regular is empty (decision 3)', () => {
    const typed = promo({ description: 'Precio con descuento', offerPrice: 2900 });
    expect(flattenPromotions([typed], 2900, null, { regularMissing: true })).toMatchObject({
      promotion_1: 'Precio con descuento',
      offer_price_1: 2900,
    });
  });
});

describe('Coto offers keep their published price', () => {
  it('uses precioDescuento and prices the card deal in slot 2', () => {
    const flat = flattenPromotions(
      [
        promo({ description: '20%Dto', discountPct: 20, offerPrice: 1520 }),
        promo({ type: 'payment_method', description: 'Tarjeta Comunidad Coto 10%', discountPct: 10 }),
      ],
      1900,
    );
    expect(flat.promotion_1).toBe('20%Dto');
    expect(flat.offer_price_1).toBe(1520);
    expect(flat.promotion_2).toBe('Tarjeta Comunidad Coto 10%');
    expect(flat.offer_price_2).toBe(1710);
  });
});

describe('client slots: primary promotions first, card and loyalty in Promoción_2', () => {
  const card = promo({ type: 'payment_method', description: 'Tarjeta Carrefour 15%', discountPct: 15 });
  const miCrf = promo({
    type: 'bundle',
    description: 'PROMO-2do al 50% Mi Crf Max 8 unidades Combinable CIF-Reg-2-50-Gigante10 al 17.12',
  });

  it('one primary and a card: each priced in its slot', () => {
    const flat = flattenPromotions([promo({ type: 'bundle', description: '2do al 70%' }), card], 1000);
    expect(flat).toEqual({
      promotion_1: '2do al 70%',
      promotion_2: 'Tarjeta Carrefour 15%',
      offer_price_1: 650,
      offer_price_2: 850,
      unit_discount: 0.35,
    });
  });

  it('two primaries and a card: both primaries priced, the card left out', () => {
    const flat = flattenPromotions(
      [card, promo({ description: '25%', discountPct: 25 }), promo({ type: 'bundle', description: '2do al 70%' })],
      1000,
    );
    expect(flat).toEqual({
      promotion_1: '25%',
      promotion_2: '2do al 70%',
      offer_price_1: 750,
      offer_price_2: 650,
      unit_discount: 0.35,
    });
  });

  it('prices a second primary like the first one, under a struck price too', () => {
    // List 1000, selling 900: "10%" never goes below the selling price, and
    // "2do al 70%" is priced on the regular.
    const flat = flattenPromotions(
      [promo({ description: '10%', discountPct: 10 }), promo({ type: 'bundle', description: '2do al 70%' })],
      900,
      1000,
    );
    expect(flat.offer_price_1).toBe(900);
    expect(flat.offer_price_2).toBe(650);
  });

  it('only a card: Promoción_1 empty, the card in Promoción_2 with its price', () => {
    expect(flattenPromotions([card], 1000)).toEqual({
      promotion_1: null,
      promotion_2: 'Tarjeta Carrefour 15%',
      offer_price_1: null,
      offer_price_2: 850,
      unit_discount: null,
    });
  });

  it('only one primary: Promoción_2 empty', () => {
    const flat = flattenPromotions([promo({ description: '20%Dto', discountPct: 20, offerPrice: 1520 })], 1900);
    expect(flat.promotion_1).toBe('20%Dto');
    expect(flat.promotion_2).toBeNull();
    expect(flat.offer_price_2).toBeNull();
  });

  it('a Mi Crf deal is loyalty: Promoción_2 with its unit price, no unit discount', () => {
    // Stored as a bundle before the loyalty matcher existed: the text decides.
    expect(flattenPromotions([miCrf], 3239)).toEqual({
      promotion_1: null,
      promotion_2: miCrf.description,
      offer_price_1: null,
      offer_price_2: 2429.25,
      unit_discount: null,
    });
    const withDeal = flattenPromotions([miCrf, promo({ type: 'bundle', description: '2do al 70%' })], 1000);
    expect(withDeal).toEqual({
      promotion_1: '2do al 70%',
      promotion_2: miCrf.description,
      offer_price_1: 650,
      offer_price_2: 750,
      unit_discount: 0.35,
    });
  });

  it("a Cencosud members' deal is loyalty by its type", () => {
    const prime = promo({ type: 'loyalty', description: '2do al 80% — vigente 18/11 al 24/11' });
    const flat = flattenPromotions([prime], 5700);
    expect(flat.promotion_1).toBeNull();
    expect(flat.promotion_2).toBe('2do al 80% — vigente 18/11 al 24/11');
    expect(flat.offer_price_2).toBe(3420);
    expect(flat.unit_discount).toBeNull();
  });

  it('a card with a struck price: off the selling price, and the client view still shows the shelf offer', () => {
    // Regular 1000 struck, selling 900, plus a card deal.
    const flat = flattenPromotions([card], 900, 1000);
    expect(flat.promotion_1).toBeNull();
    expect(flat.promotion_2).toBe('Tarjeta Carrefour 15%');
    expect(flat.offer_price_1).toBeNull();
    // The card discount comes off what the shopper pays (Carrefour's cart).
    expect(flat.offer_price_2).toBe(765);
    // The client view (migration 040) puts the selling price in
    // Precio_c_Oferta_1 under a struck price, whatever Promoción_1 says.
    const point = pricePointFromSnapshot({
      scraped_at: '2026-12-10T12:00:00Z',
      status: 'ok',
      price: 900,
      list_price: 1000,
      offer_price_1: flat.offer_price_1,
      offer_price_2: flat.offer_price_2,
      promotion_1: flat.promotion_1,
      promotion_2: flat.promotion_2,
      raw_data: {},
    });
    expect(point.regular).toBe(1000);
    expect(point.offer).toBe(900);
    // Precio_MasBajo counts the card price.
    expect(point.lowest).toBe(765);
  });

  it('a card that states its percentage only in the text', () => {
    // Carrefour's teasers carry no number: the text has it.
    const martes = promo({ type: 'payment_method', description: 'Tarjeta Carrefour 20% Off Martes' });
    expect(flattenPromotions([martes], 1200).offer_price_2).toBe(960);
    const cyber = promo({
      type: 'payment_method',
      description: '35% Off Tarjeta Carrefour o Cuenta digital Max 8  10 al 17.12 ',
    });
    expect(flattenPromotions([cyber], 1000).offer_price_2).toBe(650);
    // Limpiador Carrefour Essential marina: struck 1490, selling 1341.
    const plain = promo({ type: 'payment_method', description: 'Tarjeta Carrefour 15%' });
    expect(flattenPromotions([plain], 1341, 1490).offer_price_2).toBe(1139.85);
  });

  it('a loyalty multi-unit deal under a struck price is priced like a product one (decision 1)', () => {
    // Carrefour's cart, 17/12/2026: two units of a 2050 product struck to 1886
    // with "2do al 50%" cost 1537.50 each, on the regular.
    const flat = flattenPromotions([miCrf], 1886, 2050);
    expect(flat.offer_price_2).toBe(1537.5);
  });

  it('a product text with a percentage but no number stays without a price', () => {
    // "25% más gratis" is more product, not a lower price: only card and
    // loyalty texts are read for a percentage.
    const flat = flattenPromotions([promo({ description: '25% más gratis' })], 1000);
    expect(flat.promotion_1).toBe('25% más gratis');
    expect(flat.offer_price_1).toBeNull();
  });
});

describe('installments', () => {
  const cuotas = (description: string) => promo({ type: 'payment_method', description });

  it('interest-free installments go in Promoción_2 at the selling price', () => {
    // Coto: 3 x 1476.33 = 4428.99, the price.
    expect(flattenPromotions([cuotas('3 cuotas de $1476.33')], 4429)).toEqual({
      promotion_1: null,
      promotion_2: '3 cuotas de $1476.33',
      offer_price_1: null,
      offer_price_2: 4429,
      unit_discount: null,
    });
    // Coto prices them on its own discounted price: a total below the price.
    const flat = flattenPromotions(
      [promo({ description: '20%Dto — No acumulable con otras promos', discountPct: 20, offerPrice: 3543.2 }), cuotas('6 cuotas de $590.53')],
      4429,
    );
    expect(flat.offer_price_1).toBe(3543.2);
    expect(flat.promotion_2).toBe('6 cuotas de $590.53');
    expect(flat.offer_price_2).toBe(4429);
    expect(flattenPromotions([cuotas('6 cuotas sin interés')], 1000).offer_price_2).toBe(1000);
  });

  it('installments with interest go in no slot', () => {
    const flat = flattenPromotions([cuotas('3 cuotas de $1600')], 4429);
    expect(flat.promotion_2).toBeNull();
    expect(flat.offer_price_2).toBeNull();
    // A card deal behind them takes the slot.
    const withCard = flattenPromotions([cuotas('3 cuotas de $1600'), cuotas('Tarjeta Coto 10%')], 4429);
    expect(withCard.promotion_2).toBe('Tarjeta Coto 10%');
    expect(withCard.offer_price_2).toBe(3986.1);
  });

  it('a card discount that also offers installments is priced by its discount', () => {
    const flat = flattenPromotions([cuotas('Tarjeta Coto 20% y 6 cuotas sin interés')], 1000);
    expect(flat.offer_price_2).toBe(800);
    // Its installments never take it out of the slots.
    expect(flattenPromotions([cuotas('Tarjeta Coto 20% en 3 cuotas de $900')], 1000).offer_price_2).toBe(800);
  });

  it('installments that do not say their amount stay without a price (the monitor marks them)', () => {
    const flat = flattenPromotions([cuotas('3 cuotas')], 4429);
    expect(flat.promotion_2).toBe('3 cuotas');
    expect(flat.offer_price_2).toBeNull();
  });

  it.each([
    ['3 cuotas de $1476.33', 4429, true],
    ['3 cuotas de $1.476,33', 4429, true],
    ['3 cuotas fijas de $ 1476,33', 4429, true],
    ['12 cuotas de $1.000', 12000, true],
    ['3 cuotas de $1600', 4429, false],
    ['6 cuotas sin interés', 1000, true],
    ['3 cuotas', 4429, null],
    ['Descuento con medio de pago', 4429, null],
  ] as const)('%s at %d: interest-free %s', (text, price, expected) => {
    expect(installmentsInterestFree(text, price)).toBe(expected);
  });
});

describe('textDiscountPct', () => {
  it.each([
    ['Tarjeta Carrefour 15%', 15],
    ['Tarjeta Carrefour 20% Off Martes', 20],
    ['Cuenta Digital Carrefour 15% Off Viernes', 15],
    ['35% Off Tarjeta Carrefour o Cuenta digital Max 8  10 al 17.12 ', 35],
    ['Más Club 12,5% de descuento', 12.5],
  ] as const)('%s is %d%%', (text, pct) => {
    expect(textDiscountPct(text)).toBe(pct);
  });

  it.each([['Hasta 40% con Tarjeta Carrefour'], ['Tarjeta Carrefour'], ['3 cuotas de $1476.33'], ['100% Tarjeta'], ['']])(
    'leaves %s alone',
    (text) => {
      expect(textDiscountPct(text)).toBeNull();
    },
  );
});
