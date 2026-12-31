/**
 * Price rules over the daily series of one product in one chain.
 *
 * Written once and shared by the price history screen (GET /v1/price-history,
 * request #7 of the December 2026 client report) and the data-quality
 * monitoring. PURE module: no database, no network, no clock.
 *
 * The rules (plan 3.3, "Precios"):
 *
 *   regular_jump                Precio_Regular changes more than `jumpPct` (20 %,
 *                               decision 6) against the previous day with a
 *                               regular, up or down.
 *   regular_drop_without_offer  Precio_Regular drops more than `dropPct` (10 %)
 *                               and the day has no struck price, no product offer
 *                               price and no product promotion: the offer went out
 *                               as the regular (#2, Poett aerosol in Maxi
 *                               Carrefour). A card or loyalty price does not count.
 *   regular_inferred            The source showed only the offer, so the row
 *                               carries the last regular known in the chain
 *                               (raw_data.regular_from_history) or no regular at
 *                               all (raw_data.regular_missing). Decision 3: every
 *                               such row is flagged for review.
 *   offer_not_below_regular     An offer price equal to or above the regular. Not
 *                               interest-free installments, priced at the selling
 *                               price on purpose. The writers no longer publish
 *                               one (F5.8: flattenPromotions, the store visit and
 *                               the flyer writers): this is the safety net.
 *   far_from_peers              The price is `peerDeviationPct` (50 %) or more away
 *                               from the median of the other chains of the same
 *                               channel family (supermarkets vs wholesalers) that
 *                               day. Same median and signed deviation as the
 *                               "precios fuera de rango" panel (priceOutliers.ts),
 *                               with the cross-store peers of priceAnomaly.ts.
 *
 * Inputs are what the client receives, one point per day (see {@link PricePoint}):
 * build points from a `client_base` row with {@link pricePointFromClientRow}, or
 * from a raw `price_snapshots` row with {@link pricePointFromSnapshot} (same
 * formulas as the view, migration 040), e.g. to judge a day before it is
 * published.
 *
 * Entry points:
 *   - {@link evaluateSeries}: the single-series rules over one series.
 *   - {@link evaluatePeerDay}: far_from_peers over the chains of one EAN and day.
 *   - {@link evaluateSeriesSet}: everything, over many series at once.
 *   - one function per rule (`checkRegularJump`, `checkRegularDropWithoutOffer`,
 *     `checkRegularInferred`, `checkOfferNotBelowRegular`, `checkFarFromPeers`).
 *
 * Thresholds are parameters; their defaults are exported below. Bump
 * {@link PRICE_RULES_VERSION} whenever a rule or a default changes, so a stored
 * finding says which rules marked it.
 */

import { isInstallmentsPromo, isSecondaryPromo } from '../adapters/promoOrder.js';
import { DROP_REVIEW_PCT } from './regularPolicy.js';

/** Version of the rules and their defaults. Bump on any change of either. */
export const PRICE_RULES_VERSION = 2;

/** Decision 6: a regular that changes more than this % against the previous day. */
export const REGULAR_JUMP_PCT = 20;

/**
 * A regular that drops more than this % with nothing on the page that explains
 * it. The same 10 % the backfill uses to list drops for review (decision 3).
 */
export const REGULAR_DROP_PCT = DROP_REVIEW_PCT;

/** How far from the other chains' median a price is "far" (percent, either way). */
export const PEER_DEVIATION_PCT = 50;

/** Other chains with a price that day needed before far_from_peers judges (as priceAnomaly.ts). */
export const MIN_PEERS = 2;

/** Tunables of the rules. */
export interface PriceRuleOptions {
  /** regular_jump: flag a change larger than this percent. Default {@link REGULAR_JUMP_PCT}. */
  jumpPct: number;
  /** regular_drop_without_offer: flag a drop larger than this percent. Default {@link REGULAR_DROP_PCT}. */
  dropPct: number;
  /** far_from_peers: flag when |deviation| from the peer median is at least this percent. Default {@link PEER_DEVIATION_PCT}. */
  peerDeviationPct: number;
  /** far_from_peers: other chains with a price that day before judging. Default {@link MIN_PEERS}. */
  minPeers: number;
}

export const DEFAULT_PRICE_RULE_OPTIONS: Readonly<PriceRuleOptions> = Object.freeze({
  jumpPct: REGULAR_JUMP_PCT,
  dropPct: REGULAR_DROP_PCT,
  peerDeviationPct: PEER_DEVIATION_PCT,
  minPeers: MIN_PEERS,
});

export type PriceRuleId =
  | 'regular_jump'
  | 'regular_drop_without_offer'
  | 'regular_inferred'
  | 'offer_not_below_regular'
  | 'far_from_peers';

/** Every rule, in the order screens and summaries list them. */
export const PRICE_RULE_IDS: readonly PriceRuleId[] = [
  'regular_jump',
  'regular_drop_without_offer',
  'regular_inferred',
  'offer_not_below_regular',
  'far_from_peers',
];

/** Rule names for people (Telegram, the panel), as in plan 3.3. */
export const PRICE_RULE_LABELS: Readonly<Record<PriceRuleId, string>> = {
  regular_jump: 'Salto del regular',
  regular_drop_without_offer: 'Regular que baja sin oferta',
  regular_inferred: 'Regular de días atrás o vacío',
  offer_not_below_regular: 'Oferta y regular invertidos',
  far_from_peers: 'Lejos de las otras cadenas',
};

/** Where a row's price was read: the chain's site, a flyer, or a store visit. */
export type PriceSource = 'web' | 'revista' | 'instore';

/** Map `raw_data.source` to a {@link PriceSource}. Anything not a flyer or a visit is web. */
export function priceSourceOf(rawSource: unknown): PriceSource {
  const s = typeof rawSource === 'string' ? rawSource : '';
  if (s === 'revista' || s === 'revista-carry-forward') return 'revista';
  if (s === 'instore' || s === 'instore-carry-forward') return 'instore';
  return 'web';
}

/** `raw_data.regular_from_history`, as written by regularPolicy.ts. */
export interface InferredRegularMark {
  regular: number;
  /** When the row the regular came from was scraped (ISO). */
  scraped_at: string;
  snapshot_id?: number;
  reason?: string;
}

/** One day of a series, as the client receives it. */
export interface PricePoint {
  /** Calendar day, `YYYY-MM-DD` (Fecha_Relevamiento). */
  date: string;
  /** Estado = Disponible. Days without stock or not found have no price to judge. */
  available: boolean;
  /** Precio_Regular. Null when the row has none (no price, or decision 3 with nothing in 30 days). */
  regular: number | null;
  /** Precio_c_Oferta_1. A struck price on the page shows here. */
  offer: number | null;
  /** Precio_c_Oferta_2. */
  offer2?: number | null;
  /** Precio_MasBajo. */
  lowest: number | null;
  source: PriceSource;
  /** Promocion_1 and Promocion_2 (empty slots may be null). */
  promotions?: ReadonlyArray<string | null | undefined>;
  /** raw_data.regular_from_history: the regular was taken from an earlier row. */
  regularFromHistory?: InferredRegularMark | null;
  /** raw_data.regular_missing: the source showed only the offer and no regular was known. */
  regularMissing?: boolean;
}

/** One rule fired on one day. */
export interface PriceFlag {
  rule: PriceRuleId;
  /** Day of the point that fired it. */
  date: string;
  /**
   * The value that fired it: the regular (regular_jump, regular_drop_without_offer,
   * regular_inferred; null when the regular is missing), the offer
   * (offer_not_below_regular) or the compared price (far_from_peers).
   */
  value: number | null;
  /**
   * What `value` was compared with: the previous regular, the regular, or the
   * other chains' median. For regular_inferred, the offer of the day.
   */
  reference: number | null;
  /** Signed change of `value` against `reference`, percent with one decimal. */
  changePct: number | null;
  /** Day of the reference: the previous day with a regular, or the day the inferred regular was read. */
  referenceDate: string | null;
  /** Rule-specific context (kind, reason, peers…). */
  detail?: Readonly<Record<string, string | number | boolean | null>>;
}

const EPS = 0.005;

function finite(n: number | null | undefined): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

function pctChange(value: number, reference: number): number {
  return Number((((value - reference) / reference) * 100).toFixed(1));
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

/** The regular of a point the rules can compare, or null. */
function comparableRegular(p: PricePoint | null | undefined): number | null {
  if (!p || !p.available) return null;
  return finite(p.regular) && p.regular > 0 ? p.regular : null;
}

/**
 * A product promotion: not a card, account or loyalty deal, which do not
 * change the shelf price.
 */
export function isProductPromotion(text: string | null | undefined): boolean {
  const t = (text ?? '').trim();
  if (!t) return false;
  return !isSecondaryPromo({ type: 'unknown', description: t });
}

/**
 * Whether the day's promotions explain a lower regular. A priced promotion
 * shows in the offer columns, checked before this. What is left is a product
 * promotion without a price: on the web that is an offer badge ("En oferta",
 * "Folleto Maxi"), which says the price itself is the offer (decision 3), so
 * it explains nothing; in a flyer or a store visit it is a condition such as
 * "12 unidades", which does.
 */
function promotionExplainsDrop(point: PricePoint): boolean {
  if (point.source === 'web') return false;
  return (point.promotions ?? []).some(isProductPromotion);
}

// -----------------------------------------------------------------------------
// Building points
// -----------------------------------------------------------------------------

function toNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

/** Parse `raw_data.regular_from_history` (object or JSON text), or null. */
export function parseInferredRegular(v: unknown): InferredRegularMark | null {
  let obj = v;
  if (typeof v === 'string') {
    try {
      obj = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as Record<string, unknown>;
  const regular = toNum(o.regular);
  if (regular === null) return null;
  const mark: InferredRegularMark = {
    regular,
    scraped_at: typeof o.scraped_at === 'string' ? o.scraped_at : '',
  };
  const snapshotId = toNum(o.snapshot_id);
  if (snapshotId !== null) mark.snapshot_id = snapshotId;
  if (typeof o.reason === 'string') mark.reason = o.reason;
  return mark;
}

/** raw_data.regular_missing as stored (boolean, or "true" through `->>`). */
function isTrue(v: unknown): boolean {
  return v === true || v === 'true';
}

/** The raw_data fields the rules read. Pass `raw_data` itself, or these keys picked with `->`/`->>`. */
export interface PriceMarks {
  source?: unknown;
  regular_from_history?: unknown;
  regular_missing?: unknown;
}

/**
 * Point from a `client_base` / `client_base_preview` row (the view's column
 * names) plus the row's raw_data marks, which the view does not expose.
 */
export function pricePointFromClientRow(
  row: Record<string, unknown>,
  marks: PriceMarks | null | undefined,
): PricePoint {
  const m = marks ?? {};
  return {
    date: String(row['Fecha_Relevamiento'] ?? '').slice(0, 10),
    available: row['Estado'] === 'Disponible',
    regular: toNum(row['Precio_Regular']),
    offer: toNum(row['Precio_c_Oferta_1']),
    offer2: toNum(row['Precio_c_Oferta_2']),
    lowest: toNum(row['Precio_MasBajo']),
    source: priceSourceOf(m.source),
    promotions: [str(row['Promocion_1']), str(row['Promocion_2'])],
    regularFromHistory: parseInferredRegular(m.regular_from_history),
    regularMissing: isTrue(m.regular_missing),
  };
}

/** The `price_snapshots` columns {@link pricePointFromSnapshot} reads. */
export interface SnapshotPriceRow {
  scraped_at: string;
  status: string;
  price: number | string | null;
  list_price: number | string | null;
  offer_price_1: number | string | null;
  offer_price_2: number | string | null;
  promotion_1: string | null;
  promotion_2: string | null;
  raw_data: Record<string, unknown> | null;
}

/**
 * Point from a raw `price_snapshots` row, with the client view's formulas
 * (migration 040): Precio_Regular is the struck price or the price, empty when
 * raw_data.regular_missing; Precio_c_Oferta_1 is the lower of the price and
 * offer_price_1 under a struck price (or a missing regular); Precio_MasBajo is
 * the lowest of the three prices. `date` is the UTC calendar day of
 * scraped_at, like the view on a UTC database.
 */
export function pricePointFromSnapshot(row: SnapshotPriceRow): PricePoint {
  const raw = row.raw_data ?? {};
  const price = toNum(row.price);
  const list = toNum(row.list_price);
  const offer1 = toNum(row.offer_price_1);
  const offer2 = toNum(row.offer_price_2);
  const missing = isTrue(raw.regular_missing);
  const struck = list !== null && price !== null && list > price;

  let offer: number | null = offer1;
  if ((missing || struck) && price !== null) offer = Math.min(price, offer1 ?? price);

  const lowestCandidates = [price, offer1 ?? price, offer2 ?? price].filter(finite);
  const date = new Date(row.scraped_at);

  return {
    date: Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10),
    available: row.status === 'ok',
    regular: missing ? null : (list ?? price),
    offer,
    offer2,
    lowest: lowestCandidates.length > 0 ? Math.min(...lowestCandidates) : null,
    source: priceSourceOf(raw.source),
    promotions: [str(row.promotion_1), str(row.promotion_2)],
    regularFromHistory: parseInferredRegular(raw.regular_from_history),
    regularMissing: missing,
  };
}

// -----------------------------------------------------------------------------
// Single-series rules
// -----------------------------------------------------------------------------

/**
 * regular_jump: the regular changed more than `jumpPct` against `previous`,
 * the last earlier day with a regular. Both directions.
 */
export function checkRegularJump(
  previous: PricePoint | null,
  point: PricePoint,
  jumpPct: number = REGULAR_JUMP_PCT,
): PriceFlag | null {
  const prev = comparableRegular(previous);
  const cur = comparableRegular(point);
  if (prev === null || cur === null || !previous) return null;
  const change = ((cur - prev) / prev) * 100;
  if (Math.abs(change) <= jumpPct) return null;
  return {
    rule: 'regular_jump',
    date: point.date,
    value: cur,
    reference: prev,
    changePct: pctChange(cur, prev),
    referenceDate: previous.date,
    detail: { direction: change > 0 ? 'up' : 'down', thresholdPct: jumpPct },
  };
}

/**
 * regular_drop_without_offer: the regular dropped more than `dropPct` against
 * `previous`, and the day shows no struck price, no offer price and no
 * promotion that explains it (an offer badge on the web does not, see
 * promotionExplainsDrop). A regular taken from history is
 * not a drop: it is the previous regular carried on.
 */
export function checkRegularDropWithoutOffer(
  previous: PricePoint | null,
  point: PricePoint,
  dropPct: number = REGULAR_DROP_PCT,
): PriceFlag | null {
  const prev = comparableRegular(previous);
  const cur = comparableRegular(point);
  if (prev === null || cur === null || !previous) return null;
  if (point.regularFromHistory) return null;
  const drop = ((prev - cur) / prev) * 100;
  if (drop <= dropPct) return null;
  // A card or loyalty price in Precio_c_Oferta_2 does not explain a lower shelf regular.
  const promo2 = point.promotions?.[1]?.trim();
  const secondary2 = !!promo2 && !isProductPromotion(promo2);
  if (finite(point.offer) || (finite(point.offer2) && !secondary2)) return null;
  if (promotionExplainsDrop(point)) return null;
  return {
    rule: 'regular_drop_without_offer',
    date: point.date,
    value: cur,
    reference: prev,
    changePct: pctChange(cur, prev),
    referenceDate: previous.date,
    detail: { thresholdPct: dropPct, source: point.source },
  };
}

/** Calendar days (UTC) from `a` to `b`, each an ISO instant or a `YYYY-MM-DD` day; null if unparseable. */
function daysBetween(a: string, b: string): number | null {
  const dayA = Date.parse(`${a.slice(0, 10)}T00:00:00Z`);
  const dayB = Date.parse(`${b.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(dayA) || !Number.isFinite(dayB)) return null;
  return Math.round((dayB - dayA) / 86_400_000);
}

/**
 * regular_inferred (decision 3): the row's regular is the last one known in
 * the chain (`value` is that regular, `referenceDate` the day it was read) or
 * there is none (`value` null). `reference` is the day's offer, the price the
 * source did show.
 */
export function checkRegularInferred(point: PricePoint): PriceFlag | null {
  const offer = finite(point.offer) ? point.offer : finite(point.lowest) ? point.lowest : null;
  const mark = point.regularFromHistory;
  if (mark) {
    const readOn = mark.scraped_at ? mark.scraped_at.slice(0, 10) : null;
    const regular = finite(point.regular) ? point.regular : mark.regular;
    return {
      rule: 'regular_inferred',
      date: point.date,
      value: regular,
      reference: offer,
      changePct: offer !== null && regular > 0 ? pctChange(offer, regular) : null,
      referenceDate: readOn,
      detail: {
        kind: 'from_history',
        reason: mark.reason ?? null,
        daysBack: mark.scraped_at ? daysBetween(mark.scraped_at, point.date) : null,
      },
    };
  }
  if (point.regularMissing) {
    return {
      rule: 'regular_inferred',
      date: point.date,
      value: null,
      reference: offer,
      changePct: null,
      referenceDate: null,
      detail: { kind: 'missing' },
    };
  }
  return null;
}

/** offer_not_below_regular: an offer price equal to or above the regular. */
export function checkOfferNotBelowRegular(point: PricePoint): PriceFlag | null {
  const regular = comparableRegular(point);
  if (regular === null) return null;
  const offers: Array<[number, 'offer' | 'offer2']> = [];
  if (finite(point.offer) && point.offer > 0) offers.push([point.offer, 'offer']);
  // Interest-free installments cost the selling price: not an inverted offer.
  const promo2 = point.promotions?.[1]?.trim();
  const installments2 = !!promo2 && isInstallmentsPromo({ description: promo2 });
  if (finite(point.offer2) && point.offer2 > 0 && !installments2) offers.push([point.offer2, 'offer2']);
  const hit = offers.find(([o]) => o >= regular - EPS);
  if (!hit) return null;
  return {
    rule: 'offer_not_below_regular',
    date: point.date,
    value: hit[0],
    reference: regular,
    changePct: pctChange(hit[0], regular),
    referenceDate: point.date,
    detail: { column: hit[1] === 'offer' ? 'Precio_c_Oferta_1' : 'Precio_c_Oferta_2' },
  };
}

/** Points sorted by day, one per day (the last one given wins). */
function normalizeSeries(points: readonly PricePoint[]): PricePoint[] {
  const byDate = new Map<string, PricePoint>();
  for (const p of points) if (p.date) byDate.set(p.date, p);
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/**
 * The single-series rules (all but far_from_peers) over one series, ordered by
 * day and then by {@link PRICE_RULE_IDS}. The comparison rules use the last
 * earlier day with a regular; days without stock or without a regular are
 * skipped, not compared.
 */
export function evaluateSeries(
  points: readonly PricePoint[],
  opts: Partial<PriceRuleOptions> = {},
): PriceFlag[] {
  const o: PriceRuleOptions = { ...DEFAULT_PRICE_RULE_OPTIONS, ...opts };
  const flags: PriceFlag[] = [];
  let previous: PricePoint | null = null;
  for (const point of normalizeSeries(points)) {
    const dayFlags = [
      checkRegularJump(previous, point, o.jumpPct),
      checkRegularDropWithoutOffer(previous, point, o.dropPct),
      checkRegularInferred(point),
      checkOfferNotBelowRegular(point),
    ];
    for (const f of dayFlags) if (f) flags.push(f);
    if (comparableRegular(point) !== null) previous = point;
  }
  return flags;
}

// -----------------------------------------------------------------------------
// Cross-chain rule
// -----------------------------------------------------------------------------

/**
 * Channel family of a chain: "SPM" (supermarkets) or "MAY" (wholesalers), from
 * `supermarkets.canal` ("SPM NACIONAL", "MAY REGIONAL"…). Same families as
 * `canalFamily` in priceAnomaly.ts, which this module cannot import (it opens
 * the database client).
 */
export function channelFamily(canal: string | null | undefined): string {
  const c = (canal ?? '').trim().toUpperCase();
  if (c.startsWith('SPM')) return 'SPM';
  if (c.startsWith('MAY')) return 'MAY';
  return c || 'OTHER';
}

/** The price far_from_peers compares: the regular, or the lowest price when there is none. */
export function peerPrice(point: PricePoint): number | null {
  if (!point.available) return null;
  const regular = comparableRegular(point);
  if (regular !== null) return regular;
  return finite(point.lowest) && point.lowest > 0 ? point.lowest : null;
}

function median(nums: number[]): number {
  if (nums.length === 0) return NaN;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * far_from_peers for one price: `peerPrices` are the other chains' prices of
 * the same product, channel family and day (one per chain). Null when there
 * are fewer than `minPeers` or the deviation is under the threshold.
 */
export function checkFarFromPeers(
  date: string,
  price: number,
  peerPrices: readonly number[],
  opts: Partial<Pick<PriceRuleOptions, 'peerDeviationPct' | 'minPeers'>> = {},
): PriceFlag | null {
  const threshold = opts.peerDeviationPct ?? PEER_DEVIATION_PCT;
  const minPeers = opts.minPeers ?? MIN_PEERS;
  const peers = peerPrices.filter((p) => finite(p) && p > 0);
  if (!(price > 0) || peers.length < minPeers) return null;
  const baseline = median(peers);
  if (!Number.isFinite(baseline) || baseline <= 0) return null;
  const deviation = ((price - baseline) / baseline) * 100;
  if (Math.abs(deviation) < threshold) return null;
  return {
    rule: 'far_from_peers',
    date,
    value: price,
    reference: round2(baseline),
    changePct: pctChange(price, baseline),
    referenceDate: date,
    detail: { peers: peers.length, thresholdPct: threshold },
  };
}

/** One chain's price of a product on a day, for {@link evaluatePeerDay}. */
export interface PeerObservation {
  /** Key of the series it belongs to. */
  key: string;
  supermarketId: string;
  /** `supermarkets.canal`. */
  canal: string | null;
  price: number;
}

/**
 * far_from_peers over the observations of ONE product on ONE day. Each
 * observation is compared with the other chains of its channel family; a
 * chain with several observations (zones) counts once, by its median.
 * Returns the flags by series key.
 */
export function evaluatePeerDay(
  date: string,
  observations: readonly PeerObservation[],
  opts: Partial<PriceRuleOptions> = {},
): Map<string, PriceFlag> {
  const o: PriceRuleOptions = { ...DEFAULT_PRICE_RULE_OPTIONS, ...opts };
  // family -> chain -> prices
  const byFamily = new Map<string, Map<string, number[]>>();
  for (const obs of observations) {
    if (!(obs.price > 0)) continue;
    const fam = channelFamily(obs.canal);
    let chains = byFamily.get(fam);
    if (!chains) byFamily.set(fam, (chains = new Map()));
    const arr = chains.get(obs.supermarketId) ?? [];
    arr.push(obs.price);
    chains.set(obs.supermarketId, arr);
  }

  const out = new Map<string, PriceFlag>();
  for (const obs of observations) {
    if (!(obs.price > 0)) continue;
    const chains = byFamily.get(channelFamily(obs.canal));
    if (!chains) continue;
    const peers: number[] = [];
    for (const [chain, prices] of chains) {
      if (chain !== obs.supermarketId) peers.push(median(prices));
    }
    const flag = checkFarFromPeers(date, obs.price, peers, o);
    if (flag) out.set(obs.key, flag);
  }
  return out;
}

// -----------------------------------------------------------------------------
// Many series
// -----------------------------------------------------------------------------

/** The series of one product (EAN) in one chain. */
export interface PriceSeries {
  /** Unique key, e.g. `${supermarketId}|${ean}`. */
  key: string;
  supermarketId: string;
  ean: string;
  /** `supermarkets.canal`, for far_from_peers. */
  canal: string | null;
  points: readonly PricePoint[];
}

/**
 * Every rule over a set of series (e.g. every product in every chain over a
 * window). far_from_peers compares series of the same EAN and day. Returns the
 * flags by series key, ordered by day and rule; series without flags are
 * absent.
 */
export function evaluateSeriesSet(
  series: readonly PriceSeries[],
  opts: Partial<PriceRuleOptions> = {},
): Map<string, PriceFlag[]> {
  const o: PriceRuleOptions = { ...DEFAULT_PRICE_RULE_OPTIONS, ...opts };
  const out = new Map<string, PriceFlag[]>();
  const push = (key: string, flag: PriceFlag) => {
    const arr = out.get(key);
    if (arr) arr.push(flag);
    else out.set(key, [flag]);
  };

  // ean|date -> observations
  const peerGroups = new Map<string, PeerObservation[]>();
  for (const s of series) {
    for (const f of evaluateSeries(s.points, o)) push(s.key, f);
    for (const p of normalizeSeries(s.points)) {
      const price = peerPrice(p);
      if (price === null) continue;
      const k = `${s.ean}|${p.date}`;
      const arr = peerGroups.get(k) ?? [];
      arr.push({ key: s.key, supermarketId: s.supermarketId, canal: s.canal, price });
      peerGroups.set(k, arr);
    }
  }

  for (const [k, observations] of peerGroups) {
    if (observations.length <= o.minPeers) continue; // nobody can have enough peers
    const date = k.slice(k.lastIndexOf('|') + 1);
    for (const [key, flag] of evaluatePeerDay(date, observations, o)) push(key, flag);
  }

  const order = new Map(PRICE_RULE_IDS.map((id, i) => [id, i]));
  for (const flags of out.values()) {
    flags.sort(
      (a, b) =>
        (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) ||
        (order.get(a.rule) ?? 0) - (order.get(b.rule) ?? 0),
    );
  }
  return out;
}

// -----------------------------------------------------------------------------
// Words
// -----------------------------------------------------------------------------

const money = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 2 });

function fmtPrice(n: number | null): string {
  return n === null ? '—' : `$${money.format(n)}`;
}

function fmtPct(n: number | null): string {
  if (n === null) return '';
  const sign = n > 0 ? '+' : n < 0 ? '−' : '';
  return `${sign}${money.format(Math.abs(n))} %`;
}

/** `YYYY-MM-DD` → `DD/MM`. */
function fmtDay(d: string | null): string {
  if (!d || d.length < 10) return '—';
  return `${d.slice(8, 10)}/${d.slice(5, 7)}`;
}

/** The reason in words (Spanish, for Telegram and the panel). */
export function describePriceFlag(flag: PriceFlag): string {
  switch (flag.rule) {
    case 'regular_jump':
      return `El regular pasó de ${fmtPrice(flag.reference)} (${fmtDay(flag.referenceDate)}) a ${fmtPrice(flag.value)} (${fmtPct(flag.changePct)}).`;
    case 'regular_drop_without_offer':
      return `El regular bajó de ${fmtPrice(flag.reference)} (${fmtDay(flag.referenceDate)}) a ${fmtPrice(flag.value)} (${fmtPct(flag.changePct)}) sin precio tachado, oferta ni promoción.`;
    case 'regular_inferred':
      if (flag.detail?.kind === 'missing') {
        return `La fuente mostró solo la oferta (${fmtPrice(flag.reference)}) y no hay un regular de los últimos 30 días: el regular va vacío.`;
      }
      return `La fuente mostró solo la oferta (${fmtPrice(flag.reference)}): el regular ${fmtPrice(flag.value)} es el del ${fmtDay(flag.referenceDate)}.`;
    case 'offer_not_below_regular':
      return `La oferta (${fmtPrice(flag.value)}) no es menor que el regular (${fmtPrice(flag.reference)}).`;
    case 'far_from_peers':
      return `El precio ${fmtPrice(flag.value)} está ${fmtPct(flag.changePct)} de la mediana de las otras cadenas del canal (${fmtPrice(flag.reference)}).`;
  }
}
