/**
 * Price history (#7) for the panel: `GET /v1/price-history`.
 *
 * The HTTP/DB layer. It reads what the client receives (`client_base`, every
 * source: web, flyer and in-store) one calendar day at a time, plus the
 * raw_data marks the view does not expose (the source, and decision 3's
 * regular_from_history / regular_missing), and hands them to
 * priceHistoryCompute.ts, which builds the series and runs the price rules.
 *
 * Dates are always bounded. `client_base` without dates goes past Postgres'
 * 8 s statement timeout, and even a whole month in one statement gets close
 * once the view grows; so every statement covers a single day. Each day query
 * also bounds `Fecha_Creacion` (= scraped_at) to a few days around it, which
 * lets Postgres use the scraped_at index of migration 045 while
 * `Fecha_Relevamiento` keeps the exact day. Without that index the queries
 * still work, scanning price_snapshots once per day.
 *
 * The thresholds of the rules are the monitoring's (monitor_settings,
 * editable from the panel, over the code defaults; src/monitor/settings.ts),
 * read on every request, so the screen marks what the monitoring marks.
 *
 * The evaluated window is cached for a few minutes, per window and
 * thresholds, so changing filters or pages does not read the database again
 * and a threshold changed from the panel applies on the next request.
 */

import { db, fetchAllPages, PG_PAGE_SIZE } from '../../shared/db.js';
import { logger } from '../../shared/logger.js';
import { DEFAULT_PRICE_RULE_OPTIONS, type PriceMarks, type PriceRuleOptions } from '../../shared/priceRules.js';
import { loadMonitorThresholds } from '../../monitor/settingsStore.js';
import { addUtcDays, clientBaseScrapedAtBounds } from './clientBaseWindow.js';
import { CLIENT_DATA_FLOOR_DATE, todayInBuenosAires } from './exportClientBase.js';
import {
  PRICE_HISTORY_VIEW_COLUMNS,
  PriceHistoryAccumulator,
  queryPriceHistory,
  type PriceHistoryFilters,
  type PriceHistoryIndex,
  type PriceHistoryPage,
  type ProductDim,
  type SupermarketDim,
} from './priceHistoryCompute.js';

export type {
  PriceHistoryFilters,
  PriceHistoryPage,
  PriceHistorySeries,
} from './priceHistoryCompute.js';

const log = logger.child({ component: 'price-history' });

/** Days the screen opens with (decision 6). */
export const PRICE_HISTORY_DEFAULT_DAYS = 30;
/** Longest window one request may ask for. */
export const PRICE_HISTORY_MAX_DAYS = 90;
/**
 * Days read before the window only as the "previous day" of its first days,
 * so a jump on the first day shown is still flagged.
 */
export const PRICE_HISTORY_CONTEXT_DAYS = 3;

/** Day reads in flight at once. */
const FETCH_CONCURRENCY = 6;

const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 4;

/** Rows whose raw_data says something the view does not: a flyer or a visit, or a decision 3 mark. */
const MARKS_FILTER =
  'raw_data->>source.in.(revista,revista-carry-forward,instore,instore-carry-forward),' +
  'raw_data->regular_from_history.not.is.null,' +
  'raw_data->>regular_missing.eq.true';

interface MarksRow {
  id: number | string;
  source: string | null;
  regular_from_history: unknown;
  regular_missing: string | null;
}

/** Run `fn` over `items` with at most `limit` in flight; preserves input order. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Every day from `from` to `to`, inclusive. */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addUtcDays(d, 1)) out.push(d);
  return out;
}

/** The window for `days` days ending on `to` (default: today in Buenos Aires). */
export function resolvePriceHistoryWindow(args: { days?: number | undefined; to?: string | undefined }): {
  from: string;
  to: string;
} {
  const days = Math.min(Math.max(args.days ?? PRICE_HISTORY_DEFAULT_DAYS, 1), PRICE_HISTORY_MAX_DAYS);
  const to = args.to ?? todayInBuenosAires();
  return { from: addUtcDays(to, -(days - 1)), to };
}

/** raw_data marks of one UTC day, by snapshot id. */
async function loadDayMarks(day: string): Promise<Array<[number, PriceMarks]>> {
  const rows = await fetchAllPages<MarksRow>((from, to) =>
    db
      .from('price_snapshots')
      .select(
        'id, source:raw_data->>source, regular_from_history:raw_data->regular_from_history, regular_missing:raw_data->>regular_missing',
      )
      .gte('scraped_at', `${day}T00:00:00Z`)
      .lt('scraped_at', `${addUtcDays(day, 1)}T00:00:00Z`)
      .or(MARKS_FILTER)
      .order('id', { ascending: true })
      .range(from, to),
  );
  return rows.map((r) => [
    Number(r.id),
    { source: r.source, regular_from_history: r.regular_from_history, regular_missing: r.regular_missing },
  ]);
}

/**
 * client_base rows of one day, paged by ID (keyset, not offset: the view's
 * price columns read raw_data on every row, and an offset page computes all
 * the rows before it again).
 */
async function loadDayRows(day: string, onPage: (rows: Record<string, unknown>[]) => void): Promise<number> {
  let count = 0;
  let after: number | null = null;
  for (;;) {
    const bounds = clientBaseScrapedAtBounds(day, day);
    let query = db
      .from('client_base')
      .select(PRICE_HISTORY_VIEW_COLUMNS.join(','))
      .eq('Fecha_Relevamiento', day)
      // Index hint: the exact day is Fecha_Relevamiento; this range only lets
      // Postgres reach the rows through scraped_at (migration 045).
      .gte('Fecha_Creacion', bounds.gte)
      .lt('Fecha_Creacion', bounds.lt);
    if (after !== null) query = query.gt('ID', after);
    const { data, error } = await query.order('ID', { ascending: true }).limit(PG_PAGE_SIZE);
    if (error) throw error;
    const rows = (data ?? []) as unknown as Record<string, unknown>[];
    count += rows.length;
    onPage(rows);
    if (rows.length < PG_PAGE_SIZE) return count;
    after = Number(rows[rows.length - 1]!['ID']);
  }
}

async function loadDimensions(): Promise<{ supermarkets: SupermarketDim[]; products: ProductDim[] }> {
  const [supermarkets, products] = await Promise.all([
    fetchAllPages<SupermarketDim>((from, to) =>
      db
        .from('supermarkets')
        .select('id, name, cadena_display_name, canal')
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllPages<ProductDim>((from, to) =>
      db
        .from('products')
        .select('id, ean, name, brand, category')
        .order('id', { ascending: true })
        .range(from, to),
    ),
  ]);
  return { supermarkets, products };
}

/** Read the window (plus its context days) and evaluate every series. */
export async function computePriceHistoryIndex(
  window: { from: string; to: string },
  opts: Partial<PriceRuleOptions> = {},
): Promise<PriceHistoryIndex> {
  const started = Date.now();
  const firstDay = addUtcDays(window.from, -PRICE_HISTORY_CONTEXT_DAYS);
  const days = daysBetween(firstDay < CLIENT_DATA_FLOOR_DATE ? CLIENT_DATA_FLOOR_DATE : firstDay, window.to);

  const [dims, marksByDay] = await Promise.all([
    loadDimensions(),
    mapWithConcurrency(days, FETCH_CONCURRENCY, loadDayMarks),
  ]);
  const marks = new Map<number, PriceMarks>();
  for (const day of marksByDay) for (const [id, m] of day) marks.set(id, m);

  const acc = new PriceHistoryAccumulator(dims);
  const counts = await mapWithConcurrency(days, FETCH_CONCURRENCY, (day) =>
    loadDayRows(day, (rows) => {
      for (const row of rows) acc.add(row, marks.get(Number(row['ID'])));
    }),
  );

  const index = acc.build(window, opts);
  log.info(
    {
      from: window.from,
      to: window.to,
      daysRead: days.length,
      rows: counts.reduce((a, b) => a + b, 0),
      marks: marks.size,
      series: index.series.length,
      ms: Date.now() - started,
    },
    'price history window evaluated',
  );
  return index;
}

const cache = new Map<string, { at: number; value: PriceHistoryIndex }>();
const inflight = new Map<string, Promise<PriceHistoryIndex>>();

/**
 * The evaluated window with these thresholds, cached for {@link CACHE_TTL_MS};
 * concurrent callers share one read.
 */
export async function getPriceHistoryIndex(
  window: { from: string; to: string },
  options: PriceRuleOptions = DEFAULT_PRICE_RULE_OPTIONS,
): Promise<PriceHistoryIndex> {
  const key = `${window.from}|${window.to}|${JSON.stringify(options)}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  const pending = inflight.get(key);
  if (pending) return pending;

  const promise = computePriceHistoryIndex(window, options)
    .then((value) => {
      cache.set(key, { at: Date.now(), value });
      for (const [k, v] of cache) {
        if (Date.now() - v.at >= CACHE_TTL_MS) cache.delete(k);
      }
      while (cache.size > CACHE_MAX_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      return value;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

/** Drop the cached windows (tests, or after a publish). */
export function clearPriceHistoryCache(): void {
  cache.clear();
}

/** One page of the price history. */
export async function buildPriceHistory(
  args: { days?: number | undefined; to?: string | undefined } & PriceHistoryFilters,
): Promise<PriceHistoryPage> {
  const window = resolvePriceHistoryWindow(args);
  const { thresholds } = await loadMonitorThresholds();
  const index = await getPriceHistoryIndex(window, thresholds.prices);
  return queryPriceHistory(index, args);
}
