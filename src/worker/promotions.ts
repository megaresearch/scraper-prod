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

import { clientPromoSlots, isInstallmentsPromo, isSecondaryPromo } from '../adapters/promoOrder.js';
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

/** "3 cuotas de $1476.33", "6 cuotas fijas de $ 1.234,56". */
const INSTALLMENTS_AMOUNT_RE = /(\d{1,2})\s*cuotas?\s*(?:fijas\s*)?de\s*\$\s*(\d[\d.,]*)/i;
const INTEREST_FREE_RE = /sin\s+inter[eé]s/i;

/** A money amount as the sites write it: "1476.33", "1.476,33", "1.476", "1476,33". */
function parseMoney(raw: string): number | null {
  let t = raw.replace(/[.,]$/, '');
  if (t.includes('.') && t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
  else if (t.includes(',')) t = t.replace(',', '.');
  else if (/^\d{1,3}(?:\.\d{3})+$/.test(t)) t = t.replace(/\./g, '');
  const v = Number(t);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * Whether an installments deal costs no more than the selling price: "sin
 * interés" in the text, or the number of installments times their amount not
 * above the price (a cent per installment of rounding). Coto prices its
 * installments on the price after its own discount, so a total below the
 * selling price is interest-free too. Null when the text does not say.
 */
export function installmentsInterestFree(
  description: string | null | undefined,
  sellingPrice: number,
): boolean | null {
  if (!description) return null;
  if (INTEREST_FREE_RE.test(description)) return true;
  const m = INSTALLMENTS_AMOUNT_RE.exec(description);
  if (!m || !Number.isFinite(sellingPrice) || sellingPrice <= 0) return null;
  const count = Number(m[1]);
  const amount = parseMoney(m[2]!);
  if (!Number.isInteger(count) || count < 1 || amount === null) return null;
  return count * amount <= sellingPrice + 0.01 * count + 0.005;
}

/** "Tarjeta Carrefour 15%", "35% Off Tarjeta Carrefour o Cuenta digital". Not "Hasta 40%". */
const TEXT_PCT_RE = /(?<!hasta\s{0,3})(?:^|[^\d.,])(\d{1,2}(?:[.,]\d+)?)\s*%/i;

/**
 * The discount of a card, account or loyalty deal that only states it in its
 * text, as a percentage (0-100). Null when there is none. Not used for product
 * deals: a product text with a percentage can be "25% más gratis".
 */
export function textDiscountPct(description: string | null | undefined): number | null {
  if (!description) return null;
  const m = TEXT_PCT_RE.exec(description);
  if (!m) return null;
  const pct = num(m[1]!);
  return Number.isFinite(pct) && pct > 0 && pct < 100 ? pct : null;
}

/** Installments and nothing else: no discount of their own ("20% y 6 cuotas sin interés" has one). */
function onlyInstallments(promo: Promotion): boolean {
  return (
    isInstallmentsPromo(promo) &&
    !(promo.discountPct != null && promo.discountPct > 0) &&
    textDiscountPct(promo.description) === null
  );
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
 * Promoción_1's text for a struck web price with no product deal of its own
 * (F5.6 of the December 2026 report): the site lowered the price without a
 * named promotion, and the client got an offer price with an empty text.
 */
export const DIRECT_MARKDOWN_TEXT = 'Rebaja directa';

/**
 * Name a bare markdown: with a struck price above the selling price and
 * Promoción_1 empty, Promoción_1 gets {@link DIRECT_MARKDOWN_TEXT} and
 * Precio_c_Oferta_1 the selling price (what client_base already showed). A
 * card or loyalty deal in Promoción_2 stays there. Without a struck price
 * nothing changes: no text is invented. Only for rows read off a chain's site;
 * flyers, store visits and prices typed by hand have their own writers.
 */
export function withDirectMarkdown(
  flat: FlatPromotions,
  sellingPrice: number,
  listPrice: number | null | undefined,
): FlatPromotions {
  if (flat.promotion_1 !== null) return flat;
  if (!Number.isFinite(sellingPrice) || sellingPrice <= 0) return flat;
  if (listPrice == null || !Number.isFinite(listPrice) || listPrice <= sellingPrice + 0.005) return flat;
  return { ...flat, promotion_1: DIRECT_MARKDOWN_TEXT, offer_price_1: round2(sellingPrice) };
}

/** What the row knows about its regular besides the struck price. */
export interface FlattenOptions {
  /**
   * The row goes out with an empty regular (raw_data.regular_missing, decision
   * 3): the price is the offer and there is no regular to compare it with, so
   * an offer at the selling price stays.
   */
  regularMissing?: boolean;
}

/**
 * Flatten the promotions array into the discrete columns the client expects.
 * Each slot gets the price of its own promotion, whatever its kind: a promotion
 * in Promoción_1 or Promoción_2 comes with its Precio_c_Oferta. All outputs are
 * bounded so they always fit their DB columns.
 */
export function flattenPromotions(
  promotions: readonly Promotion[] | undefined,
  regularPrice: number,
  listPrice?: number | null,
  options: FlattenOptions = {},
): FlatPromotions {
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

  // The same math for any promotion in either slot. Two differences for a
  // card, account or loyalty deal: its percentage comes off the selling price
  // even under a struck price (the card discount is taken off what the shopper
  // pays: Carrefour's cart, 17/12/2026), and it may state the percentage only
  // in its text ("Tarjeta Carrefour 15%").
  const computeOfferPrice = (promo: Promotion | null): number | null => {
    if (!promo) return null;
    const secondary = isSecondaryPromo(promo);
    const floor = (offer: number): number => (secondary ? offer : notBelowSelling(offer));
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
      return floor(Math.max(0, round2(regularPrice * (1 - frac))));
    }
    if (promo.discountAmount != null && promo.discountAmount > 0) {
      return floor(Math.max(0, round2(regularPrice - promo.discountAmount)));
    }
    // A multi-unit deal without a price: the unit price buying the deal's
    // quantity, on the regular price. With a struck price too, the lower of
    // the two (decision 1).
    const factor = bundleUnitFactor(promo.description);
    if (factor !== null && regularPrice > 0) {
      const unit = round2((struck ?? regularPrice) * factor);
      return struck !== null ? Math.min(unit, round2(regularPrice)) : unit;
    }
    if (secondary) {
      const pct = textDiscountPct(promo.description);
      if (pct !== null) return Math.max(0, round2(regularPrice * (1 - pct / 100)));
    }
    // Installments do not lower the price: interest-free ones (the only ones
    // left in the slots) cost the selling price.
    if (onlyInstallments(promo)) {
      return installmentsInterestFree(promo.description, regularPrice) && regularPrice > 0
        ? round2(regularPrice)
        : null;
    }
    return null;
  };

  // Primaries (product deals) first; a card or loyalty deal only in slot 2,
  // and only when there is no second primary. With only secondaries, slot 1
  // stays empty (see clientPromoSlots).
  // Installments with interest are not a benefit: they go in no slot. Nor
  // does a promotion whose price is not below the regular (the struck price,
  // or the selling price without one): an offer that is not below the
  // regular is not an offer (F5.8). Interest-free installments are the one
  // exception, priced at the selling price on purpose.
  const regular = struck ?? regularPrice;
  const belowRegular = (promo: Promotion): boolean => {
    if (options.regularMissing || onlyInstallments(promo) || !(regular > 0)) return true;
    const offer = computeOfferPrice(promo);
    return offer === null || offer < regular - 0.005;
  };
  const promos = (promotions ?? []).filter(
    (p) => !(onlyInstallments(p) && installmentsInterestFree(p.description, regularPrice) === false) && belowRegular(p),
  );
  const { promo1: p1, promo2: p2 } = clientPromoSlots(promos);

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
