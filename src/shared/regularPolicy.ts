/**
 * Which regular price a row carries when the source shows only the offer.
 *
 * Decision 3 of the December 2026 client report: Precio_Regular is always
 * the habitual price. When the source shows only the offer, the regular is
 * the last one known for that product in that chain, up to 30 days back, and
 * the row is flagged for review. With none in that window the regular stays
 * empty and the price goes out as the offer. The source shows only the offer
 * when:
 *
 * - it is a flyer with a single price;
 * - a web page shows an offer badge without the struck price (see
 *   {@link isOfferBadge}), in any chain;
 * - the adapter could not read the page with the struck price and the price
 *   came below the last regular (see {@link pageUnread});
 * - an operator typed only the offer price by hand (see
 *   {@link decideManualRegular}).
 *
 * A web price that drops with none of these signals is left as it is: it can
 * be an offer or a new regular, and only someone looking can tell. The
 * monitoring marks it, and the backfill applies only the reviewed ones.
 *
 * PURE module (no DB imports): the loader lives in regularHistory.ts.
 */

import type { Promotion } from '../adapters/types.js';
import { clientPromoSlots, isSecondaryPromo } from '../adapters/promoOrder.js';
import { bundleUnitFactor } from '../worker/promotions.js';

/** How far back a regular still counts. */
export const REGULAR_LOOKBACK_DAYS = 30;

/** Sources whose single price is an offer, not a regular. */
const FLYER_SOURCES = new Set(['revista', 'revista-carry-forward']);

/** Sources that are not a page read off the chain's site: flyers, store visits, prices typed by hand. */
const NOT_WEB_SOURCES = new Set([...FLYER_SOURCES, 'instore', 'instore-carry-forward', 'manual']);

/** A row read off the chain's site: `raw_data.source` empty, or a web reader's own (Mercado Libre). */
export function isWebSource(source: unknown): boolean {
  return !(typeof source === 'string' && NOT_WEB_SOURCES.has(source));
}

const positive = (n: number | null | undefined): boolean => n != null && Number.isFinite(n) && n > 0;

/** A percentage in the text ("25%"): a discount whose price was not read, not a badge (the monitoring's promo_without_price). */
const PCT_TEXT_RE = /\d\s*%/;

/** The text itself says how much: a quantity deal the export can price, or a percentage. */
function textGivesAmount(text: string): boolean {
  return bundleUnitFactor(text) !== null || PCT_TEXT_RE.test(text);
}

/**
 * An offer badge: a product promotion (not a card, account or loyalty deal)
 * that gives no price, percentage, amount or quantity, neither in its fields
 * nor in its text. It says the selling
 * price itself is the offer: "En oferta" (Átomo), "Folleto Maxi", "Ahorro al
 * Máximo", "Oferta por Bulto" (Maxi Carrefour), "Promoción" (La Coope en
 * casa). Recognized by what the promotion carries, not by its text, so a new
 * badge needs no code: it is the promotion the client export could not price
 * (src/worker/promotions.ts).
 */
export function isOfferBadge(promo: Pick<Promotion, 'type' | 'description' | 'offerPrice' | 'discountPct' | 'discountAmount'>): boolean {
  if (!promo.description?.trim() || isSecondaryPromo(promo)) return false;
  if (positive(promo.offerPrice) || positive(promo.discountPct) || positive(promo.discountAmount)) return false;
  return !textGivesAmount(promo.description);
}

/** The promotion in Promoción_1 when it is an offer badge, or null. */
export function offerBadgeOf(promotions: readonly Promotion[] | undefined): Promotion | null {
  const { promo1 } = clientPromoSlots(promotions ?? []);
  return promo1 && isOfferBadge(promo1) ? promo1 : null;
}

/**
 * {@link isOfferBadge} on a stored row: Promoción_1 is a product promotion
 * with no offer price (offer_price_1) and no amount in its text, and there is
 * no struck price. The text check keeps a "2do al 70%" stored before the
 * export priced quantity deals from passing for a badge.
 */
export function storedOfferBadge(row: {
  price: number | string | null;
  list_price: number | string | null;
  promotion_1: string | null;
  offer_price_1?: number | string | null;
}): boolean {
  const text = (row.promotion_1 ?? '').trim();
  if (!text || isSecondaryPromo({ type: 'unknown', description: text })) return false;
  if (toNum(row.offer_price_1 ?? null) !== null || textGivesAmount(text)) return false;
  const price = toNum(row.price);
  const list = toNum(row.list_price);
  return !(price !== null && list !== null && list > price + 0.005);
}

/** What a row carries in raw_data when its regular was not read off the source. */
export interface RegularFromHistoryMark {
  regular: number;
  snapshot_id: number;
  scraped_at: string;
  /**
   * Why the price was taken as an offer. `page_unread`: the page with the
   * struck price could not be read (Super Mami), and the price that came
   * without it was below the last regular. `drop_without_struck`: a drop with
   * no signal on the page that someone reviewed and called an offer (only the
   * backfill writes it, from its drops file). `manual_offer`: an operator
   * typed only the offer price, because the page showed no regular.
   */
  reason: 'flyer_single_price' | 'offer_badge' | 'drop_without_struck' | 'page_unread' | 'manual_offer';
}

export interface RegularCandidate {
  id: number;
  scraped_at: string;
  status: string | null;
  price: number | string | null;
  list_price: number | string | null;
  promotion_1: string | null;
  /** Needed to tell an offer badge from a priced promotion; missing counts as no offer price. */
  offer_price_1?: number | string | null;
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
 * - a plain price proves itself, except a flyer's single price, a web price
 *   under an offer badge ({@link storedOfferBadge}), and a row whose regular
 *   was itself inferred.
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
  if (FLYER_SOURCES.has(source)) return raw.regular_from_review == null ? null : price;
  if (isWebSource(raw.source) && storedOfferBadge(row)) return null;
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

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The first instant after the Buenos Aires calendar day of `at` (the day the
 * export uses). Argentina keeps UTC-3 all year.
 */
export function endOfBuenosAiresDay(at: Date): Date {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(at);
  return new Date(Date.parse(`${day}T00:00:00-03:00`) + DAY_MS);
}

/**
 * Where the regular of a flyer price published at `at` comes from: the
 * chain's store visit or web of that same day, also when it came later that
 * day, or else the last of the {@link REGULAR_LOOKBACK_DAYS} days before.
 * The flyer is usually approved in the morning and the store visit in the
 * afternoon; looking only before the flyer gave it the previous week's
 * regular (F5.1 of plan 3). As `before`/`days` for {@link pickLastRegular}
 * and the loader: rows from `at` minus the lookback to the end of its day.
 */
export function flyerRegularWindow(at: Date): { before: Date; days: number } {
  const before = endOfBuenosAiresDay(at);
  return { before, days: REGULAR_LOOKBACK_DAYS + (before.getTime() - at.getTime()) / DAY_MS };
}

/** The regular of a flyer price published at `at`, in {@link flyerRegularWindow}. */
export function pickFlyerRegular(rows: RegularCandidate[], at: Date): KnownRegular | null {
  const { before, days } = flyerRegularWindow(at);
  return pickLastRegular(rows, before, days);
}

/**
 * With the page of the struck price unread, a price this much below the last
 * regular is an offer. Super Mami's offers run from 4 % to 35 % off (Nov-Dec
 * 2026), so any drop over 3 % counts.
 */
export const UNREAD_DROP_PCT = 3;

/**
 * A web drop with no signal on the page larger than this % against the last
 * regular is listed for review (the backfill's drops list). The monitoring
 * marks it with the same default (REGULAR_DROP_PCT in priceRules.ts).
 */
export const DROP_REVIEW_PCT = 10;

/** The adapter marked that it could not read the page with the struck price. */
export function pageUnread(rawData: Record<string, unknown> | null | undefined): boolean {
  return rawData?.price_block === 'unread';
}

export type RegularDecision =
  | { kind: 'as_scraped' }
  | { kind: 'from_history'; listPrice: number; mark: RegularFromHistoryMark }
  | { kind: 'missing' };

/** What a web price shows, as decideWebRegular reads it. */
export interface WebPrice {
  price: number;
  listPrice?: number | null;
  promotions: Promotion[] | undefined;
  /** The adapter could not read the page with the struck price (see {@link pageUnread}). */
  pageUnread?: boolean;
}

/**
 * What says a web price may be only the offer, or null when nothing does:
 * - a struck price on the page: null, the page shows the regular;
 * - an offer badge in Promoción_1: `offer_badge`;
 * - the page of the struck price unread, with no product promotion:
 *   `page_unread`.
 *
 * Cheap and without the history: the worker asks this first and loads the
 * last regular only when there is a signal.
 */
export function webOfferSignal(args: WebPrice): 'offer_badge' | 'page_unread' | null {
  const { price, listPrice } = args;
  if (!(price > 0)) return null;
  if (listPrice != null && listPrice > price + 0.005) return null;
  if (offerBadgeOf(args.promotions)) return 'offer_badge';
  if (args.pageUnread && !(args.promotions ?? []).some((p) => !isSecondaryPromo(p))) return 'page_unread';
  return null;
}

function fromHistory(history: KnownRegular, reason: RegularFromHistoryMark['reason']): RegularDecision & { kind: 'from_history' } {
  return {
    kind: 'from_history',
    listPrice: history.regular,
    mark: {
      regular: history.regular,
      snapshot_id: history.snapshotId,
      scraped_at: history.scrapedAt,
      reason,
    },
  };
}

/**
 * Decide the regular of a web price, in any chain.
 *
 * - A struck price on the page wins: nothing to infer.
 * - An offer badge makes the price an offer: the regular is the last known
 *   one if it is higher, empty if there is none in the window, and the price
 *   itself if the last one is not higher.
 * - The page of the struck price unread: a price more than
 *   {@link UNREAD_DROP_PCT} below the last regular is an offer.
 * - Anything else stays as scraped, a drop too (see {@link webDropFromHistory}).
 */
export function decideWebRegular(args: WebPrice & { history: KnownRegular | null }): RegularDecision {
  const { price, history } = args;
  const signal = webOfferSignal(args);
  if (signal === 'offer_badge') {
    if (history === null) return { kind: 'missing' };
    return history.regular > price + 0.005 ? fromHistory(history, 'offer_badge') : { kind: 'as_scraped' };
  }
  if (signal === 'page_unread' && history !== null && price < history.regular * (1 - UNREAD_DROP_PCT / 100)) {
    return fromHistory(history, 'page_unread');
  }
  return { kind: 'as_scraped' };
}

/**
 * A web price more than `dropPct` below the last regular, with no struck
 * price and no product promotion: what the regular would be if someone
 * reviewed the drop and called it an offer, or null. Never applied on its
 * own: an offer and a new regular look the same.
 */
export function webDropFromHistory(
  args: WebPrice & { history: KnownRegular | null; dropPct?: number },
): (RegularDecision & { kind: 'from_history' }) | null {
  const { price, listPrice, history } = args;
  const dropPct = args.dropPct ?? DROP_REVIEW_PCT;
  if (!(price > 0) || history === null) return null;
  if (listPrice != null && listPrice > price + 0.005) return null;
  if ((args.promotions ?? []).some((p) => !isSecondaryPromo(p))) return null;
  return price < history.regular * (1 - dropPct / 100) ? fromHistory(history, 'drop_without_struck') : null;
}

/**
 * Decide the regular of a flyer price. With a promo price below the regular
 * read off the page, the page is the source. A single price is the offer:
 * the regular is the last known one, the price itself if that one is not
 * higher, or empty if there is none in the window. The caller picks the last
 * known one in {@link flyerRegularWindow}: the same day first, even later
 * that day.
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
  return fromHistory(history, 'flyer_single_price');
}

/**
 * Decide the regular of an offer an operator typed by hand without the
 * regular (POST /v1/snapshots/manual with `offer_only`), like a flyer's
 * single price: the last known regular when it is higher, empty when there is
 * none in the window, and `as_scraped` when the last one is not higher. Then
 * the typed price is no offer: it is stored as the regular, without the
 * discount (a client row never shows an offer above its regular).
 */
export function decideManualRegular(args: { offer: number; history: KnownRegular | null }): RegularDecision {
  const { offer, history } = args;
  if (history === null) return { kind: 'missing' };
  if (history.regular <= offer + 0.005) return { kind: 'as_scraped' };
  return fromHistory(history, 'manual_offer');
}
