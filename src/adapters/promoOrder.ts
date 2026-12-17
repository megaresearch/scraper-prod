/**
 * Which promotions fill the client's two promotion slots.
 *
 * The export has two text slots, Promoción_1 and Promoción_2, each with its
 * price (Precio_c/Oferta_1 and _2). Promotions come in two kinds:
 *
 * - PRIMARY: about the product by itself. A shelf markdown, "3x2",
 *   "2do al 70%", a wholesale price by quantity.
 * - SECONDARY: conditional on how the shopper pays or who they are. A card,
 *   account or payment method ("Tarjeta Carrefour", "Cuenta Digital",
 *   "3 cuotas"), or a loyalty program ("2do al 50% Mi Crf", "Más Club").
 *
 * Slot rule (see {@link clientPromoSlots}): primaries first, a secondary only
 * in Promoción_2 and only when there is room. A secondary never goes in
 * Promoción_1. Each slot gets the price of its own promotion, whatever its
 * kind (src/worker/promotions.ts).
 */
import type { Promotion } from './types.js';

/** Names that mean "only if you pay with this card / account", not a shelf price. */
export const PAYMENT_PROMO_RE =
  /tarjeta|cuenta\s+digital|cred[ií]to|d[eé]bito|prepaga|naranja|cabal|amex|visa|master|santander|galicia|bna|bsf|cencosud|\bcuotas\b/i;

/**
 * Loyalty programs: the deal needs a membership, not just the product.
 *
 * Matched by program name only. A bare "club" or "prime" is not enough: VTEX
 * teasers carry the brand ("Combinable CLUB SOCIAL-Reg-2-50"), and a brand
 * must not move a product deal out of Promoción_1. "Exclusivo online" is a
 * sales channel, not a membership: it stays primary.
 */
export const LOYALTY_PROMO_RE = new RegExp(
  [
    // Carrefour: "PROMO-2do al 50% Mi Crf Max 8 unidades ...", "Mi Carrefour".
    String.raw`\bmi\s*crf\b`,
    String.raw`\bmi\s+carrefour\b`,
    // Changomás.
    String.raw`\bm[aá]s\s+club\b`,
    // Día, La Anónima.
    String.raw`\bclub\s+(?:d[ií]a|la\s+an[oó]nima)\b`,
    // Coto ("Tarjeta Comunidad Coto" is a card, and a secondary too).
    String.raw`\bcomunidad\s+coto\b`,
    // Cencosud's paid membership.
    String.raw`\b(?:jumbo|disco|vea)\s+prime\b`,
    // Members-only prices: "precio socios", La Coope's "asociados".
    String.raw`\bsocios?\b`,
    String.raw`\basociad[oa]s?\b`,
  ].join('|'),
  'i',
);

/** Installments ("3 cuotas de $1476.33"): a way to pay, not a lower price. */
export const INSTALLMENTS_RE = /\bcuotas?\b/i;

/** True for an installments deal, read from its text. */
export function isInstallmentsPromo(promo: Pick<Promotion, 'description'>): boolean {
  return INSTALLMENTS_RE.test(promo.description);
}

/** True for a card, account or payment-method deal. Also matches the name when the type was stored as a generic discount. */
export function isPaymentPromo(promo: Pick<Promotion, 'type' | 'description'>): boolean {
  if (promo.type === 'payment_method') return true;
  return PAYMENT_PROMO_RE.test(promo.description);
}

/** True for a loyalty-program deal ("Mi Crf"), by type or by name. */
export function isLoyaltyPromo(promo: Pick<Promotion, 'type' | 'description'>): boolean {
  if (promo.type === 'loyalty') return true;
  return LOYALTY_PROMO_RE.test(promo.description);
}

/** A secondary promotion: card, account, payment method or loyalty program. */
export function isSecondaryPromo(promo: Pick<Promotion, 'type' | 'description'>): boolean {
  return isPaymentPromo(promo) || isLoyaltyPromo(promo);
}

/** The promotions that fill Promoción_1 and Promoción_2. */
export interface ClientPromoSlots {
  promo1: Promotion | null;
  promo2: Promotion | null;
}

/**
 * Fill the two client slots, in the order the site listed the promotions:
 *
 * - two or more primaries: the first two, one per slot; no secondary;
 * - one primary: it in slot 1, and the first secondary (if any) in slot 2;
 * - only secondaries: slot 1 stays EMPTY, the first secondary in slot 2.
 *
 * A promotion repeated with the same text counts once.
 */
export function clientPromoSlots(promotions: readonly Promotion[]): ClientPromoSlots {
  const primary: Promotion[] = [];
  const secondary: Promotion[] = [];
  const seen = new Set<string>();
  for (const promo of promotions) {
    if (seen.has(promo.description)) continue;
    seen.add(promo.description);
    if (isSecondaryPromo(promo)) secondary.push(promo);
    else primary.push(promo);
  }
  if (primary.length >= 2) return { promo1: primary[0]!, promo2: primary[1]! };
  return { promo1: primary[0] ?? null, promo2: secondary[0] ?? null };
}

/** One VTEX PromotionTeaser name, without a price. The teaser is text only. */
export function vtexTeaserPromotion(name: string, minimumQuantity?: number): Promotion {
  const multi =
    (minimumQuantity ?? 0) > 1 ||
    /\b\d+\s*(?:do|da|er|ra)\b/i.test(name) ||
    /\d\s*x\s*\d/i.test(name);
  return {
    type: PAYMENT_PROMO_RE.test(name)
      ? 'payment_method'
      : LOYALTY_PROMO_RE.test(name)
        ? 'loyalty'
        : multi
          ? 'bundle'
          : 'discount',
    description: name,
  };
}
