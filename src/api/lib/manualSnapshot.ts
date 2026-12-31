/**
 * The prices of a row POST /v1/snapshots/manual inserts. Pure: the route
 * reads the run, the mapping and the last known regular, and inserts.
 *
 * Two ways in:
 *
 * - Regular, and the discount if there is one (`price` is what the shopper
 *   pays, `list_price` the struck regular): stored as typed.
 * - Only the offer (`offer_only`), when the page showed no regular. The
 *   regular is decision 3's, as for a flyer's single price
 *   (decideManualRegular): the last one known for the product in the chain,
 *   up to 30 days before the row's day, when it is higher than the offer;
 *   empty when there is none; and when the last one is not higher, the typed
 *   price is the regular itself and goes without the discount.
 *
 * Either way the client columns (Promoción_1/2, Precio_c_Oferta_1/2, the unit
 * discount) are computed from the promotions as the worker computes them
 * (flattenPromotions): a manual row used to keep its promotion only in the
 * `promotions` array, so the client got the offer price with an empty
 * Promoción_1.
 */

import type { Promotion } from '../../adapters/types.js';
import {
  decideManualRegular,
  type KnownRegular,
} from '../../shared/regularPolicy.js';
import { flattenPromotions, type FlatPromotions } from '../../worker/promotions.js';

/** What the regular of a manual row is, for the operator's confirmation. */
export type ManualRegular =
  /** Typed by the operator (with or without a discount). */
  | { source: 'typed' }
  /** Only the offer was typed: the regular is the last known one. */
  | { source: 'history'; regular: number; scraped_at: string }
  /** Only the offer was typed and there is no regular in the window: it goes empty. */
  | { source: 'missing' }
  /** Only the offer was typed, but the last regular is not higher: the typed price is the regular. */
  | { source: 'offer_is_regular'; last_regular: number; scraped_at: string };

export interface ManualPricing {
  price: number;
  listPrice: number | null;
  /** As stored in `price_snapshots.promotions`. */
  promotions: Record<string, unknown>[];
  /** Merged into raw_data. */
  marks: Record<string, unknown>;
  flat: FlatPromotions;
  regular: ManualRegular;
}

const PROMOTION_TYPES: ReadonlySet<string> = new Set(['discount', 'payment_method', 'bundle', 'loyalty', 'unknown']);

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** A promotion of the request body, as the promotion math reads it. */
export function toPromotion(raw: Record<string, unknown>): Promotion {
  const promo: Promotion = {
    type: typeof raw.type === 'string' && PROMOTION_TYPES.has(raw.type) ? (raw.type as Promotion['type']) : 'unknown',
    description: typeof raw.description === 'string' ? raw.description : '',
  };
  if (positive(raw.discountPct)) promo.discountPct = raw.discountPct;
  if (positive(raw.discountAmount)) promo.discountAmount = raw.discountAmount;
  if (positive(raw.offerPrice)) promo.offerPrice = raw.offerPrice;
  if (Array.isArray(raw.validPaymentMethods) && raw.validPaymentMethods.every((m) => typeof m === 'string')) {
    promo.validPaymentMethods = raw.validPaymentMethods as string[];
  }
  return promo;
}

/**
 * An offer typed alone prices its promotion: the promotion carries the typed
 * price (and the percentage, once the regular is known), unless the operator
 * gave it its own price, percentage or amount.
 */
function pricedBy(promo: Record<string, unknown>, offer: number, pct: number | null): Record<string, unknown> {
  if (positive(promo.offerPrice) || positive(promo.discountPct) || positive(promo.discountAmount)) return promo;
  return { ...promo, offerPrice: offer, ...(pct !== null && pct > 0 ? { discountPct: pct } : {}) };
}

export function manualPricing(args: {
  price: number;
  listPrice: number | null;
  promotions: Record<string, unknown>[];
  offerOnly: boolean;
  /** The last known regular before the row's day; read only for `offerOnly`. */
  history: KnownRegular | null;
}): ManualPricing {
  const { price } = args;
  let listPrice = args.listPrice;
  let promotions = args.promotions;
  const marks: Record<string, unknown> = {};
  let regular: ManualRegular = { source: 'typed' };

  if (args.offerOnly) {
    marks.offer_only = true;
    const decision = decideManualRegular({ offer: price, history: args.history });
    if (decision.kind === 'from_history') {
      listPrice = decision.listPrice;
      const pct = Math.round((1 - price / decision.listPrice) * 1000) / 10;
      promotions = promotions.map((p) => pricedBy(p, price, pct));
      marks.regular_from_history = decision.mark;
      regular = { source: 'history', regular: decision.mark.regular, scraped_at: decision.mark.scraped_at };
    } else if (decision.kind === 'missing') {
      listPrice = null;
      promotions = promotions.map((p) => pricedBy(p, price, null));
      marks.regular_missing = true;
      regular = { source: 'missing' };
    } else {
      // The last regular is not above the typed price: no offer to show.
      const last = args.history!;
      listPrice = null;
      promotions = [];
      marks.offer_not_below_regular = { regular: last.regular, snapshot_id: last.snapshotId, scraped_at: last.scrapedAt };
      regular = { source: 'offer_is_regular', last_regular: last.regular, scraped_at: last.scrapedAt };
    }
  }

  return {
    price,
    listPrice,
    promotions,
    marks,
    flat: flattenPromotions(promotions.map(toPromotion), price, listPrice, { regularMissing: marks.regular_missing === true }),
    regular,
  };
}
