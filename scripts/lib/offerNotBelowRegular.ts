/**
 * An offer that is not below the regular is not an offer (F5.8 of the
 * December 2026 client report). Pure: which stored flyer, in-store or manual
 * row shows the client an offer equal to or above its regular, and what its
 * own writer would write today.
 *
 * Prices are compared as client_base shows them (migration 052): the regular
 * is the struck price or the price, empty when raw_data.regular_missing; with
 * a struck price (or an empty regular) Precio_c_Oferta_1 is the lower of the
 * price and the offer. Interest-free installments in Promoción_2 cost the
 * selling price on purpose and are left alone, as the monitoring does.
 *
 * Web rows are not handled here: backfill-promo-columns.ts recomputes them
 * with flattenPromotions, which drops such a promotion.
 */
import { isInstallmentsPromo } from '../../src/adapters/promoOrder.js';
import type { Promotion } from '../../src/adapters/types.js';
import { isWebSource } from '../../src/shared/regularPolicy.js';
import { flattenPromotions } from '../../src/worker/promotions.js';

const EPS = 0.005;

export interface StoredOfferRow {
  source: string | null;
  price: number | null;
  list_price: number | null;
  offer_price_1: number | null;
  offer_price_2: number | null;
  promotion_1: string | null;
  promotion_2: string | null;
  promotions: unknown;
  regular_missing: boolean;
}

export type OfferFixKind =
  /** A store visit's wholesale price above the regular: most likely a typing error. */
  | 'instore_wholesale_above'
  /** A store visit's wholesale price equal to the regular: no discount. */
  | 'instore_wholesale_equal'
  /** A flyer promo price with no regular above it: the price itself. */
  | 'flyer_offer_not_below'
  /** A price typed by hand whose promotion is not below the regular. */
  | 'manual_offer_not_below';

export interface OfferFix {
  kind: OfferFixKind;
  /** The client column that showed it. */
  column: 'Precio_c_Oferta_1' | 'Precio_c_Oferta_2';
  /** The offer the client saw, and the regular it was not below. */
  offer: number;
  regular: number;
  /** The columns to write. */
  next: Record<string, unknown>;
  /** Keys to add to raw_data, if any. */
  rawMarks: Record<string, unknown>;
}

const IN_STORE = new Set(['instore', 'instore-carry-forward']);
const FLYER = new Set(['revista', 'revista-carry-forward']);

/** Precio_Regular and Precio_c_Oferta_1/2 as client_base shows the row. */
export function clientOfferColumns(row: StoredOfferRow): {
  regular: number | null;
  offer1: number | null;
  offer2: number | null;
} {
  const price = row.price;
  if (price === null) return { regular: null, offer1: null, offer2: row.offer_price_2 };
  const struck = row.list_price !== null && row.list_price > price;
  return {
    regular: row.regular_missing ? null : (row.list_price ?? price),
    offer1: row.regular_missing || struck ? Math.min(price, row.offer_price_1 ?? price) : row.offer_price_1,
    offer2: row.offer_price_2,
  };
}

/** The fix a stored non-web row needs, or null when its offers are below the regular. */
export function offerNotBelowRegularFix(row: StoredOfferRow): OfferFix | null {
  if (isWebSource(row.source)) return null;
  const { regular, offer1, offer2 } = clientOfferColumns(row);
  if (regular === null || !(regular > 0)) return null;
  const hit1 = offer1 !== null && offer1 >= regular - EPS;
  const installments2 = !!row.promotion_2 && isInstallmentsPromo({ description: row.promotion_2 });
  const hit2 = offer2 !== null && offer2 >= regular - EPS && !installments2;
  if (!hit1 && !hit2) return null;
  const column = hit1 ? 'Precio_c_Oferta_1' : 'Precio_c_Oferta_2';
  const offer = (hit1 ? offer1 : offer2) as number;
  const source = row.source ?? '';

  if (IN_STORE.has(source) && hit1) {
    const above = offer > regular + EPS;
    return {
      kind: above ? 'instore_wholesale_above' : 'instore_wholesale_equal',
      column,
      offer,
      regular,
      next: { offer_price_1: null, promotion_1: null, promotions: [] },
      rawMarks: above ? { wholesale_not_below_regular: offer } : {},
    };
  }
  if (FLYER.has(source) && hit1) {
    return { kind: 'flyer_offer_not_below', column, offer, regular, next: { offer_price_1: null }, rawMarks: {} };
  }
  if (source === 'manual' && row.price !== null) {
    const promotions = Array.isArray(row.promotions) ? (row.promotions as Promotion[]) : [];
    const flat = flattenPromotions(promotions, row.price, row.list_price, { regularMissing: row.regular_missing });
    return { kind: 'manual_offer_not_below', column, offer, regular, next: { ...flat }, rawMarks: {} };
  }
  return null;
}
