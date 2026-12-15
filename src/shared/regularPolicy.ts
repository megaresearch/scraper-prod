/**
 * Which regular price a row carries when the source shows only the offer.
 *
 * Decision 3 of the December 2026 client report: Precio_Regular is always
 * the habitual price. When the source shows only the offer (a flyer, or Maxi
 * Carrefour without the struck price), the regular is the last one known for
 * that product in that chain, up to 30 days back, and the row is flagged for
 * review. With none in that window the regular stays empty and the price goes
 * out as the offer.
 *
 * PURE module (no DB imports): the loader lives in regularHistory.ts.
 */

import type { Promotion } from '../adapters/types.js';
import { isSecondaryPromo } from '../adapters/promoOrder.js';

/** How far back a regular still counts. */
export const REGULAR_LOOKBACK_DAYS = 30;

/** Sources whose single price is an offer, not a regular. */
const FLYER_SOURCES = new Set(['revista', 'revista-carry-forward']);

/** Promo texts that mark the selling price itself as an offer ("Folleto Maxi"). */
export const OFFER_BADGE_RE = /folleto/i;

/** What a row carries in raw_data when its regular was not read off the source. */
export interface RegularFromHistoryMark {
  regular: number;
  snapshot_id: number;
  scraped_at: string;
  /**
   * Why the price was taken as an offer. `page_unread`: the page with the
   * struck price could not be read (Super Mami), and the price that came
   * without it was below the last regular.
   */
  reason: 'flyer_single_price' | 'offer_badge' | 'drop_without_struck' | 'page_unread';
}

export interface RegularCandidate {
  id: number;
  scraped_at: string;
  status: string | null;
  price: number | string | null;
  list_price: number | string | null;
  promotion_1: string | null;
  raw_data: Record<string, unknown> | null;
}

export interface KnownRegular {
  regular: number;
  snapshotId: number;
  scrapedAt: string;
}

function toNum(value: number | string | null | undefined): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * The regular a stored row proves, or null when it proves none:
 * - a struck price above the selling price proves the struck one;
 * - a plain price proves itself, except a flyer's single price, a price under
 *   an offer badge, and a row whose regular was itself inferred.
 *
 * A flyer's single price the operator confirmed as the regular in the review
 * (raw_data.regular_from_review, see src/revistas/pricing.ts) proves itself.
 */
export function provenRegular(row: RegularCandidate): number | null {
  if (row.status !== 'ok') return null;
  const raw = row.raw_data ?? {};
  if (raw.regular_from_history != null || raw.regular_missing === true) return null;
  const price = toNum(row.price);
  const list = toNum(row.list_price);
  if (list !== null && price !== null && list > price + 0.005) return list;
  if (price === null) return null;
  const source = typeof raw.source === 'string' ? raw.source : '';
  if (FLYER_SOURCES.has(source) && raw.regular_from_review == null) return null;
  if (OFFER_BADGE_RE.test(row.promotion_1 ?? '')) return null;
  return price;
}

/** Latest proven regular within the window, from rows of any order. */
export function pickLastRegular(
  rows: RegularCandidate[],
  before: Date,
  days: number = REGULAR_LOOKBACK_DAYS,
): KnownRegular | null {
  const until = before.getTime();
  const since = until - days * 24 * 60 * 60 * 1000;
  let best: KnownRegular | null = null;
  let bestAt = -Infinity;
  for (const row of rows) {
    const at = Date.parse(row.scraped_at);
    if (!Number.isFinite(at) || at < since || at >= until) continue;
    const regular = provenRegular(row);
    if (regular === null || at <= bestAt) continue;
    best = { regular, snapshotId: row.id, scrapedAt: row.scraped_at };
    bestAt = at;
  }
  return best;
}

/** Per-chain rule for web prices that can come without the struck regular. */
export interface WebRegularPolicy {
  /** A drop larger than this % against the last regular, with nothing else on the page, is an offer. */
  dropPct: number;
  /**
   * Only when the adapter could not read the page that shows the struck price
   * (`raw_data.price_block = 'unread'`): the chain always shows it when it
   * reads, so a drop without it is a reading gap, not a new price.
   */
  onlyWhenPageUnread?: boolean;
}

/** Chains whose web price can be an offer shown without the struck price. */
export const WEB_REGULAR_POLICIES: Readonly<Record<string, WebRegularPolicy>> = {
  'maxi-carrefour': { dropPct: 10 },
  // The JSON price comes without the "antes", which only the product page
  // shows; that page fails now and then (src/adapters/mami.ts). Its offers
  // run from 4 % to 35 % off (Nov-Dec 2026), so any drop over 3 % counts.
  mami: { dropPct: 3, onlyWhenPageUnread: true },
};

/** The adapter marked that it could not read the page with the struck price. */
export function pageUnread(rawData: Record<string, unknown> | null | undefined): boolean {
  return rawData?.price_block === 'unread';
}

export type RegularDecision =
  | { kind: 'as_scraped' }
  | { kind: 'from_history'; listPrice: number; mark: RegularFromHistoryMark }
  | { kind: 'missing' };

/**
 * Decide the regular of a web price under a chain's policy.
 *
 * - A struck price on the page wins: nothing to infer.
 * - An offer badge ("Folleto Maxi") makes the price an offer: the regular is
 *   the last known one, or empty if there is none in the window.
 * - With any other product promo the price stays the regular (the promo goes
 *   in its own column).
 * - With nothing on the page, a drop larger than the policy's % against the
 *   last regular is an offer.
 */
export function decideWebRegular(args: {
  price: number;
  listPrice?: number | null;
  promotions: Promotion[] | undefined;
  policy: WebRegularPolicy;
  history: KnownRegular | null;
  /** The adapter could not read the page with the struck price (see {@link pageUnread}). */
  pageUnread?: boolean;
}): RegularDecision {
  const { price, listPrice, policy, history } = args;
  if (!(price > 0)) return { kind: 'as_scraped' };
  if (listPrice != null && listPrice > price + 0.005) return { kind: 'as_scraped' };
  if (policy.onlyWhenPageUnread && !args.pageUnread) return { kind: 'as_scraped' };
  const promos = (args.promotions ?? []).filter((p) => !isSecondaryPromo(p));
  const fromHistory = (reason: RegularFromHistoryMark['reason']): RegularDecision => ({
    kind: 'from_history',
    listPrice: history!.regular,
    mark: {
      regular: history!.regular,
      snapshot_id: history!.snapshotId,
      scraped_at: history!.scrapedAt,
      reason,
    },
  });

  if (promos.some((p) => OFFER_BADGE_RE.test(p.description))) {
    if (history === null) return { kind: 'missing' };
    return history.regular > price + 0.005 ? fromHistory('offer_badge') : { kind: 'as_scraped' };
  }
  if (promos.length > 0 || history === null) return { kind: 'as_scraped' };
  if (price < history.regular * (1 - policy.dropPct / 100)) {
    return fromHistory(policy.onlyWhenPageUnread ? 'page_unread' : 'drop_without_struck');
  }
  return { kind: 'as_scraped' };
}

/**
 * Decide the regular of a flyer price. With a promo price below the regular
 * read off the page, the page is the source. A single price is the offer:
 * the regular is the last known one, the price itself if that one is not
 * higher, or empty if there is none in the window.
 */
export function decideFlyerRegular(args: {
  selling: number;
  listPrice: number | null;
  history: KnownRegular | null;
}): RegularDecision {
  const { selling, listPrice, history } = args;
  if (listPrice != null && listPrice > selling + 0.005) return { kind: 'as_scraped' };
  if (history === null) return { kind: 'missing' };
  if (history.regular <= selling + 0.005) return { kind: 'as_scraped' };
  return {
    kind: 'from_history',
    listPrice: history.regular,
    mark: {
      regular: history.regular,
      snapshot_id: history.snapshotId,
      scraped_at: history.scrapedAt,
      reason: 'flyer_single_price',
    },
  };
}
