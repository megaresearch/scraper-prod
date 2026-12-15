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
} from './promotions.js';
import type { Promotion } from '../adapters/types.js';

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

  it('keeps a card deal out of the offer price and behind the product promo', () => {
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
    expect(flat.offer_price_2).toBeNull();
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

describe('Coto offers keep their published price', () => {
  it('uses precioDescuento and leaves a card comment out of slot 1', () => {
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
    expect(flat.offer_price_2).toBeNull();
  });
});
