/**
 * Export helpers for the client_base view.
 *
 * Powers `GET /v1/data/export`, which lets the client download a day's
 * (or a date range's) pricing data as a real .xlsx workbook or a CSV file.
 *
 * Design notes:
 *   - The column list mirrors the `client_base` SQL view exactly (same names,
 *     same order) so the downloaded file matches the JSON API 1:1.
 *   - We fetch ALL matching rows up front (paged in batches of 1000 to get
 *     past Supabase's default row cap) BEFORE writing any bytes. That way a
 *     query error throws cleanly as JSON instead of corrupting a half-written
 *     download stream.
 *   - xlsx is produced with ExcelJS's streaming WorkbookWriter so memory stays
 *     flat even as the catalog scales to thousands of rows per day.
 */

import type { Response } from 'express';
import { db, fetchAllPages, PG_IN_CHUNK_SIZE } from '../../shared/db.js';
import {
  addUtcDays,
  cadenaLabel,
  cadenasForSupermarketFilter,
  clientBaseMonthWindows,
  clientBaseScrapedAtBounds,
  instorePreviewRowId,
  supermarketFilterValues,
  utcCalendarDate,
  type ChainLabelSource,
} from './clientBaseWindow.js';
import { ApiError } from './apiError.js';
import { suplenciaFor } from '../../shared/suplencias.js';
import { pesoEnCategoriaFor } from '../../shared/pesoEnCategoria.js';
import { nuevaCategorizacionFor } from '../../shared/nuevaCategorizacion.js';
import { ixTargetVsCompetenciaFor } from '../../shared/ixTargetVsCompetencia.js';
import {
  diffVsEdp,
  idxVsCompetencia,
  buildAyudinPriceRef,
  ayudinEans,
} from '../../shared/priceIndicators.js';

/**
 * Client-facing data floor. The client only wants to see data from this date
 * onward — everything on/before 2026-07-30 is hidden from BOTH the pricing API
 * and the export. Applied as a `Fecha_Relevamiento >= floor` filter on every
 * client-facing query (kept here at the query layer, so we don't have to
 * recreate the whole client_base view just to add one WHERE condition).
 *
 * NB: combined with any caller `from`, Supabase applies both, so the effective
 * lower bound is always MAX(from, floor) — the floor can never be bypassed.
 */
export const CLIENT_DATA_FLOOR_DATE = '2026-07-31';

/** Filters shared by the pricing and export endpoints. */
export interface ClientBaseFilters {
  from?: string | undefined;
  to?: string | undefined;
  /**
   * Cadena labels to keep, from `resolveCadenaFilter` (the caller's
   * `supermarket` list, chain ids already turned into labels). Undefined: every chain.
   */
  cadenas?: readonly string[] | undefined;
  canal?: string | undefined;
  ean?: string | undefined;
  /**
   * Operator preview: read from `client_base_preview` (includes pending_review
   * scrape days AND not-yet-approved in-store entries — migration 025) instead
   * of the published-only `client_base`. Lets an operator download today's data
   * BEFORE approving it. Never used by the client pricing contract — export-only.
   */
  includeUnpublished?: boolean | undefined;
}

/**
 * Columns of the `client_base` view, in the exact order the client expects.
 * `key` is the column name returned by Supabase; `header` is the label written
 * to the file's first row (kept identical to the column name on purpose).
 */
const COLUMNS: { key: string; header: string }[] = [
  { key: 'ID', header: 'ID' },
  { key: 'Fecha_Creacion', header: 'Fecha_Creacion' },
  { key: 'Fecha_Actualizacion', header: 'Fecha_Actualizacion' },
  { key: 'Provincia', header: 'Provincia' },
  { key: 'Zona', header: 'Zona' },
  { key: 'Mes', header: 'Mes' },
  { key: 'Semana', header: 'Semana' },
  { key: 'Fecha_Relevamiento', header: 'Fecha_Relevamiento' },
  { key: 'Canal', header: 'Canal' },
  { key: 'Cadena', header: 'Cadena' },
  { key: 'Categoria', header: 'Categoria' },
  { key: 'Subcategoria', header: 'Subcategoria' },
  { key: 'Fabricante', header: 'Fabricante' },
  { key: 'Marca', header: 'Marca' },
  { key: 'Formato', header: 'Formato' },
  { key: 'Variedad', header: 'Variedad' },
  // Hardcoded client reference (TITULAR/SUPLENTE/blank), stamped by EAN in
  // fetchAllClientBase — not a real column of the client_base view.
  { key: 'SUPLENCIAS', header: 'SUPLENCIAS' },
  { key: 'Descripcion_para_Forms', header: 'Descripcion_para_Forms' },
  { key: 'EAN', header: 'EAN' },
  { key: 'Desc_Sku_Sitio', header: 'Desc_Sku_Sitio' },
  { key: 'Estado', header: 'Estado' },
  { key: 'Precio_Regular', header: 'Precio_Regular' },
  { key: 'Precio_c_Oferta_1', header: 'Precio_c_Oferta_1' },
  { key: 'Precio_c_Oferta_2', header: 'Precio_c_Oferta_2' },
  { key: 'Promocion_1', header: 'Promocion_1' },
  { key: 'Promocion_2', header: 'Promocion_2' },
  { key: 'Descuento_Unitario', header: 'Descuento_Unitario' },
  { key: 'URL', header: 'URL' },
  { key: 'Precio_MasBajo', header: 'Precio_MasBajo' },
  { key: 'PRECIO_TGT_SPM', header: 'PRECIO_TGT_SPM' },
  // Wholesale target (LP 'MAY'), national wholesalers only. Renamed from the
  // old PRECIO_TGT_MAY (migration 023).
  { key: 'PRECIO_TGT_WHS', header: 'PRECIO_TGT_WHS' },
  // Regional wholesale target (LP 'MAY REG'), regional wholesalers only.
  { key: 'PRECIO_TGT_WHS_REG', header: 'PRECIO_TGT_WHS_REG' },
  // Derived (stamped in fetchAllClientBase): Precio_Regular vs the EDP target,
  // as a whole-number percentage string ("23%"). Not a real client_base column.
  { key: 'DIFF_VS_EDP', header: 'DIFF_VS_EDP' },
  // Derived (stamped in fetchAllClientBase): competitor vs Ayudín price index.
  // The view exposes this column as NULL; we overwrite it with the computed %.
  { key: 'IDX_VS_COMPETENCIA', header: 'IDX_VS_COMPETENCIA' },
  // Hardcoded client reference (target-vs-competitor index), stamped by EAN in
  // fetchAllClientBase — not a real column of the client_base view.
  { key: 'IX_TARGET_VS_COMPETENCIA', header: 'IX_TARGET_VS_COMPETENCIA' },
  // Hardcoded client reference (category weight 0..1), stamped by EAN in
  // fetchAllClientBase — not a real column of the client_base view.
  { key: 'PESO_PRODUCTO_EN_CATEGORIA', header: 'PESO_PRODUCTO_EN_CATEGORIA' },
  // Hardcoded client "nueva categorización" code, stamped by EAN — likewise
  // not a real column of the client_base view.
  { key: 'NUEVA_CATEGORIZACION', header: 'NUEVA_CATEGORIZACION' },
];

type ClientBaseRow = Record<string, unknown>;

/**
 * Today's date (YYYY-MM-DD) in Argentina time, used as the default export
 * window. We anchor to America/Argentina/Buenos_Aires so "daily data" lines up
 * with the local business day regardless of where the server runs.
 */
export function todayInBuenosAires(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires',
  }).format(new Date());
}

/**
 * Cadena labels for the client's `supermarket` list (chain ids or Cadena
 * labels, comma separated). Reads the chains once; call it once per request
 * and pass the result as `ClientBaseFilters.cadenas`.
 */
export async function resolveCadenaFilter(
  supermarket: string | undefined,
): Promise<string[] | undefined> {
  const values = supermarketFilterValues(supermarket);
  if (values.length === 0) return undefined;
  const { data, error } = await db.from('supermarkets').select('id, name, cadena_display_name');
  if (error) throw error;
  return cadenasForSupermarketFilter(values, (data ?? []) as ChainLabelSource[]);
}

/**
 * Fetch every client_base row matching the given filters, paging past
 * Supabase's 1000-row response cap so the full day/range is returned.
 */
export async function fetchAllClientBase(
  filters: ClientBaseFilters,
): Promise<ClientBaseRow[]> {
  const pageSize = 1000;
  const all: ClientBaseRow[] = [];
  let offset = 0;

  // Published-only client view by default; the preview view (which also
  // includes pending_review days) only when explicitly requested.
  const view = filters.includeUnpublished ? 'client_base_preview' : 'client_base';

  for (;;) {
    let query = db
      .from(view)
      .select('*')
      .order('Fecha_Relevamiento', { ascending: false })
      .order('ID', { ascending: false })
      .range(offset, offset + pageSize - 1);
    query = restrictClientBase(query, filters);

    const { data, error } = await query;
    if (error) throw error;
    if (!data || data.length === 0) break;

    // Stamp the hardcoded reference columns onto each row by EAN so both the
    // xlsx and csv writers (which read row[c.key]) pick them up like any column.
    // PESO stays a number (or null) so the xlsx writes a real numeric cell.
    // DIFF_VS_EDP is per-row; IDX_VS_COMPETENCIA needs the cross-row Ayudín
    // reference and is stamped after the full window is loaded (below).
    for (const row of data as ClientBaseRow[]) {
      const ean = row['EAN'] == null ? '' : String(row['EAN']);
      row['SUPLENCIAS'] = suplenciaFor(ean);
      row['PESO_PRODUCTO_EN_CATEGORIA'] = pesoEnCategoriaFor(ean);
      row['NUEVA_CATEGORIZACION'] = nuevaCategorizacionFor(ean);
      row['IX_TARGET_VS_COMPETENCIA'] = ixTargetVsCompetenciaFor(ean);
      row['DIFF_VS_EDP'] = diffVsEdp(
        row['Precio_Regular'],
        row['PRECIO_TGT_SPM'],
        row['PRECIO_TGT_WHS'],
        row['PRECIO_TGT_WHS_REG'],
      );
    }

    all.push(...(data as ClientBaseRow[]));
    if (data.length < pageSize) break;
    offset += pageSize;
  }

  // IDX_VS_COMPETENCIA: each competitor (…_A1) row is divided by the Ayudín
  // (…_A) price in the SAME supermarket on the SAME date. We build the Ayudín
  // reference via a scoped query (NOT from `all`) so it stays correct even when
  // the caller filters by a single competitor EAN — which would otherwise leave
  // `all` without any Ayudín rows to compare against.
  const ayudinRef = await loadAyudinPriceRef(filters);
  for (const row of all) {
    row['IDX_VS_COMPETENCIA'] = idxVsCompetencia(row, ayudinRef);
  }

  return all;
}

/** PostgREST query fragment we chain filters onto. */
interface Filterable {
  gte(column: string, value: string): Filterable;
  lte(column: string, value: string): Filterable;
  lt(column: string, value: string): Filterable;
  eq(column: string, value: string): Filterable;
  in(column: string, values: readonly string[]): Filterable;
}

/**
 * Apply the client-base filters: the hard floor (hides everything on/before
 * 2026-07-30), dates, chain (resolved Cadena labels), channel, EAN.
 *
 * Also bounds `Fecha_Creacion` to the same calendar window. That predicate
 * does not change which rows match: `Fecha_Relevamiento` is still the exact
 * day. It only lets Postgres reach those rows through `scraped_at`.
 */
function restrictClientBase<Q>(query: Q, filters: ClientBaseFilters): Q {
  let q = query as unknown as Filterable;
  q = q.gte('Fecha_Relevamiento', CLIENT_DATA_FLOOR_DATE);
  if (filters.from) q = q.gte('Fecha_Relevamiento', filters.from);
  if (filters.to) q = q.lte('Fecha_Relevamiento', filters.to);
  const fromDay =
    filters.from && filters.from > CLIENT_DATA_FLOOR_DATE ? filters.from : CLIENT_DATA_FLOOR_DATE;
  const toDay = filters.to ?? addUtcDays(utcCalendarDate(new Date().toISOString()), 1);
  const bounds = clientBaseScrapedAtBounds(fromDay, toDay < fromDay ? fromDay : toDay);
  q = q.gte('Fecha_Creacion', bounds.gte).lt('Fecha_Creacion', bounds.lt);
  if (filters.canal) q = q.eq('Canal', filters.canal);
  if (filters.ean) q = q.eq('EAN', filters.ean);
  const cadenas = filters.cadenas ?? [];
  const first = cadenas[0];
  if (cadenas.length === 1 && first) q = q.eq('Cadena', first);
  else if (cadenas.length > 1) q = q.in('Cadena', cadenas);
  return q as unknown as Q;
}

function isStatementTimeout(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '57014'
  );
}

function chunkIds<T>(ids: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

/** Run `fn` over `items` with a fixed number of workers. */
async function mapPool<T, R>(items: readonly T[], workers: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const n = Math.min(Math.max(workers, 1), items.length);
  async function worker(): Promise<void> {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) return;
      out[index] = await fn(item);
    }
  }
  if (n === 0) return out;
  await Promise.all(Array.from({ length: n }, () => worker()));
  return out;
}

/**
 * One page of `GET /v1/data/pricing`.
 *
 * A date-bounded read goes straight to the view (that plan finishes). A read
 * with no dates asks the view to sort and count the whole history, and Postgres
 * cancels it at 8s — so that path takes the latest ids with a narrow select,
 * hydrates just those rows, and counts month by month.
 */
export async function loadPricingPage(args: {
  page: number;
  limit: number;
  from?: string | undefined;
  to?: string | undefined;
  /** From `resolveCadenaFilter`. */
  cadenas?: readonly string[] | undefined;
  canal?: string | undefined;
  ean?: string | undefined;
}): Promise<{ rows: Record<string, unknown>[]; total: number }> {
  const filters: ClientBaseFilters = {
    from: args.from,
    to: args.to,
    cadenas: args.cadenas,
    canal: args.canal,
    ean: args.ean,
  };
  const offset = (args.page - 1) * args.limit;
  if (!args.from && !args.to) return loadChunkedPricingPage(filters, offset, args.limit);

  let query = db
    .from('client_base')
    .select('*', { count: 'exact' })
    .order('Fecha_Relevamiento', { ascending: false })
    .order('ID', { ascending: false })
    .range(offset, offset + args.limit - 1);
  query = restrictClientBase(query, filters);
  const { data, error, count } = await query;
  if (error && isStatementTimeout(error)) return loadChunkedPricingPage(filters, offset, args.limit);
  if (error) throw error;
  return { rows: (data ?? []) as Record<string, unknown>[], total: count ?? 0 };
}

/** Exact row count split by month so no single statement hits the 8s timeout. */
async function countClientBaseByMonth(filters: ClientBaseFilters): Promise<number> {
  const tomorrow = addUtcDays(utcCalendarDate(new Date().toISOString()), 1);
  const from =
    filters.from && filters.from > CLIENT_DATA_FLOOR_DATE ? filters.from : CLIENT_DATA_FLOOR_DATE;
  const to = filters.to && filters.to < tomorrow ? filters.to : tomorrow;
  const windows = clientBaseMonthWindows(from, to);
  const counts = await Promise.all(
    windows.map(async (window) => {
      let query = db.from('client_base').select('ID', { count: 'exact', head: true });
      query = restrictClientBase(query, { ...filters, from: window.from, to: window.to });
      const { count, error } = await query;
      if (error) throw error;
      return count ?? 0;
    }),
  );
  return counts.reduce((sum, n) => sum + n, 0);
}

async function loadChunkedPricingPage(
  filters: ClientBaseFilters,
  offset: number,
  limit: number,
): Promise<{ rows: Record<string, unknown>[]; total: number }> {
  const [idPage, total] = await Promise.all([
    (async () => {
      let query = db
        .from('client_base')
        .select('ID')
        .order('Fecha_Relevamiento', { ascending: false })
        .order('ID', { ascending: false })
        .range(offset, offset + limit - 1);
      query = restrictClientBase(query, filters);
      const { data, error } = await query;
      if (error) throw error;
      return (data ?? []) as Array<{ ID: number }>;
    })(),
    countClientBaseByMonth(filters),
  ]);

  const ids = idPage.map((row) => row.ID);
  if (ids.length === 0) return { rows: [], total };
  const groups = await mapPool(chunkIds(ids, PG_IN_CHUNK_SIZE), 4, async (chunk) => {
    const { data, error } = await db.from('client_base').select('*').in('ID', chunk);
    if (error) throw error;
    return (data ?? []) as Record<string, unknown>[];
  });
  const byId = new Map<string, Record<string, unknown>>();
  for (const row of groups.flat()) byId.set(String(row['ID']), row);
  const rows = ids
    .map((id) => byId.get(String(id)))
    .filter((row): row is Record<string, unknown> => row !== undefined);
  return { rows, total };
}

interface AyudinSnap {
  id: number;
  scraped_at: string;
  price: number | string | null;
  list_price: number | string | null;
  scrape_run_id: string | null;
  supermarket_product_id: string;
  /** raw_data.regular_missing: the source showed only the offer (decision 3). */
  regular_missing: unknown;
}

interface RefSortRow {
  sortId: bigint;
  fecha: string;
  ean: string;
  cadena: string;
  price: unknown;
}

/**
 * Ayudín prices for IDX_VS_COMPETENCIA, keyed by `code|cadena|fecha`.
 *
 * Reading those rows through the `client_base` view (six joins, then a filter
 * on 91 EANs) does not finish inside Postgres' 8 second statement timeout, so
 * `GET /v1/data/pricing` returned 500 whenever the page contained a competitor.
 * The same rows are an indexed walk: EAN → product → mapping the client views
 * show → snapshots in the date window, with the publish gate applied in memory.
 *
 * The mappings are the ones client_base shows: active, or paused with their
 * history kept (a flyer product whose flyer ended, migration 050). Reading only
 * the active ones left the competitors of those flyer days without an index
 * while the Ayudín row of the same day was still in the client's base.
 *
 * A single-EAN filter on the caller is ignored on purpose: the reference product
 * would otherwise be excluded and every competitor index on that page would be blank.
 * Shared by the pricing endpoint and the export.
 */
/** PostgREST filter for the mappings the client views show (migration 050). */
export const CLIENT_VISIBLE_MAPPINGS = 'is_active.eq.true,keep_history.eq.true';

export async function loadAyudinPriceRef(
  filters: ClientBaseFilters,
): Promise<Map<string, number>> {
  const eans = ayudinEans();
  if (eans.length === 0) return new Map();

  const products = await fetchAllPages<{ id: string; ean: string }>((from, to) =>
    db
      .from('products')
      .select('id, ean')
      .in('ean', eans)
      .order('id', { ascending: true })
      .range(from, to),
  );
  if (products.length === 0) return new Map();
  const eanByProduct = new Map(products.map((p) => [p.id, p.ean]));

  const mappings = (
    await mapPool(chunkIds(products.map((p) => p.id), PG_IN_CHUNK_SIZE), 4, (ids) =>
      fetchAllPages<{ id: string; product_id: string; supermarket_id: string }>((from, to) =>
        db
          .from('supermarket_products')
          .select('id, product_id, supermarket_id')
          .in('product_id', ids)
          .or(CLIENT_VISIBLE_MAPPINGS)
          // Stable order: paging without ORDER BY skips rows past the first 1000.
          .order('id', { ascending: true })
          .range(from, to),
      ),
    )
  ).flat();

  const { data: supersRaw, error: superErr } = await db
    .from('supermarkets')
    .select('id, name, cadena_display_name, canal, is_active');
  if (superErr) throw superErr;
  const wantedChains = filters.cadenas ? new Set(filters.cadenas) : null;
  const supers = new Map<string, { cadena: string }>();
  for (const s of supersRaw ?? []) {
    if (!s.is_active) continue;
    const cadena = cadenaLabel(s.name as string, s.cadena_display_name as string | null);
    if (wantedChains && !wantedChains.has(cadena)) continue;
    if (filters.canal && s.canal !== filters.canal) continue;
    supers.set(s.id as string, { cadena });
  }

  const liveMappings = mappings.filter((m) => supers.has(m.supermarket_id));
  const fromDate =
    filters.from && filters.from > CLIENT_DATA_FLOOR_DATE ? filters.from : CLIENT_DATA_FLOOR_DATE;
  const fromIso = new Date(`${fromDate}T00:00:00.000Z`).toISOString();
  const toIso = filters.to ? new Date(`${addUtcDays(filters.to, 1)}T00:00:00.000Z`).toISOString() : null;

  const snapGroups = await mapPool(chunkIds(liveMappings.map((m) => m.id), PG_IN_CHUNK_SIZE), 4, (ids) =>
    fetchAllPages<AyudinSnap>((from, to) => {
      let query = db
        .from('price_snapshots')
        .select(
          'id, scraped_at, price, list_price, scrape_run_id, supermarket_product_id, regular_missing:raw_data->regular_missing',
        )
        .in('supermarket_product_id', ids)
        .gte('scraped_at', fromIso)
        .neq('status', 'scrape_failed')
        .order('id', { ascending: false })
        .range(from, to);
      if (toIso) query = query.lt('scraped_at', toIso);
      return query;
    }),
  );
  const snaps = snapGroups.flat();

  const runIds = [...new Set(snaps.map((s) => s.scrape_run_id).filter((id): id is string => !!id))];
  const publishedRuns = new Set<string>();
  if (!filters.includeUnpublished && runIds.length > 0) {
    const runGroups = await mapPool(chunkIds(runIds, PG_IN_CHUNK_SIZE), 4, (ids) =>
      fetchAllPages<{ id: string; review_status: string }>((from, to) =>
        db
          .from('scrape_runs')
          .select('id, review_status')
          .in('id', ids)
          .order('id', { ascending: true })
          .range(from, to),
      ),
    );
    for (const run of runGroups.flat()) {
      if (run.review_status === 'published') publishedRuns.add(run.id);
    }
  }

  const mappingById = new Map(liveMappings.map((m) => [m.id, m]));
  const rows: RefSortRow[] = [];
  for (const snap of snaps) {
    if (
      !filters.includeUnpublished &&
      snap.scrape_run_id !== null &&
      !publishedRuns.has(snap.scrape_run_id)
    ) {
      continue;
    }
    const mapping = mappingById.get(snap.supermarket_product_id);
    if (!mapping) continue;
    const chain = supers.get(mapping.supermarket_id);
    const ean = eanByProduct.get(mapping.product_id);
    if (!chain || !ean) continue;
    const fecha = utcCalendarDate(snap.scraped_at);
    if (!fecha || fecha < CLIENT_DATA_FLOOR_DATE) continue;
    if (filters.from && fecha < filters.from) continue;
    if (filters.to && fecha > filters.to) continue;
    rows.push({
      sortId: BigInt(snap.id),
      fecha,
      ean,
      cadena: chain.cadena,
      // Same Precio_Regular as client_base (migration 040): empty when the
      // source showed only the offer, so the index does not compare an offer.
      price: snap.regular_missing === true ? null : (snap.list_price ?? snap.price),
    });
  }

  if (filters.includeUnpublished) {
    rows.push(...(await pendingAyudinRows(eans, eanByProduct, supers, fromIso, toIso, filters)));
  }

  rows.sort((a, b) => {
    if (a.fecha !== b.fecha) return a.fecha < b.fecha ? 1 : -1;
    if (a.sortId === b.sortId) return 0;
    return a.sortId < b.sortId ? 1 : -1;
  });
  return buildAyudinPriceRef(
    rows.map((row) => ({
      EAN: row.ean,
      Cadena: row.cadena,
      Fecha_Relevamiento: row.fecha,
      Precio_Regular: row.price,
    })),
  );
}

/**
 * Pending in-store entries are a second branch of `client_base_preview` (no
 * snapshot yet). Only the operator preview export includes them.
 */
async function pendingAyudinRows(
  eans: string[],
  eanByProduct: Map<string, string>,
  supers: Map<string, { cadena: string }>,
  fromIso: string,
  toIso: string | null,
  filters: ClientBaseFilters,
): Promise<RefSortRow[]> {
  const eanSet = new Set(eans);
  const entries = await fetchAllPages<{
    id: string;
    ean: string;
    price: number | string | null;
    created_at: string;
    product_id: string | null;
    supermarket_id: string;
  }>((from, to) => {
    let query = db
      .from('instore_price_entries')
      .select('id, ean, price, created_at, product_id, supermarket_id')
      .eq('review_status', 'pending')
      .gte('created_at', fromIso)
      .order('id', { ascending: true })
      .range(from, to);
    if (toIso) query = query.lt('created_at', toIso);
    return query;
  });

  const out: RefSortRow[] = [];
  for (const entry of entries) {
    const chain = supers.get(entry.supermarket_id);
    if (!chain) continue;
    const ean =
      (entry.product_id ? eanByProduct.get(entry.product_id) : undefined) ??
      (eanSet.has(entry.ean) ? entry.ean : undefined);
    if (!ean) continue;
    const fecha = utcCalendarDate(entry.created_at);
    if (!fecha || fecha < CLIENT_DATA_FLOOR_DATE) continue;
    if (filters.from && fecha < filters.from) continue;
    if (filters.to && fecha > filters.to) continue;
    out.push({
      sortId: instorePreviewRowId(entry.id),
      fecha,
      ean,
      cadena: chain.cadena,
      price: entry.price,
    });
  }
  return out;
}

/** Quote a CSV cell only when it contains a delimiter, quote, or newline. */
function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const s = String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Render rows as a UTF-8 CSV string. A leading BOM is included so Excel opens
 * the file with the correct encoding (accents like "ó" render properly).
 */
export function toCsv(rows: ClientBaseRow[]): string {
  const lines: string[] = [];
  lines.push(COLUMNS.map((c) => csvCell(c.header)).join(','));
  for (const row of rows) {
    lines.push(COLUMNS.map((c) => csvCell(row[c.key])).join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

/**
 * Stream rows to the response as a real .xlsx workbook.
 *
 * ExcelJS is loaded lazily (dynamic import) so the whole API can still boot —
 * and CSV export still works — even if the optional `exceljs` dependency isn't
 * installed yet. We resolve the module BEFORE setting any response headers, so
 * a missing dependency surfaces as a clean JSON error instead of a broken,
 * half-written download. The WorkbookWriter writes the zip directly to `res`
 * and ends the stream on commit, keeping memory flat regardless of row count.
 */
export async function writeXlsx(
  res: Response,
  rows: ClientBaseRow[],
  filenameBase: string,
): Promise<void> {
  let ExcelJS: typeof import('exceljs');
  try {
    // exceljs ships as CommonJS: under esModuleInterop the real module sits on
    // `.default`, but its type only declares named exports (no `default`). Read
    // it via an optional cast and fall back to the namespace so this compiles
    // and runs regardless of the interop shape.
    const mod = await import('exceljs');
    ExcelJS = (mod as { default?: typeof import('exceljs') }).default ?? mod;
  } catch {
    throw new ApiError(
      'INTERNAL',
      "Excel export requires the 'exceljs' package. Run `npm install` to add it, " +
        'or request ?format=csv instead.',
    );
  }

  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  );
  res.setHeader('Content-Disposition', `attachment; filename="${filenameBase}.xlsx"`);

  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: res,
    useStyles: false,
    useSharedStrings: false,
  });
  const sheet = workbook.addWorksheet('client_base');

  sheet.addRow(COLUMNS.map((c) => c.header)).commit();
  for (const row of rows) {
    sheet.addRow(COLUMNS.map((c) => row[c.key] ?? null)).commit();
  }

  await sheet.commit();
  await workbook.commit();
}
