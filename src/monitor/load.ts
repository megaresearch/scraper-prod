/**
 * Loads one day of data for the monitoring rules (rules.ts).
 *
 * The rules judge what the client receives, so the day's rows come from the
 * client view itself and follow its rules: the visible rows of
 * `client_base_all` (the rows of `client_base`, migration 055) with their
 * `Fuente`, since the client gets one row per product, chain, day, zone and
 * source (plan 3), and the listado filter:
 *
 *   - live passes (finalize, summary) read `client_base_all_preview` for the
 *     day, which includes the run that is not published yet, and drop its
 *     pending in-store entries (they have no snapshot: the client does not get
 *     them until they are approved);
 *   - historical passes (backfill) read `client_base_all`, what the client got.
 *
 * The previous `historyDays` always come from `client_base_all`, one query per day.
 * Each day is filtered by `Fecha_Relevamiento` and also bounded on
 * `Fecha_Creacion` (`= scraped_at`): the date cast cannot use an index, and
 * without that bound the view scans `price_snapshots` and hits the statement
 * timeout. Rules that look at a product's previous days in a chain use them
 * through MonitorContext.seriesFor.
 *
 * The day's raw snapshots (`price_snapshots`) add what the view does not show:
 * the raw_data flags (regular from history, unparsed offers, anomaly cleanup)
 * and the rows the view drops (products off the listado).
 */

import { db, fetchAllPages, fetchInChunks } from '../shared/db.js';
import { getCatalogEans } from '../shared/catalog.js';
import { loadPromoObservations } from '../shared/promoHealthQuery.js';
import type { TaxonomyEntry } from '../shared/taxonomy.js';
import { MONITOR_THRESHOLDS, type MonitorThresholds } from './thresholds.js';
import type {
  ChainInfo,
  ClientRow,
  ClientStatus,
  JobOutcome,
  MappingInfo,
  MonitorInput,
  MonitorPhase,
  PromoProviderInfo,
  RawRow,
  RunInfo,
} from './types.js';

export type LoadMode = 'live' | 'historical';

/** Reused across days by the backfill, so each day of the view is read once. */
export interface LoaderCache {
  static?: StaticData;
  mappings?: MappingInfo[];
  views: Map<string, ClientRow[]>;
}

export function newLoaderCache(): LoaderCache {
  return { views: new Map() };
}

interface StaticData {
  chains: ChainInfo[];
  chainByLabel: Map<string, string>;
  productIdByEan: Map<string, string>;
  catalog: Map<string, TaxonomyEntry>;
}

const VIEW_COLUMNS =
  'ID, Fecha_Relevamiento, Canal, Cadena, Zona, Fuente, Categoria, Marca, Formato, EAN, Desc_Sku_Sitio, Estado, Precio_Regular, Precio_c_Oferta_1, Precio_c_Oferta_2, Promocion_1, Promocion_2, Precio_MasBajo';

/** The client views with Fuente; the rows the client gets are the visible ones. */
type ClientView = 'client_base_all' | 'client_base_all_preview';

const RAW_COLUMNS =
  'id, supermarket_product_id, scrape_run_id, status, price, source:raw_data->>source, rfh:raw_data->regular_from_history, rm:raw_data->regular_missing, uo:raw_data->unparsed_offer, suspect:raw_data->priceSuspect, supermarket_products:supermarket_product_id ( supermarket_id, product_id, is_active, external_id, products:product_id ( ean, name ) )';

const STATUS_BY_ESTADO: Record<string, ClientStatus> = {
  Disponible: 'ok',
  'Sin stock': 'out_of_stock',
  'No encontrado': 'not_found',
  Discontinuado: 'delisted',
  'En stock sin precio': 'no_price',
};

function num(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function str(value: unknown): string | null {
  if (value == null) return null;
  const s = String(value).trim();
  return s === '' ? null : s;
}

function firstJoin<T>(value: T | T[] | null | undefined): T | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function addDays(day: string, delta: number): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function dayBounds(day: string): { start: string; end: string } {
  return { start: `${day}T00:00:00.000Z`, end: `${addDays(day, 1)}T00:00:00.000Z` };
}

// =============================================================================
// Static data: chains, products, the listado
// =============================================================================

async function loadStatic(): Promise<StaticData> {
  const { data: sms, error } = await db
    .from('supermarkets')
    .select('id, name, cadena_display_name, canal, is_active');
  if (error) throw error;
  const chains: ChainInfo[] = (sms ?? []).map((s) => ({
    id: s.id as string,
    name: s.name as string,
    label: (s.cadena_display_name as string | null) ?? String(s.name).toUpperCase(),
    canal: ((s.canal as string | null) ?? '').trim(),
    isActive: s.is_active === true,
  }));
  const chainByLabel = new Map(chains.map((c) => [c.label, c.id]));

  const products = await fetchAllPages<{ id: string; ean: string | null }>((from, to) =>
    db.from('products').select('id, ean').not('ean', 'is', null).order('id').range(from, to),
  );
  const productIdByEan = new Map<string, string>();
  for (const p of products) if (p.ean) productIdByEan.set(p.ean, p.id);

  const catalog = new Map(await getCatalogEans());
  return { chains, chainByLabel, productIdByEan, catalog };
}

// =============================================================================
// The client view, one day at a time
// =============================================================================

function toClientRow(r: Record<string, unknown>, st: StaticData): ClientRow {
  const label = String(r.Cadena ?? '');
  const ean = String(r.EAN ?? '');
  return {
    id: Number(r.ID),
    day: String(r.Fecha_Relevamiento).slice(0, 10),
    supermarketId: st.chainByLabel.get(label) ?? label.toLowerCase(),
    canal: String(r.Canal ?? ''),
    zone: str(r.Zona),
    fuente: String(r.Fuente ?? ''),
    ean,
    productId: st.productIdByEan.get(ean) ?? null,
    brand: str(r.Marca),
    category: str(r.Categoria),
    format: str(r.Formato),
    siteName: str(r.Desc_Sku_Sitio),
    status: STATUS_BY_ESTADO[String(r.Estado ?? '')] ?? 'other',
    regular: num(r.Precio_Regular),
    offer1: num(r.Precio_c_Oferta_1),
    offer2: num(r.Precio_c_Oferta_2),
    lowest: num(r.Precio_MasBajo),
    promo1: str(r.Promocion_1),
    promo2: str(r.Promocion_2),
  };
}

async function loadViewDay(
  view: ClientView,
  day: string,
  st: StaticData,
  cache?: LoaderCache,
): Promise<ClientRow[]> {
  const key = `${view}|${day}`;
  const cached = cache?.views.get(key);
  if (cached) return cached;
  // Fecha_Relevamiento is scraped_at::date and cannot use an index. The
  // Fecha_Creacion window is the same pad price-history uses, so Postgres
  // can reach the day through scraped_at; the exact day stays on the date.
  const rows = await fetchAllPages<Record<string, unknown>>((from, to) =>
    db
      .from(view)
      .select(VIEW_COLUMNS)
      .eq('visible', true)
      .eq('Fecha_Relevamiento', day)
      .gte('Fecha_Creacion', `${addDays(day, -1)}T00:00:00.000Z`)
      .lt('Fecha_Creacion', `${addDays(day, 2)}T00:00:00.000Z`)
      .order('ID')
      .range(from, to),
  );
  const out = rows.map((r) => toClientRow(r, st));
  cache?.views.set(key, out);
  return out;
}

// =============================================================================
// Raw snapshots of the day
// =============================================================================

interface RawDbRow {
  id: number;
  supermarket_product_id: string;
  scrape_run_id: string | null;
  status: string;
  price: number | string | null;
  source: string | null;
  rfh: unknown;
  rm: unknown;
  uo: unknown;
  suspect: unknown;
  supermarket_products:
    | {
        supermarket_id: string;
        product_id: string;
        is_active: boolean;
        external_id: string;
        products: { ean: string | null; name: string | null } | { ean: string | null; name: string | null }[] | null;
      }
    | Array<{
        supermarket_id: string;
        product_id: string;
        is_active: boolean;
        external_id: string;
        products: { ean: string | null; name: string | null } | { ean: string | null; name: string | null }[] | null;
      }>
    | null;
}

interface RawWithFlags extends RawRow {
  regularFromHistory: { regular: number; scraped_at: string; reason: string } | null;
  regularMissing: boolean;
}

async function loadRawDay(day: string): Promise<RawWithFlags[]> {
  const { start, end } = dayBounds(day);
  const rows = await fetchAllPages<RawDbRow>((from, to) =>
    db
      .from('price_snapshots')
      .select(RAW_COLUMNS)
      .gte('scraped_at', start)
      .lt('scraped_at', end)
      .order('id', { ascending: true })
      .range(from, to),
  );
  const out: RawWithFlags[] = [];
  for (const r of rows) {
    const mapping = firstJoin(r.supermarket_products);
    if (!mapping) continue;
    const product = firstJoin(mapping.products);
    const suspect = isRecord(r.suspect) ? r.suspect : null;
    const uo = isRecord(r.uo) ? r.uo : null;
    const rfh = isRecord(r.rfh) ? r.rfh : null;
    out.push({
      id: Number(r.id),
      supermarketProductId: r.supermarket_product_id,
      supermarketId: mapping.supermarket_id,
      productId: mapping.product_id,
      ean: product?.ean ?? null,
      productName: product?.name ?? null,
      externalId: mapping.external_id,
      mappingActive: mapping.is_active,
      runId: r.scrape_run_id,
      status: r.status,
      price: num(r.price),
      source: r.source,
      suspect: suspect
        ? {
            original: num(suspect.original) ?? 0,
            baseline: num(suspect.baseline) ?? 0,
            ratio: num(suspect.ratio) ?? 0,
            source: String(suspect.source ?? ''),
          }
        : null,
      unparsedOffer: uo ? { kind: String(uo.kind ?? ''), detail: String(uo.detail ?? '') } : null,
      regularFromHistory:
        rfh && num(rfh.regular) !== null
          ? {
              regular: num(rfh.regular)!,
              scraped_at: String(rfh.scraped_at ?? ''),
              reason: String(rfh.reason ?? ''),
            }
          : null,
      regularMissing: r.rm === true || r.rm === 'true',
    });
  }
  return out;
}

// =============================================================================
// Runs, job outcomes, mappings, providers
// =============================================================================

/** Runs started on the day (UTC), oldest first. */
export async function loadDayRuns(day: string): Promise<RunInfo[]> {
  const { start, end } = dayBounds(day);
  const { data, error } = await db
    .from('scrape_runs')
    .select('id, started_at, status, review_status, metadata')
    .gte('started_at', start)
    .lt('started_at', end)
    .order('started_at', { ascending: true });
  if (error) throw error;
  return (data ?? []).map((r) => ({
    id: r.id as string,
    startedAt: r.started_at as string,
    status: r.status as string,
    reviewStatus: r.review_status as string,
    isRecovery: isRecord(r.metadata) && r.metadata.recovery === true,
  }));
}

async function loadReviewStatuses(runIds: string[]): Promise<Map<string, string>> {
  const rows = await fetchInChunks<{ id: string; review_status: string }>(runIds, (chunk) =>
    db.from('scrape_runs').select('id, review_status').in('id', chunk),
  );
  return new Map(rows.map((r) => [r.id, r.review_status]));
}

async function loadJobOutcomes(runIds: string[]): Promise<Map<string, JobOutcome>> {
  const out = new Map<string, JobOutcome & { at: string; attempt: number }>();
  if (runIds.length === 0) return out;
  const rows = await fetchAllPages<{
    supermarket_product_id: string;
    attempt: number;
    status: string;
    error_type: string | null;
    started_at: string;
  }>((from, to) =>
    db
      .from('job_executions')
      .select('supermarket_product_id, attempt, status, error_type, started_at')
      .in('scrape_run_id', runIds)
      .order('id', { ascending: true })
      .range(from, to),
  );
  for (const r of rows) {
    const prev = out.get(r.supermarket_product_id);
    if (prev && prev.at > r.started_at) continue;
    out.set(r.supermarket_product_id, {
      status: r.status,
      errorType: r.error_type,
      at: r.started_at,
      attempt: r.attempt,
    });
  }
  return out;
}

async function loadActiveMappings(chains: ChainInfo[]): Promise<MappingInfo[]> {
  const active = new Set(chains.filter((c) => c.isActive).map((c) => c.id));
  const rows = await fetchAllPages<{
    id: string;
    supermarket_id: string;
    product_id: string;
    external_id: string;
    external_url: string | null;
    created_at: string;
  }>((from, to) =>
    db
      .from('supermarket_products')
      .select('id, supermarket_id, product_id, external_id, external_url, created_at')
      .eq('is_active', true)
      .order('id', { ascending: true })
      .range(from, to),
  );
  return rows
    .filter((r) => active.has(r.supermarket_id))
    .map((r) => ({
      id: r.id,
      supermarketId: r.supermarket_id,
      productId: r.product_id,
      externalId: r.external_id,
      externalUrl: r.external_url,
      createdAt: r.created_at,
    }));
}

async function loadPromoProviders(): Promise<PromoProviderInfo[]> {
  const { data, error } = await db
    .from('promo_providers')
    .select('id, name, last_run_at')
    .eq('active', true);
  if (error) throw error;
  const out: PromoProviderInfo[] = [];
  for (const p of data ?? []) {
    const id = p.id as string;
    const total = await db
      .from('promotions')
      .select('id', { count: 'exact', head: true })
      .eq('provider_id', id);
    if (total.error) throw total.error;
    const active = await db
      .from('promotions')
      .select('id', { count: 'exact', head: true })
      .eq('provider_id', id)
      .eq('is_active', true);
    if (active.error) throw active.error;
    out.push({
      id,
      name: (p.name as string | null) ?? id,
      lastRunAt: (p.last_run_at as string | null) ?? null,
      totalPromotions: total.count ?? 0,
      activePromotions: active.count ?? 0,
    });
  }
  return out;
}

// =============================================================================
// Entry point
// =============================================================================

export interface LoadArgs {
  day: string;
  mode: LoadMode;
  phase: MonitorPhase;
  thresholds?: MonitorThresholds;
  cache?: LoaderCache;
}

/** Build the MonitorInput of one day. */
export async function loadMonitorInput(args: LoadArgs): Promise<MonitorInput> {
  const thresholds = args.thresholds ?? MONITOR_THRESHOLDS;
  const cache = args.cache;
  const st = cache?.static ?? (await loadStatic());
  if (cache) cache.static = st;

  // Raw snapshots of the day. Historically, only what the client got:
  // run-less rows and published runs.
  let raw = await loadRawDay(args.day);
  const runIds = [...new Set(raw.map((r) => r.runId).filter((id): id is string => id !== null))];
  const reviewByRun = await loadReviewStatuses(runIds);
  if (args.mode === 'historical') {
    raw = raw.filter((r) => r.runId === null || reviewByRun.get(r.runId) === 'published');
  }
  const rawById = new Map(raw.map((r) => [r.id, r]));

  // Client rows of the day, with the raw facts attached.
  const view: ClientView = args.mode === 'live' ? 'client_base_all_preview' : 'client_base_all';
  const viewRows = await loadViewDay(view, args.day, st, args.mode === 'historical' ? cache : undefined);
  const rows: ClientRow[] = [];
  for (const row of viewRows) {
    const r = rawById.get(row.id);
    // Preview-only rows (pending in-store entries) have no snapshot yet.
    if (!r) {
      if (args.mode === 'live') continue;
      rows.push(row);
      continue;
    }
    rows.push({
      ...row,
      raw: {
        supermarketProductId: r.supermarketProductId,
        runId: r.runId,
        source: r.source,
        regularFromHistory: r.regularFromHistory,
        regularMissing: r.regularMissing,
      },
    });
  }

  // Previous days, as the client got them.
  const history: ClientRow[] = [];
  for (let i = thresholds.historyDays; i >= 1; i--) {
    history.push(...(await loadViewDay('client_base_all', addDays(args.day, -i), st, cache)));
  }

  // The day's runs: what produced the raw rows above.
  const dayRuns = await loadDayRuns(args.day);
  const usedRuns =
    args.mode === 'historical'
      ? runIds.filter((id) => reviewByRun.get(id) === 'published')
      : [...new Set([...runIds, ...dayRuns.map((r) => r.id)])];

  const mappings = cache?.mappings ?? (await loadActiveMappings(st.chains));
  if (cache) cache.mappings = mappings;

  const [jobOutcomes, promoObservations] = await Promise.all([
    loadJobOutcomes(usedRuns),
    loadPromoObservations(usedRuns, args.day, thresholds.promosDisappeared.windowDays),
  ]);

  const live = args.mode === 'live';
  return {
    day: args.day,
    rows,
    history,
    raw: raw.map(({ regularFromHistory: _r, regularMissing: _m, ...rest }) => rest),
    chains: st.chains,
    catalog: st.catalog,
    mappings,
    jobOutcomes,
    promoObservations,
    dailyRuns: args.phase === 'summary' ? dayRuns : null,
    promoProviders: live ? await loadPromoProviders() : null,
  };
}
