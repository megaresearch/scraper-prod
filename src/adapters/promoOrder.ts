/**
 * Client column order for promotions.
 *
 * The export has two text slots. The product promo (a shelf markdown or a
 * multi-unit deal such as "2do al 70%") goes in Promoción_1. A card or account
 * promo ("Tarjeta Carrefour", "Cuenta Digital") goes in Promoción_2. Card
 * deals are conditional, so they never become Precio_c/Oferta.
 */
import type { Promotion } from './types.js';

/** Names that mean "only if you pay with this card / account", not a shelf price. */
export const PAYMENT_PROMO_RE =
  /tarjeta|cuenta\s+digital|cred[ií]to|d[eé]bito|prepaga|naranja|cabal|amex|visa|master|santander|galicia|bna|bsf|cencosud/i;

/** True for a card, account, or loyalty deal. Also matches the name when the type was stored as a generic discount. */
export function isPaymentPromo(promo: Pick<Promotion, 'type' | 'description'>): boolean {
  if (promo.type === 'payment_method' || promo.type === 'loyalty') return true;
  return PAYMENT_PROMO_RE.test(promo.description);
}

/**
 * Product promo first, then one payment promo, then the rest.
 * When both kinds exist, slot 1 is the product and slot 2 is the payment,
 * even if the site listed the card first.
 */
export function orderClientPromotions(promotions: Promotion[]): Promotion[] {
  const product: Promotion[] = [];
  const payment: Promotion[] = [];
  for (const promo of promotions) {
    if (isPaymentPromo(promo)) payment.push(promo);
    else product.push(promo);
  }
  if (product.length > 0 && payment.length > 0) {
    return [product[0]!, payment[0]!, ...product.slice(1), ...payment.slice(1)];
  }
  return [...product, ...payment];
}

/** One VTEX PromotionTeaser name, without a price. The teaser is text only. */
export function vtexTeaserPromotion(name: string, minimumQuantity?: number): Promotion {
  const multi =
    (minimumQuantity ?? 0) > 1 ||
    /\b\d+\s*(?:do|da|er|ra)\b/i.test(name) ||
    /\d\s*x\s*\d/i.test(name);
  return {
    type: PAYMENT_PROMO_RE.test(name) ? 'payment_method' : multi ? 'bundle' : 'discount',
    description: name,
  };
}
