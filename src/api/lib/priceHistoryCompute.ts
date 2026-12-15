/**
 * Price history (#7): series assembly, rules and filtering. Pure, no I/O.
 *
 * The loader (priceHistory.ts) feeds `client_base` rows, day by day, into a
 * {@link PriceHistoryAccumulator}; this module groups them into one series per
 * product (EAN), chain and zone, runs the price rules of
 * src/shared/priceRules.ts over every series, and answers filtered, paginated
 * queries over the result.
 *
 * The zone is part of the series, as it is of the client's row (product,
 * chain, day and zone): an in-store visit in Moreno is another market than the
 * chain's web price, and comparing them day to day would mark a jump on every
 * visit.
 *
 * One point per series and day. When the client got more than one row that
 * day (several mappings of the product), the point is the in-store row if
 * there is one (decision 4), else the latest row (highest ID); `rows` says how
 * many there were.
 */

import {
  DEFAULT_PRICE_RULE_OPTIONS,
  PRICE_RULE_IDS,
  PRICE_RULE_LABELS,
  PRICE_RULES_VERSION,
  describePriceFlag,
  evaluateSeriesSet,
  pricePointFromClientRow,
  type PriceFlag,
  type PriceMarks,
  type PricePoint,
  type PriceRuleId,
  type PriceRuleOptions,
  type PriceSeries,
  type PriceSource,
} from '../../shared/priceRules.js';
import { cadenaLabel } from './clientBaseWindow.js';

/**
 * `client_base` columns the history reads. Channel, category and brand come
 * from the supermarkets and products tables instead (same values, fewer bytes).
 */
export const PRICE_HISTORY_VIEW_COLUMNS = [
  'ID',
  'Fecha_Relevamiento',
  'Zona',
  'Cadena',
  'EAN',
  'Estado',
  'Precio_Regular',
  'Precio_c_Oferta_1',
  'Precio_c_Oferta_2',
  'Promocion_1',
  'Promocion_2',
  'Precio_MasBajo',
  'URL',
] as const;

export interface SupermarketDim {
  id: string;
  name: string;
  cadena_display_name: string | null;
  canal: string | null;
}

export interface ProductDim {
  id: string;
  ean: string | null;
  name: string;
  brand: string | null;
  category: string | null;
}

/** One day of a series as the API returns it. */
export interface PriceHistoryPoint {
  date: string;
  estado: string | null;
  regular: number | null;
  offer: number | null;
  offer2: number | null;
  lowest: number | null;
  promotion_1: string | null;
  promotion_2: string | null;
  source: PriceSource;
  zone: string | null;
  /** The regular is the last one known (raw_data.regular_from_history). */
  regular_from_history: boolean;
  /** The source showed only the offer and no regular was known (raw_data.regular_missing). */
  regular_missing: boolean;
  /** Client rows that day for this product and chain (1 unless the view repeated it). */
  rows: number;
}

/** A {@link PriceFlag} for the API, with the reason in words. */
export interface PriceHistoryFlag {
  rule: PriceRuleId;
  date: string;
  value: number | null;
  reference: number | null;
  change_pct: number | null;
  reference_date: string | null;
  detail: Record<string, string | number | boolean | null>;
  message: string;
}

export interface PriceHistorySeries {
  /** `${supermarket_id}|${ean}|${zone}`. */
  key: string;
  supermarket_id: string;
  cadena: string;
  canal: string | null;
  /** Zona of the client's rows: the chain's, or the in-store visit's. */
  zone: string | null;
  ean: string;
  product_id: string | null;
  product_name: string;
  category: string | null;
  brand: string | null;
  /** URL of the latest row. */
  url: string | null;
  /** Sources seen in the window. */
  sources: PriceSource[];
  /** Days in the window, ascending. */
  points: PriceHistoryPoint[];
  /** Flags in the window, by day and rule. */
  flags: PriceHistoryFlag[];
  last_flag_date: string | null;
}

/** Every series of a window, evaluated. What the loader caches. */
export interface PriceHistoryIndex {
  from: string;
  to: string;
  series: PriceHistorySeries[];
  options: PriceRuleOptions;
}

interface DayPick {
  id: number;
  instore: boolean;
  rows: number;
  point: PricePoint;
  out: PriceHistoryPoint;
  url: string | null;
}

interface SeriesAcc {
  key: string;
  supermarketId: string;
  cadena: string;
  canal: string | null;
  zone: string | null;
  ean: string;
  category: string | null;
  brand: string | null;
  days: Map<string, DayPick>;
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function text(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Collects client_base rows into series. Feed it with {@link add}, then {@link build}. */
export class PriceHistoryAccumulator {
  private readonly bySupermarketLabel = new Map<string, SupermarketDim>();
  private readonly productByEan = new Map<string, ProductDim>();
  private readonly series = new Map<string, SeriesAcc>();

  constructor(dims: { supermarkets: readonly SupermarketDim[]; products: readonly ProductDim[] }) {
    for (const s of dims.supermarkets) {
      this.bySupermarketLabel.set(cadenaLabel(s.name, s.cadena_display_name), s);
    }
    for (const p of dims.products) {
      const ean = (p.ean ?? '').trim();
      if (ean) this.productByEan.set(ean, p);
    }
  }

  /** One `client_base` row and its raw_data marks (if it has any). */
  add(row: Record<string, unknown>, marks: PriceMarks | null | undefined): void {
    const ean = String(row['EAN'] ?? '').trim();
    const cadena = String(row['Cadena'] ?? '').trim();
    const id = num(row['ID']);
    if (!ean || !cadena || id === null) return;

    const point = pricePointFromClientRow(row, marks);
    if (!point.date) return;

    const sm = this.bySupermarketLabel.get(cadena);
    const supermarketId = sm?.id ?? cadena.toLowerCase();
    const zone = text(row['Zona']);
    const key = `${supermarketId}|${ean}|${zone ?? ''}`;
    let acc = this.series.get(key);
    if (!acc) {
      const product = this.productByEan.get(ean);
      acc = {
        key,
        supermarketId,
        cadena,
        canal: sm?.canal ?? text(row['Canal']),
        zone,
        ean,
        category: product?.category ?? text(row['Categoria']),
        brand: product?.brand ?? text(row['Marca']),
        days: new Map(),
      };
      this.series.set(key, acc);
    }

    const instore = point.source === 'instore';
    const current = acc.days.get(point.date);
    const rows = (current?.rows ?? 0) + 1;
    if (current) {
      const wins = (instore && !current.instore) || (instore === current.instore && id > current.id);
      if (!wins) {
        current.rows = rows;
        return;
      }
    }
    acc.days.set(point.date, {
      id,
      instore,
      rows,
      point,
      url: text(row['URL']),
      out: {
        date: point.date,
        estado: text(row['Estado']),
        regular: point.regular,
        offer: point.offer,
        offer2: point.offer2 ?? null,
        lowest: point.lowest,
        promotion_1: text(row['Promocion_1']),
        promotion_2: text(row['Promocion_2']),
        source: point.source,
        zone,
        regular_from_history: point.regularFromHistory != null,
        regular_missing: point.regularMissing === true,
        rows,
      },
    });
  }

  /**
   * Run the rules over every series and keep the days in `[from, to]`. Rows
   * before `from` only serve as the previous day of the first ones.
   */
  build(window: { from: string; to: string }, opts: Partial<PriceRuleOptions> = {}): PriceHistoryIndex {
    const options: PriceRuleOptions = { ...DEFAULT_PRICE_RULE_OPTIONS, ...opts };
    const accs = [...this.series.values()];
    const forRules: PriceSeries[] = accs.map((a) => ({
      key: a.key,
      supermarketId: a.supermarketId,
      ean: a.ean,
      canal: a.canal,
      points: [...a.days.values()].map((d) => d.point),
    }));
    const flagsByKey = evaluateSeriesSet(forRules, options);

    const series: PriceHistorySeries[] = [];
    for (const a of accs) {
      const days = [...a.days.values()]
        .filter((d) => d.out.date >= window.from && d.out.date <= window.to)
        .sort((x, y) => cmp(x.out.date, y.out.date));
      if (days.length === 0) continue;
      for (const d of days) d.out.rows = d.rows;

      const flags = (flagsByKey.get(a.key) ?? [])
        .filter((f) => f.date >= window.from && f.date <= window.to)
        .map(toApiFlag);
      const product = this.productByEan.get(a.ean);
      const latest = days[days.length - 1]!;
      series.push({
        key: a.key,
        supermarket_id: a.supermarketId,
        cadena: a.cadena,
        canal: a.canal,
        zone: a.zone,
        ean: a.ean,
        product_id: product?.id ?? null,
        product_name: product?.name ?? a.ean,
        category: a.category,
        brand: a.brand,
        url: latest.url,
        sources: [...new Set(days.map((d) => d.out.source))].sort(),
        points: days.map((d) => d.out),
        flags,
        last_flag_date: flags.length > 0 ? flags[flags.length - 1]!.date : null,
      });
    }
    return { from: window.from, to: window.to, series, options };
  }
}

function toApiFlag(f: PriceFlag): PriceHistoryFlag {
  return {
    rule: f.rule,
    date: f.date,
    value: f.value,
    reference: f.reference,
    change_pct: f.changePct,
    reference_date: f.referenceDate,
    detail: { ...(f.detail ?? {}) },
    message: describePriceFlag(f),
  };
}

// -----------------------------------------------------------------------------
// Queries over an index
// -----------------------------------------------------------------------------

export interface PriceHistoryFilters {
  /** Chain ids (`supermarkets.id`). */
  supermarkets?: string[] | undefined;
  category?: string | undefined;
  source?: PriceSource | undefined;
  /** Words that must all appear in the product name, brand or EAN (case and accents ignored). */
  search?: string | undefined;
  ean?: string | undefined;
  /** Master product id (`products.id`), for links from other screens. */
  productId?: string | undefined;
  /** Only series with at least one flag in the window. */
  flagged?: boolean | undefined;
  /** Only series flagged by this rule. */
  rule?: PriceRuleId | undefined;
  page: number;
  limit: number;
}

export interface PriceHistoryFacets {
  supermarkets: Array<{ id: string; cadena: string; canal: string | null; series: number }>;
  categories: Array<{ name: string; series: number }>;
}

export interface PriceHistorySummary {
  /** Series matching the filters, before `flagged` and `rule`. */
  series: number;
  /** Of those, series with at least one flag. */
  flagged_series: number;
  /** Of those, series with at least one flag of each rule. */
  by_rule: Record<PriceRuleId, number>;
}

export interface PriceHistoryPage {
  data: PriceHistorySeries[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
  window: { from: string; to: string; days: number };
  rules: {
    version: number;
    options: PriceRuleOptions;
    labels: Record<PriceRuleId, string>;
  };
  summary: PriceHistorySummary;
  facets: PriceHistoryFacets;
}

function fold(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function dayCount(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

/** Facets over every series of the window, so the filter lists do not shrink as filters apply. */
export function priceHistoryFacets(index: PriceHistoryIndex): PriceHistoryFacets {
  const chains = new Map<string, { id: string; cadena: string; canal: string | null; series: number }>();
  const categories = new Map<string, number>();
  for (const s of index.series) {
    const c = chains.get(s.supermarket_id);
    if (c) c.series += 1;
    else chains.set(s.supermarket_id, { id: s.supermarket_id, cadena: s.cadena, canal: s.canal, series: 1 });
    if (s.category) categories.set(s.category, (categories.get(s.category) ?? 0) + 1);
  }
  return {
    supermarkets: [...chains.values()].sort((a, b) => cmp(a.cadena, b.cadena)),
    categories: [...categories.entries()]
      .map(([name, series]) => ({ name, series }))
      .sort((a, b) => cmp(a.name, b.name)),
  };
}

/**
 * Filter, sort and page an index. Flagged series come first, the most recent
 * flag first; then by product and chain.
 */
export function queryPriceHistory(index: PriceHistoryIndex, f: PriceHistoryFilters): PriceHistoryPage {
  const chains = f.supermarkets && f.supermarkets.length > 0
    ? new Set(f.supermarkets.map((s) => s.trim().toLowerCase()))
    : null;
  const category = f.category ? fold(f.category.trim()) : null;
  const words = f.search ? fold(f.search).split(/\s+/).filter(Boolean) : [];
  const ean = f.ean?.trim() || null;

  const matching = index.series.filter((s) => {
    if (chains && !chains.has(s.supermarket_id.toLowerCase())) return false;
    if (category && fold(s.category ?? '') !== category) return false;
    if (f.source && !s.sources.includes(f.source)) return false;
    if (ean && s.ean !== ean) return false;
    if (f.productId && s.product_id !== f.productId) return false;
    if (words.length > 0) {
      const haystack = fold(`${s.product_name} ${s.brand ?? ''} ${s.ean}`);
      if (!words.every((w) => haystack.includes(w))) return false;
    }
    return true;
  });

  const byRule = Object.fromEntries(PRICE_RULE_IDS.map((r) => [r, 0])) as Record<PriceRuleId, number>;
  let flaggedSeries = 0;
  for (const s of matching) {
    if (s.flags.length === 0) continue;
    flaggedSeries += 1;
    for (const rule of new Set(s.flags.map((fl) => fl.rule))) byRule[rule] += 1;
  }

  const selected = matching.filter((s) => {
    if (f.flagged && s.flags.length === 0) return false;
    if (f.rule && !s.flags.some((fl) => fl.rule === f.rule)) return false;
    return true;
  });

  selected.sort((a, b) => {
    const fa = a.last_flag_date;
    const fb = b.last_flag_date;
    if (fa && !fb) return -1;
    if (!fa && fb) return 1;
    if (fa && fb && fa !== fb) return fa > fb ? -1 : 1;
    return (
      a.product_name.localeCompare(b.product_name, 'es') ||
      cmp(a.cadena, b.cadena) ||
      cmp(a.zone ?? '', b.zone ?? '')
    );
  });

  const total = selected.length;
  const offset = (f.page - 1) * f.limit;
  return {
    data: selected.slice(offset, offset + f.limit),
    pagination: {
      page: f.page,
      limit: f.limit,
      total,
      totalPages: f.limit > 0 ? Math.max(1, Math.ceil(total / f.limit)) : 1,
    },
    window: { from: index.from, to: index.to, days: dayCount(index.from, index.to) },
    rules: {
      version: PRICE_RULES_VERSION,
      options: index.options,
      labels: { ...PRICE_RULE_LABELS },
    },
    summary: { series: matching.length, flagged_series: flaggedSeries, by_rule: byRule },
    facets: priceHistoryFacets(index),
  };
}
