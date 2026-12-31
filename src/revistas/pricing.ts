/**
 * Pure revista pricing / dedup helpers (no DB imports).
 *
 * Used by approve/edit/carry-forward, unit tests, and the offline simulator
 * so the "one row per mapping/day" + "offer wins" rules can be validated
 * without Supabase or Docker.
 */

import { decideFlyerRegular, type KnownRegular } from '../shared/regularPolicy.js';

/** YYYY-MM-DD for a date in Argentina time (the business day the export uses). */
export function buenosAiresDate(d: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires',
  }).format(d);
}

/**
 * Last N Buenos Aires calendar days as YYYY-MM-DD, including today.
 * e.g. n=3 on 2026-07-21 → {"2026-07-19","2026-07-20","2026-07-21"}.
 */
export function lastBaDays(n: number, now: Date = new Date()): Set<string> {
  const today = buenosAiresDate(now);
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  const out = new Set<string>();
  const count = Math.max(1, Math.floor(n));
  for (let i = 0; i < count; i++) {
    // Calendar arithmetic in UTC so month boundaries stay correct.
    const dt = new Date(Date.UTC(y, m - 1, d - i));
    out.add(dt.toISOString().slice(0, 10));
  }
  return out;
}

export interface SnapshotPrices {
  /** Regular price the reviewer confirms off the image. */
  price: number | null;
  /** Sale/offer price, if any. */
  promoPrice: number | null;
  /** Promo text (e.g. "2x1", "2do al 50%"). */
  promoText: string | null;
}

/** Columns we write onto `price_snapshots` for a revista approval/edit. */
export interface MappedSnapshotColumns {
  price: number;
  list_price: number | null;
  promotion_1: string | null;
  offer_price_1: number | null;
  promotions: Array<{ type: string; description: string }>;
}

/**
 * Map reviewer/AI prices onto the platform snapshot convention:
 *   price       = selling price (promo when present)
 *   list_price  = crossed-out regular when it's a genuine markdown
 *   promotion_1 / offer_price_1 = promo text + promo amount
 */
export function mapSnapshotPrices(prices: SnapshotPrices): MappedSnapshotColumns {
  const hasPromo = prices.promoPrice != null && prices.promoPrice > 0;
  const regular = prices.price ?? prices.promoPrice ?? null;
  const selling = hasPromo ? (prices.promoPrice as number) : regular;
  if (selling == null) {
    throw new Error('Cannot write a snapshot without a price or promo price.');
  }
  const listPrice = hasPromo && regular != null && regular > selling ? regular : null;
  const promoText = prices.promoText?.trim() ? prices.promoText.trim() : null;

  return {
    price: selling,
    list_price: listPrice,
    promotion_1: promoText,
    offer_price_1: hasPromo ? (prices.promoPrice as number) : null,
    promotions: promoText ? [{ type: 'unknown', description: promoText }] : [],
  };
}

/**
 * Operator corrections as stored in `revista_review_items.approved_override`
 * (snake_case, straight out of the jsonb column).
 *
 * A key being PRESENT is what carries the meaning: it says the operator decided
 * this field, and `null` therefore means "he cleared it". A key being ABSENT
 * means he never touched it, so the AI read stands.
 */
export interface ApprovedOverride {
  price?: number | null;
  promo_price?: number | null;
  promo_text?: string | null;
  /** Absent or null: decision 3 picks the regular (see {@link resolveFlyerRegular}). */
  regular?: RegularChoice | null;
}

/**
 * Precedence for the SNAPSHOT WRITER: key present in the override wins, `null`
 * included — that is what makes "clear the promo text" actually clear it.
 *
 * `price` is the one exception: a snapshot always needs a price, so a null there
 * never means "cleared" and still falls back to the AI read. (Historic overrides
 * carry `price: null` whenever the operator edited only a promo field.)
 *
 * This is the same rule the review panel reads with (`'promo_text' in override`),
 * so what the reviewer sees is what gets written.
 */
export function snapshotPricesFromOverride(
  extracted: SnapshotPrices | null | undefined,
  override: ApprovedOverride | null | undefined,
): SnapshotPrices {
  const has = (key: keyof ApprovedOverride): boolean =>
    override != null && Object.prototype.hasOwnProperty.call(override, key);

  return {
    price: override?.price ?? extracted?.price ?? null,
    promoPrice: has('promo_price')
      ? (override?.promo_price ?? null)
      : (extracted?.promoPrice ?? null),
    promoText: has('promo_text')
      ? (override?.promo_text ?? null)
      : (extracted?.promoText ?? null),
  };
}

/** Effective prices returned by the list/review UI (override beats extracted). */
export function effectivePrices(
  extracted: SnapshotPrices | null | undefined,
  override: Partial<SnapshotPrices> | null | undefined,
): SnapshotPrices {
  return {
    price: override?.price !== undefined ? override.price : (extracted?.price ?? null),
    promoPrice:
      override?.promoPrice !== undefined ? override.promoPrice : (extracted?.promoPrice ?? null),
    promoText:
      override?.promoText !== undefined ? override.promoText : (extracted?.promoText ?? null),
  };
}

// =============================================================================
// The regular of a flyer price (decision 3), and the operator's say on it
// =============================================================================

/**
 * What the operator decided about an item's regular in the review, stored in
 * `approved_override.regular`. Absent or null: decision 3 decides.
 *   - `flyer_price`: the price the flyer shows is the habitual one, not an
 *     offer (some flyers publish the regular price). It goes out as the
 *     regular, with no offer.
 *   - `manual`: the operator saw the regular and typed it. It goes out as the
 *     regular, and the flyer's price as the offer.
 */
export type RegularChoice =
  | { choice: 'flyer_price' }
  | { choice: 'manual'; price: number };

/** raw_data.regular_from_review: the regular came from the operator, not the rule. */
export interface RegularFromReviewMark {
  regular: number;
  reason: RegularChoice['choice'];
}

/**
 * Where the regular of a flyer row comes from:
 *   - `flyer`: printed on the flyer (next to the offer, or as its only price
 *     when the chain's last regular is not above it);
 *   - `history`: the chain's last regular of the past 30 days;
 *   - `missing`: none in 30 days, Precio_Regular goes empty;
 *   - `review_flyer` / `review_manual`: the operator's {@link RegularChoice}.
 */
export type FlyerRegularSource = 'flyer' | 'history' | 'missing' | 'review_flyer' | 'review_manual';

export interface FlyerRegularOutcome {
  listPrice: number | null;
  offerPrice1: number | null;
  /** Keys to merge into the snapshot's raw_data. */
  marks: Record<string, unknown>;
  source: FlyerRegularSource;
}

/** A stored choice (jsonb), or null when it is not one. */
export function parseRegularChoice(value: unknown): RegularChoice | null {
  if (value == null || typeof value !== 'object') return null;
  const v = value as { choice?: unknown; price?: unknown };
  if (v.choice === 'flyer_price') return { choice: 'flyer_price' };
  if (v.choice === 'manual' && typeof v.price === 'number' && v.price > 0) {
    return { choice: 'manual', price: v.price };
  }
  return null;
}

/** The choice a snapshot's `regular_from_review` mark records, to write it again. */
export function choiceFromReviewMark(mark: unknown): RegularChoice | null {
  if (mark == null || typeof mark !== 'object') return null;
  const m = mark as { reason?: unknown; regular?: unknown };
  if (m.reason === 'flyer_price') return { choice: 'flyer_price' };
  if (m.reason === 'manual' && typeof m.regular === 'number' && m.regular > 0) {
    return { choice: 'manual', price: m.regular };
  }
  return null;
}

function printsRegular(mapped: MappedSnapshotColumns): boolean {
  return mapped.list_price != null && mapped.list_price > mapped.price;
}

/** Whether the outcome depends on the chain's last regular, so the caller has to load it. */
export function flyerRegularNeedsHistory(
  mapped: MappedSnapshotColumns,
  choice: RegularChoice | null | undefined,
): boolean {
  return choice == null && !printsRegular(mapped);
}

/** Why a choice cannot apply to these prices, in the operator's words; null when it can. */
export function regularChoiceProblem(
  mapped: MappedSnapshotColumns,
  choice: RegularChoice | null | undefined,
): string | null {
  if (choice?.choice !== 'manual') return null;
  if (choice.price > mapped.price + 0.005) return null;
  return `El regular cargado a mano (${choice.price}) tiene que ser mayor que el precio del folleto (${mapped.price}).`;
}

/**
 * The regular and offer columns of a flyer snapshot, and the raw_data marks
 * that explain them. One rule for the approval, the edit, the re-emit and the
 * review preview:
 *   - the operator's choice wins;
 *   - otherwise decision 3 ({@link decideFlyerRegular}): a regular printed
 *     above the offer stays; a single price is the offer, with the chain's
 *     last regular of 30 days, or the regular empty when there is none.
 *
 * Throws on a manual regular not above the flyer price: check it first with
 * {@link regularChoiceProblem}.
 */
export function resolveFlyerRegular(args: {
  mapped: MappedSnapshotColumns;
  history: KnownRegular | null;
  choice?: RegularChoice | null;
}): FlyerRegularOutcome {
  const { mapped, history } = args;
  const choice = args.choice ?? null;

  if (choice?.choice === 'flyer_price') {
    const printed = printsRegular(mapped);
    const mark: RegularFromReviewMark = {
      regular: printed ? (mapped.list_price as number) : mapped.price,
      reason: 'flyer_price',
    };
    return {
      listPrice: printed ? mapped.list_price : null,
      offerPrice1: printed ? mapped.offer_price_1 : null,
      marks: { regular_from_review: mark },
      source: 'review_flyer',
    };
  }
  if (choice?.choice === 'manual') {
    const problem = regularChoiceProblem(mapped, choice);
    if (problem) throw new Error(problem);
    const mark: RegularFromReviewMark = { regular: choice.price, reason: 'manual' };
    return {
      listPrice: choice.price,
      offerPrice1: mapped.offer_price_1 ?? mapped.price,
      marks: { regular_from_review: mark },
      source: 'review_manual',
    };
  }

  const decision = decideFlyerRegular({
    selling: mapped.price,
    listPrice: mapped.list_price,
    history,
  });
  const offer = mapped.offer_price_1 ?? mapped.price;
  if (decision.kind === 'from_history') {
    return {
      listPrice: decision.listPrice,
      offerPrice1: offer,
      marks: { regular_from_history: decision.mark },
      source: 'history',
    };
  }
  if (decision.kind === 'missing') {
    return { listPrice: null, offerPrice1: offer, marks: { regular_missing: true }, source: 'missing' };
  }
  // The flyer is the source. With no regular printed above it, a promo price
  // read off the flyer is the price itself: not below the regular, so not an
  // offer (F5.8). The text stays, as with "the flyer price is the regular".
  const offerPrice1 =
    !printsRegular(mapped) && mapped.offer_price_1 != null && mapped.offer_price_1 >= mapped.price - 0.005
      ? null
      : mapped.offer_price_1;
  return { listPrice: mapped.list_price, offerPrice1, marks: {}, source: 'flyer' };
}

/**
 * Precio_Regular and Precio_c_Oferta_1 as `client_base` shows a snapshot
 * (migration 043): an empty regular when the row is flagged
 * `regular_missing`, and the lower of the selling price and the offer when
 * the regular is above the selling price.
 */
export function clientPriceColumns(row: {
  price: number;
  list_price: number | null;
  offer_price_1: number | null;
  regular_missing: boolean;
}): { regular: number | null; offer: number | null } {
  const discounted = row.list_price != null && row.list_price > row.price;
  return {
    regular: row.regular_missing ? null : (row.list_price ?? row.price),
    offer:
      row.regular_missing || discounted
        ? Math.min(row.price, row.offer_price_1 ?? row.price)
        : row.offer_price_1,
  };
}

// =============================================================================
// Promoción_1 of a flyer offer without a text (F5.2 of plan 3)
// =============================================================================

/**
 * What Promoción_1 says for a flyer offer printed without a text, as Maxi
 * Carrefour's own "Folleto Maxi" badge does on its site: "Folleto Makro".
 */
export function flyerOfferLabel(chainName: string): string {
  return `Folleto ${chainName.trim()}`;
}

/**
 * Promoción_1 of a flyer row, from the columns the client gets. When the row
 * goes out with an offer below its regular (or with the regular empty): the
 * text read or typed when there is one, otherwise {@link flyerOfferLabel}.
 * When it goes out without an offer, nothing, not even a read text: a flyer
 * price that is not below the regular of the day is not an offer (F5.8), and
 * a Promoción_1 always comes with its Precio_c_Oferta_1 (client guide §5.3).
 * A stored label counts as no text, so the rule can run again over its own
 * output (the re-emit, the history). Without the chain's name the text stays
 * as it is.
 */
export function flyerPromotionText(args: {
  text: string | null;
  chainName: string | null;
  regular: number | null;
  offer: number | null;
}): string | null {
  const text = args.text?.trim() || null;
  if (!args.chainName) return text;
  const isOffer = args.offer != null && (args.regular == null || args.offer < args.regular - 0.005);
  if (!isOffer) return null;
  const label = flyerOfferLabel(args.chainName);
  return text && text !== label ? text : label;
}

/** The `promotions` jsonb of a flyer row with this Promoción_1. */
export function flyerPromotions(text: string | null): Array<{ type: string; description: string }> {
  return text ? [{ type: 'unknown', description: text }] : [];
}

// =============================================================================
// A stored flyer row, decided again (F5.1 of plan 3)
// =============================================================================

/** The columns of a stored flyer snapshot the refresh reads. */
export interface StoredFlyerRow {
  price: number | string;
  list_price: number | string | null;
  offer_price_1: number | string | null;
  promotion_1: string | null;
  raw_data: Record<string, unknown> | null;
}

/**
 * Promoción_1 of a stored flyer row under {@link flyerPromotionText}, from
 * what the client gets of it; null when it stays as it is.
 */
export function storedFlyerPromotion(
  row: StoredFlyerRow,
  chainName: string,
): { promotion_1: string | null; promotions: Array<{ type: string; description: string }> } | null {
  const num = (v: number | string | null): number | null => (v == null ? null : Number(v));
  const client = clientPriceColumns({
    price: Number(row.price),
    list_price: num(row.list_price),
    offer_price_1: num(row.offer_price_1),
    regular_missing: row.raw_data?.regular_missing === true,
  });
  const text = flyerPromotionText({ text: row.promotion_1, chainName, ...client });
  if ((row.promotion_1?.trim() || null) === text) return null;
  return { promotion_1: text, promotions: flyerPromotions(text) };
}

/**
 * The flyer prices a stored row was written from. A regular from history or
 * flagged missing was not on the page, so the page had a single price; any
 * other regular above the price was printed next to the offer.
 */
export function storedFlyerPrices(row: StoredFlyerRow): SnapshotPrices {
  const num = (v: number | string | null): number | null => (v == null ? null : Number(v));
  const raw = row.raw_data ?? {};
  const inferred = raw.regular_from_history != null || raw.regular_missing === true;
  return inferred
    ? { price: Number(row.price), promoPrice: null, promoText: row.promotion_1 }
    : {
        price: num(row.list_price) ?? Number(row.price),
        promoPrice: num(row.offer_price_1),
        promoText: row.promotion_1,
      };
}

/** What changes on a stored flyer row; written as one update. */
export interface FlyerRowPatch {
  list_price: number | null;
  offer_price_1: number | null;
  raw_data: Record<string, unknown>;
  /** Present only when Promoción_1 changes. */
  promotion_1?: string | null;
  promotions?: Array<{ type: string; description: string }>;
  source: FlyerRegularSource;
}

/**
 * A stored flyer row decided again with the regular known now ({@link
 * resolveFlyerRegular}, with the history of {@link flyerRegularWindow}); null
 * when what the client gets does not change (another row with the same
 * regular is no change). Rows whose regular the flyer printed, or the
 * operator decided in the review, are left alone. A price that is no longer
 * below the regular goes out without an offer. With `chainName`, Promoción_1
 * follows {@link flyerPromotionText}; without it, it is not touched.
 */
export function refreshFlyerRow(args: {
  row: StoredFlyerRow;
  history: KnownRegular | null;
  chainName?: string | null;
}): FlyerRowPatch | null {
  const { row, history } = args;
  const raw = row.raw_data ?? {};
  if (!isRevistaSnapshotSource(typeof raw.source === 'string' ? raw.source : null)) return null;
  if (raw.regular_from_review != null) return null;
  const prices = storedFlyerPrices(row);
  if (prices.price == null || !(prices.price > 0)) return null;
  const mapped = mapSnapshotPrices(prices);
  if (!flyerRegularNeedsHistory(mapped, null)) return null;
  const outcome = resolveFlyerRegular({ mapped, history });
  const { regular_from_history: _rfh, regular_missing: _rm, ...rest } = raw;
  void _rfh;
  void _rm;
  const nextRaw = { ...rest, ...outcome.marks };
  const num = (v: number | string | null): number | null => (v == null ? null : Number(v));
  const client = clientPriceColumns({
    price: mapped.price,
    list_price: outcome.listPrice,
    offer_price_1: outcome.offerPrice1,
    regular_missing: outcome.marks.regular_missing === true,
  });
  const text = args.chainName
    ? flyerPromotionText({ text: row.promotion_1, chainName: args.chainName, ...client })
    : row.promotion_1;
  const textChanged = (text ?? null) !== (row.promotion_1 ?? null);
  const unchanged =
    num(row.list_price) === outcome.listPrice &&
    num(row.offer_price_1) === outcome.offerPrice1 &&
    (raw.regular_missing === true) === (outcome.marks.regular_missing === true) &&
    !textChanged;
  if (unchanged) return null;
  return {
    list_price: outcome.listPrice,
    offer_price_1: outcome.offerPrice1,
    raw_data: nextRaw,
    ...(textChanged ? { promotion_1: text, promotions: flyerPromotions(text) } : {}),
    source: outcome.source,
  };
}

/** What the client gets for a review item, and where its regular comes from. */
export interface ClientPricesPreview {
  /** `approval`: what approving now would write. `snapshot`: the approved row. */
  basis: 'approval' | 'snapshot';
  regular: number | null;
  regular_source: FlyerRegularSource;
  offer: number | null;
  /**
   * The chain's last regular of the past 30 days, when known: the one used
   * when `regular_source` is `history`, otherwise context for the operator.
   */
  last_regular: { price: number; scraped_at: string; snapshot_id: number } | null;
}

function lastRegularOf(history: KnownRegular | null): ClientPricesPreview['last_regular'] {
  return history
    ? { price: history.regular, scraped_at: history.scrapedAt, snapshot_id: history.snapshotId }
    : null;
}

/**
 * What approving an item would send the client, with the same functions the
 * approval runs. Null when there is no price to write, or when the stored
 * choice does not fit the prices (the approval would refuse it).
 */
export function previewApproval(args: {
  prices: SnapshotPrices;
  history: KnownRegular | null;
  choice?: RegularChoice | null;
}): ClientPricesPreview | null {
  if (args.prices.price == null && args.prices.promoPrice == null) return null;
  const mapped = mapSnapshotPrices(args.prices);
  if (regularChoiceProblem(mapped, args.choice)) return null;
  const outcome = resolveFlyerRegular({ mapped, history: args.history, choice: args.choice });
  return {
    basis: 'approval',
    ...clientPriceColumns({
      price: mapped.price,
      list_price: outcome.listPrice,
      offer_price_1: outcome.offerPrice1,
      regular_missing: outcome.marks.regular_missing === true,
    }),
    regular_source: outcome.source,
    last_regular: lastRegularOf(args.history),
  };
}

/** What the client gets from an approved item's snapshot, read back from its marks. */
export function previewFromSnapshot(row: {
  price: number | string;
  list_price: number | string | null;
  offer_price_1: number | string | null;
  raw_data: Record<string, unknown> | null;
}): ClientPricesPreview {
  const num = (v: number | string | null): number | null => (v == null ? null : Number(v));
  const raw = row.raw_data ?? {};
  const fromHistory = raw.regular_from_history as
    | { regular?: number; scraped_at?: string; snapshot_id?: number }
    | null
    | undefined;
  const review = choiceFromReviewMark(raw.regular_from_review);
  let source: FlyerRegularSource = 'flyer';
  if (review) source = review.choice === 'manual' ? 'review_manual' : 'review_flyer';
  else if (fromHistory != null) source = 'history';
  else if (raw.regular_missing === true) source = 'missing';
  return {
    basis: 'snapshot',
    ...clientPriceColumns({
      price: Number(row.price),
      list_price: num(row.list_price),
      offer_price_1: num(row.offer_price_1),
      regular_missing: raw.regular_missing === true,
    }),
    regular_source: source,
    last_regular:
      fromHistory?.regular != null && fromHistory.scraped_at && fromHistory.snapshot_id != null
        ? { price: fromHistory.regular, scraped_at: fromHistory.scraped_at, snapshot_id: fromHistory.snapshot_id }
        : null,
  };
}

export type TodayWriteAction = 'insert' | 'update';

/**
 * Decide whether today's run-less snapshot for a mapping should be inserted
 * or updated in-place. Never insert a second row for the same BA day.
 */
export function decideTodayWrite(
  existingTodaySnapshotId: number | null | undefined,
): TodayWriteAction {
  return existingTodaySnapshotId != null ? 'update' : 'insert';
}

/** A candidate row when collapsing same-mapping / same-day duplicates. */
export interface DedupCandidate {
  id: number | string;
  /** Selling / regular price shown in the export. */
  price: number | null;
  /** Promo text (e.g. "OFERTA"). Non-empty ⇒ has offer. */
  promotion_1: string | null;
  offer_price_1: number | null;
  /** ISO timestamp — newer wins on ties. */
  scraped_at: string;
}

function hasOffer(c: DedupCandidate): boolean {
  if (c.offer_price_1 != null && c.offer_price_1 > 0) return true;
  return Boolean(c.promotion_1 && c.promotion_1.trim());
}

/**
 * Among duplicate real rows (same mapping / same day), keep ONE:
 * offer wins; ties → most recent scraped_at.
 */
export function pickWinnerAmongDuplicates<T extends DedupCandidate>(rows: T[]): T | null {
  if (rows.length === 0) return null;
  if (rows.length === 1) return rows[0] ?? null;

  return [...rows].sort((a, b) => {
    const ao = hasOffer(a) ? 1 : 0;
    const bo = hasOffer(b) ? 1 : 0;
    if (ao !== bo) return bo - ao;
    return b.scraped_at.localeCompare(a.scraped_at);
  })[0] ?? null;
}

/** Rows that should be deleted after picking a winner. */
export function losersAmongDuplicates<T extends DedupCandidate>(rows: T[]): T[] {
  const winner = pickWinnerAmongDuplicates(rows);
  if (!winner) return [];
  return rows.filter((r) => r.id !== winner.id);
}

/** Input row for EAN-collision detection (family B — do NOT auto-delete). */
export interface EanCollisionRow {
  ean: string;
  supermarket_id: string;
  /** Buenos Aires calendar day YYYY-MM-DD. */
  day: string;
  product_id: string;
  /** Optional display helpers for reports. */
  name?: string | null;
  snapshot_id?: number | string;
}

export interface EanCollisionGroup {
  ean: string;
  supermarket_id: string;
  day: string;
  product_ids: string[];
  rows: EanCollisionRow[];
}

/**
 * Detect family-B collisions: same EAN + same chain + same day, but DISTINCT
 * product_ids. These are mis-assigned EANs — never auto-delete; surface for
 * human rematch / EAN correction.
 */
export function findEanCollisions(rows: EanCollisionRow[]): EanCollisionGroup[] {
  const byKey = new Map<string, EanCollisionRow[]>();
  for (const r of rows) {
    const ean = r.ean.replace(/\D/g, '');
    if (!ean) continue;
    const key = `${ean}|${r.supermarket_id}|${r.day}`;
    const list = byKey.get(key) ?? [];
    list.push({ ...r, ean });
    byKey.set(key, list);
  }

  const out: EanCollisionGroup[] = [];
  for (const [, group] of byKey) {
    const productIds = [...new Set(group.map((g) => g.product_id))];
    if (productIds.length < 2) continue;
    const first = group[0];
    if (!first) continue;
    out.push({
      ean: first.ean,
      supermarket_id: first.supermarket_id,
      day: first.day,
      product_ids: productIds,
      rows: group,
    });
  }
  return out;
}

/** raw_data.source values that identify revista-owned snapshots. */
export const REVISTA_SNAPSHOT_SOURCES = ['revista', 'revista-carry-forward'] as const;
export type RevistaSnapshotSource = (typeof REVISTA_SNAPSHOT_SOURCES)[number];

export function isRevistaSnapshotSource(source: string | null | undefined): boolean {
  return source === 'revista' || source === 'revista-carry-forward';
}
