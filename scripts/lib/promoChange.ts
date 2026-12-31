/**
 * Why a row's promotion columns change when they are recomputed with today's
 * slot rule (src/adapters/promoOrder.ts). Pure, for the backfill's report.
 */
import { isInstallmentsPromo, isLoyaltyPromo, isPaymentPromo } from '../../src/adapters/promoOrder.js';
import { DIRECT_MARKDOWN_TEXT } from '../../src/worker/promotions.js';
import type { Promotion } from '../../src/adapters/types.js';

export type PromoCols = {
  promotion_1: string | null;
  promotion_2: string | null;
  offer_price_1: number | null;
  offer_price_2: number | null;
  unit_discount: number | null;
};

export type PromoChangeKind =
  /**
   * A quantity deal stored as a loyalty one (Cencosud's "2do al 80%" under
   * jumbo_prime) moves from Promoción_2 to Promoción_1, with its unit price.
   */
  | 'deal_to_p1'
  /** The same deal typed again, behind another product deal: it stays in Promoción_2, its price or the unit discount may move. */
  | 'deal_retyped'
  /** A struck price with no product deal: Promoción_1 gets "Rebaja directa" at the selling price (F5.6). */
  | 'direct_markdown'
  /** A promotion priced at or above the regular leaves its slot: not an offer (F5.8). */
  | 'offer_not_below_regular'
  /** A card in Promoción_1, no product deal: Promoción_1 empties, the card goes to Promoción_2. */
  | 'card_p1_to_p2'
  /** A loyalty deal ("Mi Crf") leaves Promoción_1 and its price, and goes to Promoción_2. */
  | 'loyalty_to_p2'
  /** A loyalty deal leaves Promoción_1 and both columns: a card the site listed first takes Promoción_2. */
  | 'loyalty_dropped'
  /** A loyalty deal already in Promoción_2, or out of the slots, loses its price or unit discount (the 15/12 rule). */
  | 'loyalty_unpriced'
  /** Same texts, the card, loyalty or installments deal in Promoción_2 gets its price (each slot priced from its own promotion). */
  | 'secondary_priced'
  /** Installments with interest leave Promoción_2: they are not a benefit. */
  | 'installments_dropped'
  /** Two product deals: the second takes Promoción_2 from the card or loyalty deal. */
  | 'secondary_dropped'
  /** Any other change of slot text (rows stored before the earlier ordering fix). */
  | 'promo_order'
  /** Same texts, a computed offer above the stored one: the double discount under a struck price. */
  | 'struck_double_discount'
  /** Same texts, a multi-unit deal that had no price. */
  | 'bundle_unit_price'
  /** Same texts, any other price or unit discount change. */
  | 'offer_recomputed';

type SlotKind = 'card' | 'loyalty' | 'primary';

const near = (a: number | null, b: number | null): boolean =>
  a === null || b === null ? a === b : Math.abs(a - b) < 0.005;

export interface PromoChangeContext {
  /** Stored promotions whose type was read again (retypeCencosudPromotions); `promotions` are the retyped ones. */
  retyped?: boolean;
  /** The regular the client sees (struck price or price); null or absent when unknown. */
  regular?: number | null;
}

export function classifyPromoChange(
  before: PromoCols,
  after: PromoCols,
  promotions: readonly Promotion[],
  ctx: PromoChangeContext = {},
): PromoChangeKind {
  if (ctx.retyped) {
    return before.promotion_2 !== null && after.promotion_1 === before.promotion_2 ? 'deal_to_p1' : 'deal_retyped';
  }
  if (after.promotion_1 === DIRECT_MARKDOWN_TEXT && before.promotion_1 !== DIRECT_MARKDOWN_TEXT) return 'direct_markdown';
  if (ctx.regular != null && ctx.regular > 0) {
    const notBelow = (offer: number | null): boolean => offer !== null && offer >= (ctx.regular as number) - 0.005;
    const installments2 = before.promotion_2 !== null && isInstallmentsPromo({ description: before.promotion_2 });
    const left1 = notBelow(before.offer_price_1) && after.promotion_1 !== before.promotion_1;
    const left2 = !installments2 && notBelow(before.offer_price_2) && after.promotion_2 !== before.promotion_2;
    if (left1 || left2) return 'offer_not_below_regular';
  }
  const byText = new Map(promotions.map((p) => [p.description, p]));
  const kindOf = (text: string | null): SlotKind | null => {
    if (text === null) return null;
    const promo = byText.get(text) ?? { type: 'unknown' as const, description: text };
    if (isPaymentPromo(promo)) return 'card';
    if (isLoyaltyPromo(promo)) return 'loyalty';
    return 'primary';
  };
  const b1 = kindOf(before.promotion_1);
  const b2 = kindOf(before.promotion_2);
  const a2 = kindOf(after.promotion_2);

  if (b1 === 'card' && after.promotion_1 === null) return 'card_p1_to_p2';
  if (b1 === 'loyalty') return after.promotion_2 === before.promotion_1 ? 'loyalty_to_p2' : 'loyalty_dropped';
  if ((b2 === 'card' || b2 === 'loyalty') && a2 === 'primary') return 'secondary_dropped';
  if (
    before.promotion_2 !== null &&
    isInstallmentsPromo({ description: before.promotion_2 }) &&
    after.promotion_2 !== before.promotion_2
  ) {
    return 'installments_dropped';
  }
  if (
    (b2 === 'card' || b2 === 'loyalty') &&
    before.promotion_1 === after.promotion_1 &&
    before.promotion_2 === after.promotion_2 &&
    before.offer_price_2 === null &&
    after.offer_price_2 !== null
  ) {
    return 'secondary_priced';
  }
  const pricesMoved = !near(before.offer_price_2, after.offer_price_2) || !near(before.unit_discount, after.unit_discount);
  if (b2 === 'loyalty' || (pricesMoved && promotions.some(isLoyaltyPromo))) return 'loyalty_unpriced';

  if (before.promotion_1 !== after.promotion_1 || before.promotion_2 !== after.promotion_2) return 'promo_order';
  if (before.offer_price_1 !== null && after.offer_price_1 !== null && after.offer_price_1 > before.offer_price_1) {
    return 'struck_double_discount';
  }
  if (before.offer_price_1 === null && after.offer_price_1 !== null) return 'bundle_unit_price';
  return 'offer_recomputed';
}
