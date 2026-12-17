/**
 * Keeps catalog_base_eans (migration 043) in step with the base listing in
 * code (src/shared/taxonomy.ts).
 *
 * The client views keep only the products of the listing (#8, decision 5),
 * and a view cannot read TypeScript, so the base listing is copied to a table.
 * The API syncs it at startup: a listing change reaches the client with the
 * next deploy. EANs added by hand live in catalog_extra_eans and are not
 * touched here.
 *
 * Removing EANs drops their rows from the client base, so a sync that would
 * remove more than a few at once (a broken listing in a deploy) removes none
 * and says so; the inserts still go through.
 */

import { db } from './db.js';
import { logger } from './logger.js';
import { TAXONOMY_BY_EAN } from './taxonomy.js';

/** More removals than this in one sync are held back for a person to check. */
export const MAX_REMOVALS_PER_SYNC = 10;

export interface CatalogBaseSyncPlan {
  toInsert: string[];
  toDelete: string[];
  /** True when the removals were held back (too many at once). */
  deletesHeld: boolean;
}

/** Pure: what to insert and delete so the table matches the code listing. */
export function planCatalogBaseSync(
  codeEans: Iterable<string>,
  tableEans: Iterable<string>,
  maxRemovals = MAX_REMOVALS_PER_SYNC,
): CatalogBaseSyncPlan {
  const code = new Set(codeEans);
  const table = new Set(tableEans);
  const toInsert = [...code].filter((e) => !table.has(e)).sort();
  const removals = [...table].filter((e) => !code.has(e)).sort();
  const deletesHeld = removals.length > maxRemovals;
  return { toInsert, toDelete: deletesHeld ? [] : removals, deletesHeld };
}

/**
 * Side-effecting: brings catalog_base_eans in line with taxonomy.ts. Best
 * effort: before migration 043 the table does not exist, and a failure only
 * leaves the previous listing in place.
 */
export async function syncCatalogBaseEans(opts: { apply?: boolean } = {}): Promise<CatalogBaseSyncPlan | null> {
  const apply = opts.apply ?? true;
  const { data, error } = await db.from('catalog_base_eans').select('ean');
  if (error) {
    logger.warn({ err: error }, 'catalog_base_eans not readable (migration 043 not applied?); listing not synced');
    return null;
  }
  const plan = planCatalogBaseSync(
    TAXONOMY_BY_EAN.keys(),
    ((data ?? []) as Array<{ ean: string }>).map((r) => r.ean),
  );
  if (plan.deletesHeld) {
    logger.error(
      { maxRemovals: MAX_REMOVALS_PER_SYNC },
      'catalog_base_eans: the code listing drops too many EANs at once; removals held back, check taxonomy.ts',
    );
  }
  if (!apply) return plan;

  if (plan.toInsert.length > 0) {
    const ins = await db
      .from('catalog_base_eans')
      .upsert(plan.toInsert.map((ean) => ({ ean })), { onConflict: 'ean', ignoreDuplicates: true });
    if (ins.error) throw ins.error;
  }
  if (plan.toDelete.length > 0) {
    const del = await db.from('catalog_base_eans').delete().in('ean', plan.toDelete);
    if (del.error) throw del.error;
  }
  if (plan.toInsert.length > 0 || plan.toDelete.length > 0) {
    logger.info(
      { inserted: plan.toInsert, deleted: plan.toDelete },
      'catalog_base_eans synced with the base listing',
    );
  }
  return plan;
}
