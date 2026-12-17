/**
 * A mapping's lifecycle goes back to 'active' when the scraper finds a price.
 *
 * `supermarket_products.lifecycle_status` ('out_of_stock' / 'delisted') is
 * set by hand: the flag dialog's "update lifecycle" box, or
 * PATCH /v1/supermarket-products/:id/lifecycle. Publication turns it into the
 * marker of a gap with a content error (publish.ts, markerStatusForGap). A
 * product that is back on the shelf must not keep it: when a run of the
 * scraper saves an `ok` row with a price for one of those mappings, after the
 * lifecycle was set, the mapping goes back to 'active' with an automatic note.
 *
 * Only rows the scraper loaded count: operator markers ('marker'), phantoms
 * ('phantom') and typed or copied prices ('manual') never do. Run once per
 * run, at finalize, after the anomaly suppression (a suppressed price is no
 * longer `ok`), in one update for the whole run.
 */

import { db, fetchAllPages, fetchInChunks } from '../shared/db.js';

/** Lifecycle values that a price takes back to 'active'. */
export const REACTIVABLE_LIFECYCLES = ['out_of_stock', 'delisted'] as const;

/** Tiers of rows not loaded by the scraper. */
const NOT_SCRAPED_TIERS: ReadonlySet<string> = new Set(['manual', 'marker', 'phantom']);

export interface LifecycleMapping {
  id: string;
  lifecycle_status: string;
  lifecycle_changed_at: string | null;
}

export interface PricedRow {
  supermarket_product_id: string;
  scraped_at: string;
  status: string;
  price: number | string | null;
  tier_used: string | null;
}

/** A row the scraper loaded with a real price. */
export function isScrapedPrice(row: PricedRow): boolean {
  const price = row.price == null ? NaN : Number(row.price);
  return (
    row.status === 'ok' &&
    Number.isFinite(price) &&
    price > 0 &&
    !NOT_SCRAPED_TIERS.has(row.tier_used ?? '')
  );
}

/**
 * Mappings to take back to 'active': a reactivable lifecycle and a scraped
 * price after it was set. A lifecycle without a date takes any price.
 */
export function mappingsToReactivate(mappings: LifecycleMapping[], rows: PricedRow[]): string[] {
  const latestPrice = new Map<string, number>();
  for (const row of rows) {
    if (!isScrapedPrice(row)) continue;
    const ms = Date.parse(row.scraped_at);
    if (ms > (latestPrice.get(row.supermarket_product_id) ?? -Infinity)) {
      latestPrice.set(row.supermarket_product_id, ms);
    }
  }
  const reactivable: ReadonlySet<string> = new Set(REACTIVABLE_LIFECYCLES);
  return mappings
    .filter((m) => {
      if (!reactivable.has(m.lifecycle_status)) return false;
      const priced = latestPrice.get(m.id);
      if (priced === undefined) return false;
      return m.lifecycle_changed_at == null || priced > Date.parse(m.lifecycle_changed_at);
    })
    .map((m) => m.id);
}

/** The automatic note left on a mapping the scraper took back to 'active'. */
export function reactivationNote(runId: string): string {
  return `Automático: la corrida ${runId.slice(0, 8)} trajo precio`;
}

/** Every mapping with a reactivable lifecycle (a few hundred at most). */
export async function loadLifecycleMappings(): Promise<LifecycleMapping[]> {
  return fetchAllPages<LifecycleMapping>((from, to) =>
    db
      .from('supermarket_products')
      .select('id, lifecycle_status, lifecycle_changed_at')
      .in('lifecycle_status', [...REACTIVABLE_LIFECYCLES])
      .order('id', { ascending: true })
      .range(from, to),
  );
}

/**
 * Set `ids` back to 'active', in chunks, only while they still hold a
 * reactivable lifecycle (an operator change in between wins). Returns how
 * many rows changed.
 */
export async function reactivateMappings(ids: string[], note: string): Promise<number> {
  const changedAt = new Date().toISOString();
  const rows = await fetchInChunks<{ id: string }>(ids, (chunk) =>
    db
      .from('supermarket_products')
      .update({
        lifecycle_status: 'active',
        lifecycle_note: note,
        lifecycle_changed_at: changedAt,
      })
      .in('id', chunk)
      .in('lifecycle_status', [...REACTIVABLE_LIFECYCLES])
      .select('id'),
  );
  return rows.length;
}

export interface ReactivationResult {
  candidates: number;
  reactivated: number;
}

/** Take back to 'active' the mappings this run found with a price. */
export async function reactivateLifecycleForRun(runId: string): Promise<ReactivationResult> {
  const mappings = await loadLifecycleMappings();
  if (mappings.length === 0) return { candidates: 0, reactivated: 0 };

  const rows = await fetchInChunks<PricedRow>(
    mappings.map((m) => m.id),
    (chunk) =>
      db
        .from('price_snapshots')
        .select('supermarket_product_id, scraped_at, status, price, tier_used')
        .eq('scrape_run_id', runId)
        .eq('status', 'ok')
        .in('supermarket_product_id', chunk),
  );
  const ids = mappingsToReactivate(mappings, rows);
  if (ids.length === 0) return { candidates: mappings.length, reactivated: 0 };
  return {
    candidates: mappings.length,
    reactivated: await reactivateMappings(ids, reactivationNote(runId)),
  };
}
