/**
 * Promotion flattening — turn the adapter `Promotion[]` into the discrete,
 * client-facing columns persisted on `price_snapshots`.
 *
 * Kept as a PURE module (no DB / env imports) so it can be unit-tested in
 * isolation and reused by validation tooling.
 *
 * IMPORTANT unit convention: `Promotion.discountPct` is a PERCENTAGE in the
 * range 0-100 (e.g. 15 means "15% off"), as emitted by every adapter
 * (Carrefour PercentualDiscount, Coto porcentaje, LCEC descuento_porcentaje).
 * The DB column `price_snapshots.unit_discount` is `numeric(5,4)` — i.e. a
 * FRACTION (max 9.9999). So we divide by 100 before storing, and clamp to the
 * column's range so a malformed teaser (e.g. "150%") can never overflow and
 * crash the whole snapshot insert.
 */

import { clientPromoSlots, isSecondaryPromo } from '../adapters/promoOrder.js';
import type { Promotion } from '../adapters/types.js';

export interface FlatPromotions {
  promotion_1: string | null;
  promotion_2: string | null;
  offer_price_1: number | null;
  offer_price_2: number | null;
  /** Largest discount as a FRACTION (0-1), clamped to numeric(5,4) range. */
  unit_discount: number | null;
}

/**
 * Upper bound for `unit_discount`. Semantically a discount can't exceed 100%
 * (fraction 1.0), and 1.0000 fits numeric(5,4), so we clamp there. This is the
 * safety net that prevents the "numeric field overflow" (Postgres 22003) we hit
 * when a 15% teaser was stored as the literal 15.
 */
const MAX_UNIT_DISCOUNT_FRACTION = 1;

/** "2do al 70%", "2da Unidad al 50%", "(2al80descuento)". */
const NTH_AT_PCT_RE =
  /(?:^|[^\d])(\d{1,2})\s*(?:do|da|er|ra|to|ta|°|º)?\s*(?:unidad(?:es)?\s*)?al\s*(\d{1,3}(?:[.,]\d+)?)\s*(?:%|porc|desc|dto)/i;
/** Comodín's "Promo 2do80 Porc". */
const NTH_COMPACT_RE = /(?:^|[^\d])(\d{1,2})\s*(?:do|da)\s*(\d{2,3})\s*porc/i;
/** "50% Dto en la 2da Unidad". */
const PCT_ON_NTH_RE =
  /(\d{1,3}(?:[.,]\d+)?)\s*%\s*(?:de\s+)?(?:dto\.?|descuento|off)?\s*(?:en|sobre)\s+(?:la\s+|el\s+)?(\d{1,2})\s*(?:do|da|er|ra|°|º)/i;
/** "3x2", "2X1". Not "6x1L" or "12x900ml" (a pack size). */
const TAKE_PAY_RE = /(?:^|[^\d])(\d{1,2})\s*x\s*(\d{1,2})(?![\d.,]|\s*(?:l|lt|lts|ml|cc|g|gr|kg|u|un)\b|[a-z])/i;
/** "Lleva 3 Pagá 2". */
const LLEVA_PAGA_RE = /llev[aá]s?\s*(\d{1,2})\s*(?:y\s*)?pag[aá]s?\s*(\d{1,2})/i;

function nthAtPct(n: number, pct: number): number | null {
  if (!Number.isInteger(n) || n < 2 || n > 10) return null;
  if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return null;
  return (n - pct / 100) / n;
}

function takePay(take: number, pay: number): number | null {
  if (!Number.isInteger(take) || !Number.isInteger(pay)) return null;
  if (take < 2 || take > 12 || pay < 1 || pay >= take) return null;
  return pay / take;
}

const num = (raw: string): number => Number(raw.replace(',', '.'));

/**
 * Per-unit price factor of a multi-unit deal, read from its text.
 *
 * Buying the deal's quantity, each unit costs regular x factor:
 * "2do al 70%" is (2 - 0.70) / 2 = 0.65, "3x2" and "Lleva 3 Pagá 2" are 2/3.
 * Returns null when the text is not a deal this can price (decision 1 of
 * the December 2026 client report: the deal goes out with its unit price).
 */
export function bundleUnitFactor(description: string | null | undefined): number | null {
  if (!description) return null;
  let m = NTH_AT_PCT_RE.exec(description) ?? NTH_COMPACT_RE.exec(description);
  if (m) return nthAtPct(Number(m[1]), num(m[2]!));
  m = PCT_ON_NTH_RE.exec(description);
  if (m) return nthAtPct(Number(m[2]), num(m[1]!));
  m = LLEVA_PAGA_RE.exec(description) ?? TAKE_PAY_RE.exec(description);
  if (m) return takePay(Number(m[1]), Number(m[2]));
  return null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Convert an adapter discount percentage (0-100) into a fraction (0-1), clamped
 * to a sane range. Returns null for missing/zero/negative/NaN input.
 */
export function discountPctToFraction(
  pct: number | null | undefined,
): number | null {
  if (pct == null || !Number.isFinite(pct) || pct <= 0) return null;
  return Math.min(pct / 100, MAX_UNIT_DISCOUNT_FRACTION);
}

/**
 * Flatten the promotions array into the discrete columns the client expects.
 * Computes offer prices from discount percentages (or absolute amounts) when
 * available. All outputs are bounded so they always fit their DB columns.
 */
export function flattenPromotions(
  promotions: Promotion[] | undefined,
  regularPrice: number,
  listPrice?: number | null,
): FlatPromotions {
  // Primaries (product deals) first; a card or loyalty deal only in slot 2,
  // and only when there is no second primary. With only secondaries, slot 1
  // stays empty (see clientPromoSlots).
  const promos = promotions ?? [];
  const { promo1: p1, promo2: p2 } = clientPromoSlots(promos);

  // `regularPrice` is the selling price. With a struck price above it, the
  // site's own badge ("- 35%") usually describes that markdown, so a computed
  // offer never goes below the selling price: applying the % again to the
  // already reduced price was storing a double discount (La Coope, California).
  const struck =
    listPrice != null && Number.isFinite(listPrice) && listPrice > regularPrice + 0.005
      ? listPrice
      : null;
  const notBelowSelling = (offer: number): number =>
    struck !== null ? Math.max(offer, round2(regularPrice)) : offer;

  // The same math for a primary in either slot. A secondary never gets a price.
  const computeOfferPrice = (promo: Promotion | null): number | null => {
    if (!promo || isSecondaryPromo(promo)) return null;
    // Prefer the exact discounted price when the site published it directly
    // (e.g. Coto's `precioDescuento`) — no rounding from a percentage.
    if (
      promo.offerPrice != null &&
      Number.isFinite(promo.offerPrice) &&
      promo.offerPrice > 0
    ) {
      return round2(promo.offerPrice);
    }
    // discountPct is a percentage (0-100) -> convert to a fraction for math.
    if (promo.discountPct != null && promo.discountPct > 0) {
      const frac = Math.min(promo.discountPct / 100, 1);
      return notBelowSelling(Math.max(0, round2(regularPrice * (1 - frac))));
    }
    if (promo.discountAmount != null && promo.discountAmount > 0) {
      return notBelowSelling(Math.max(0, round2(regularPrice - promo.discountAmount)));
    }
    // A multi-unit deal without a price: the unit price buying the deal's
    // quantity, on the regular price. With a struck price too, the lower of
    // the two (decision 1).
    const factor = bundleUnitFactor(promo.description);
    if (factor !== null && regularPrice > 0) {
      const unit = round2((struck ?? regularPrice) * factor);
      return struck !== null ? Math.min(unit, round2(regularPrice)) : unit;
    }
    return null;
  };

  // Unit discount = largest shelf discount. Card, account and loyalty deals are excluded.
  let maxDiscountPct: number | null = null;
  for (const promo of promos) {
    if (isSecondaryPromo(promo)) continue;
    let pct: number | null = null;
    if (promo.discountPct != null && promo.discountPct > 0) {
      pct = promo.discountPct;
    } else if (promo.offerPrice == null && promo.discountAmount == null) {
      // A multi-unit deal: its unit discount, e.g. 35 for "2do al 70%".
      const factor = bundleUnitFactor(promo.description);
      if (factor !== null) pct = Math.round((1 - factor) * 10000) / 100;
    }
    if (pct !== null && (maxDiscountPct === null || pct > maxDiscountPct)) {
      maxDiscountPct = pct;
    }
  }

  return {
    promotion_1: p1?.description ?? null,
    promotion_2: p2?.description ?? null,
    offer_price_1: computeOfferPrice(p1),
    offer_price_2: computeOfferPrice(p2),
    unit_discount: discountPctToFraction(maxDiscountPct),
  };
}
