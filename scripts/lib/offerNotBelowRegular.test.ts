import { describe, expect, it } from 'vitest';
import { clientOfferColumns, offerNotBelowRegularFix, type StoredOfferRow } from './offerNotBelowRegular.js';

const row = (over: Partial<StoredOfferRow>): StoredOfferRow => ({
  source: 'instore',
  price: 1000,
  list_price: null,
  offer_price_1: null,
  offer_price_2: null,
  promotion_1: null,
  promotion_2: null,
  promotions: [],
  regular_missing: false,
  ...over,
});

const wholesale = (price: number, offer: number, source = 'instore') =>
  row({
    source,
    price,
    offer_price_1: offer,
    promotion_1: 'Precio mayorista desde 4 u.',
    promotions: [{ type: 'wholesale', description: 'Precio mayorista desde 4 u.', min_units: 4 }],
  });

describe('clientOfferColumns (as client_base shows a row)', () => {
  it('takes the struck price as the regular and the lower of price and offer', () => {
    expect(clientOfferColumns(row({ price: 900, list_price: 1000, offer_price_1: 950 }))).toEqual({
      regular: 1000,
      offer1: 900,
      offer2: null,
    });
  });

  it('has no regular when it is flagged missing', () => {
    expect(clientOfferColumns(row({ offer_price_1: 1000, regular_missing: true })).regular).toBeNull();
  });
});

describe('offerNotBelowRegularFix', () => {
  it('drops a store visit wholesale price above the regular, its text and promotion, and keeps it in raw_data', () => {
    expect(offerNotBelowRegularFix(wholesale(3923.91, 6310))).toEqual({
      kind: 'instore_wholesale_above',
      column: 'Precio_c_Oferta_1',
      offer: 6310,
      regular: 3923.91,
      next: { offer_price_1: null, promotion_1: null, promotions: [] },
      rawMarks: { wholesale_not_below_regular: 6310 },
    });
  });

  it('handles the copied rows of a visit the same way', () => {
    expect(offerNotBelowRegularFix(wholesale(1559, 1714.9, 'instore-carry-forward'))?.kind).toBe('instore_wholesale_above');
  });

  it('drops a wholesale price equal to the regular without a mark', () => {
    expect(offerNotBelowRegularFix(wholesale(1000, 1000))).toMatchObject({ kind: 'instore_wholesale_equal', rawMarks: {} });
  });

  it('leaves a lower wholesale price alone', () => {
    expect(offerNotBelowRegularFix(wholesale(1000, 900))).toBeNull();
  });

  it('drops a flyer offer equal to its price, and keeps the text', () => {
    const flyer = row({ source: 'revista', price: 1672, offer_price_1: 1672, promotion_1: 'OFERTA' });
    expect(offerNotBelowRegularFix(flyer)).toMatchObject({ kind: 'flyer_offer_not_below', next: { offer_price_1: null } });
  });

  it('leaves a flyer with an empty regular alone: the price is the offer (decision 3)', () => {
    const flyer = row({ source: 'revista', price: 1672, offer_price_1: 1672, regular_missing: true });
    expect(offerNotBelowRegularFix(flyer)).toBeNull();
  });

  it('recomputes a manual row with the promotion math, which drops it', () => {
    const manual = row({
      source: 'manual',
      price: 2900,
      offer_price_1: 2900,
      promotion_1: 'Precio con descuento',
      promotions: [{ type: 'discount', description: 'Precio con descuento', offerPrice: 2900 }],
    });
    expect(offerNotBelowRegularFix(manual)).toMatchObject({
      kind: 'manual_offer_not_below',
      next: { promotion_1: null, offer_price_1: null },
    });
  });

  it('leaves interest-free installments at the selling price alone', () => {
    const cuotas = row({ source: 'manual', price: 4429, offer_price_2: 4429, promotion_2: '3 cuotas de $1476.33' });
    expect(offerNotBelowRegularFix(cuotas)).toBeNull();
  });

  it('leaves web rows to backfill-promo-columns', () => {
    expect(offerNotBelowRegularFix(wholesale(1000, 1200, null as unknown as string))).toBeNull();
    expect(offerNotBelowRegularFix({ ...wholesale(1000, 1200), source: 'ecomodico_pdp' })).toBeNull();
  });
});
