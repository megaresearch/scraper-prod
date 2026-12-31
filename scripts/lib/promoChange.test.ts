import { describe, expect, it } from 'vitest';
import { flattenPromotions, withDirectMarkdown } from '../../src/worker/promotions.js';
import type { Promotion } from '../../src/adapters/types.js';
import { classifyPromoChange, type PromoCols } from './promoChange.js';

const card: Promotion = { type: 'payment_method', description: 'Tarjeta Carrefour 15%' };
const miCrf: Promotion = { type: 'bundle', description: 'PROMO-2do al 50% Mi Crf Max 8 unidades' };
const deal: Promotion = { type: 'bundle', description: '2do al 70%' };
const markdown: Promotion = { type: 'discount', description: '25%', discountPct: 25 };

const cols = (over: Partial<PromoCols>): PromoCols => ({
  promotion_1: null,
  promotion_2: null,
  offer_price_1: null,
  offer_price_2: null,
  unit_discount: null,
  ...over,
});

/** What today's rule writes for the row, and why it differs from `before`. */
const kind = (before: PromoCols, promotions: Promotion[], price = 1000, list: number | null = null) =>
  classifyPromoChange(before, flattenPromotions(promotions, price, list), promotions);

describe('classifyPromoChange', () => {
  it('a card alone in Promoción_1 moves to Promoción_2', () => {
    expect(kind(cols({ promotion_1: card.description }), [card])).toBe('card_p1_to_p2');
  });

  it('a Mi Crf deal priced in Promoción_1 moves to Promoción_2 without its price', () => {
    const before = cols({ promotion_1: miCrf.description, offer_price_1: 750, unit_discount: 0.25 });
    expect(kind(before, [miCrf])).toBe('loyalty_to_p2');
  });

  it('a Mi Crf deal leaves both columns when the site listed a card first', () => {
    const before = cols({ promotion_1: miCrf.description, promotion_2: card.description, offer_price_1: 750, unit_discount: 0.25 });
    expect(kind(before, [card, miCrf])).toBe('loyalty_dropped');
  });

  it('a Mi Crf deal priced in Promoción_2 loses its price', () => {
    const before = cols({
      promotion_1: deal.description,
      promotion_2: miCrf.description,
      offer_price_1: 650,
      offer_price_2: 750,
      unit_discount: 0.35,
    });
    expect(kind(before, [deal, miCrf])).toBe('loyalty_unpriced');
  });

  it('a Mi Crf deal out of the slots no longer drives the unit discount', () => {
    // Same slots. The Mi Crf 25 % was the largest discount; "2do al 20%" gives 10 %.
    const weak: Promotion = { type: 'bundle', description: '2do al 20%' };
    const before = cols({
      promotion_1: weak.description,
      promotion_2: card.description,
      offer_price_1: 900,
      offer_price_2: 850,
      unit_discount: 0.25,
    });
    expect(kind(before, [card, weak, miCrf])).toBe('loyalty_unpriced');
  });

  it('a card, loyalty or installments deal in Promoción_2 gets its price', () => {
    expect(kind(cols({ promotion_2: card.description }), [card])).toBe('secondary_priced');
    expect(kind(cols({ promotion_2: miCrf.description }), [miCrf])).toBe('secondary_priced');
    const cuotas: Promotion = { type: 'payment_method', description: '3 cuotas de $1476.33' };
    expect(kind(cols({ promotion_2: cuotas.description }), [cuotas], 4429)).toBe('secondary_priced');
  });

  it('installments with interest leave Promoción_2', () => {
    const cuotas: Promotion = { type: 'payment_method', description: '3 cuotas de $1600' };
    expect(kind(cols({ promotion_2: cuotas.description }), [cuotas], 4429)).toBe('installments_dropped');
  });

  it('two product deals push the card out of Promoción_2', () => {
    const before = cols({ promotion_1: markdown.description, promotion_2: card.description, offer_price_1: 750, unit_discount: 0.25 });
    expect(kind(before, [card, markdown, deal])).toBe('secondary_dropped');
  });

  it('a Cencosud quantity deal typed again moves to Promoción_1, or stays behind another product deal', () => {
    const prime: Promotion = { type: 'bundle', description: '2do al 80% — vigente 18/11 al 24/11' };
    const alone = cols({ promotion_2: prime.description, offer_price_2: 1800 });
    expect(classifyPromoChange(alone, flattenPromotions([prime], 3000), [prime], { retyped: true })).toBe('deal_to_p1');
    const behind = cols({ promotion_1: markdown.description, promotion_2: prime.description, offer_price_1: 2250, offer_price_2: 1800, unit_discount: 0.25 });
    expect(classifyPromoChange(behind, flattenPromotions([markdown, prime], 3000), [markdown, prime], { retyped: true })).toBe(
      'deal_retyped',
    );
  });

  it('a struck price with no product deal gets "Rebaja directa"', () => {
    const named = (promos: Promotion[], price: number, list: number) =>
      withDirectMarkdown(flattenPromotions(promos, price, list), price, list);
    expect(classifyPromoChange(cols({}), named([], 959, 1278.67), [])).toBe('direct_markdown');
    const withCard = cols({ promotion_2: card.description, offer_price_2: 850 });
    expect(classifyPromoChange(withCard, named([card], 1000, 1250), [card])).toBe('direct_markdown');
  });

  it('a promotion priced at the regular leaves its slot', () => {
    const atPrice: Promotion = { type: 'discount', description: 'Precio especial', offerPrice: 1000 };
    const before = cols({ promotion_1: atPrice.description, offer_price_1: 1000 });
    expect(classifyPromoChange(before, flattenPromotions([atPrice], 1000), [atPrice], { regular: 1000 })).toBe(
      'offer_not_below_regular',
    );
  });

  it('keeps the earlier reasons for rows whose slots do not move', () => {
    const struck = cols({ promotion_1: '- 35%', offer_price_1: 3591.25, unit_discount: 0.35 });
    expect(kind(struck, [{ type: 'discount', description: '- 35%', discountPct: 35 }], 5525, 8500)).toBe(
      'struck_double_discount',
    );
    expect(kind(cols({ promotion_1: deal.description }), [deal])).toBe('bundle_unit_price');
  });
});
