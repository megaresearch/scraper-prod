/**
 * One active web mapping per product and chain.
 *
 * Two active web mappings of the same product at one chain give the client two
 * rows for the same product, chain and day (item 3 of the December 2026 client
 * report). URL ingest, discovery and the weekly sweep check here before
 * creating a mapping, and warn with the existing one instead of adding a
 * second. In-store (`instore-…`) and flyer (`revista-…`) mappings are not web
 * mappings and live beside it (decision 4).
 *
 * A unique partial index on supermarket_products (supermarket_id, product_id)
 * over active web mappings enforces the same rule in the database; its
 * violation (23505) is reported as the same warning.
 *
 * Side-effecting: reads the DB.
 */

import { db } from '../shared/db.js';
import { isWebMapping } from '../discovery/origins.js';

/** The active web mapping a product already has at a chain. */
export interface ExistingWebMapping {
  supermarketProductId: string;
  externalId: string;
  externalUrl: string | null;
}

/** Returned instead of creating a second active web mapping. */
export interface DuplicateWebMappingWarning {
  code: 'duplicate_web_mapping';
  message: string;
  /** The mapping that stays, and is returned as the product's mapping. */
  existing: ExistingWebMapping;
  /** What was not mapped. */
  attempted: { externalId: string; externalUrl: string };
}

/**
 * The product's active web mapping at this chain, or null. The oldest one if
 * there are already several (data from before the index).
 */
export async function findActiveWebMapping(
  supermarketId: string,
  productId: string,
): Promise<ExistingWebMapping | null> {
  const { data, error } = await db
    .from('supermarket_products')
    .select('id, external_id, external_url')
    .eq('supermarket_id', supermarketId)
    .eq('product_id', productId)
    .eq('is_active', true)
    .order('created_at', { ascending: true });
  if (error) throw error;
  const row = ((data ?? []) as Array<{ id: string; external_id: string; external_url: string | null }>).find(
    (r) => isWebMapping(r.external_id),
  );
  return row
    ? { supermarketProductId: row.id, externalId: row.external_id, externalUrl: row.external_url }
    : null;
}

/** The unique partial index of migration 042. */
export const ONE_ACTIVE_WEB_MAPPING_INDEX = 'uq_supermarket_products_one_active_web';

/**
 * True when a write failed on the one-web-mapping index (migration 042): a
 * unique violation (23505) that names the index, or the (supermarket_id,
 * product_id) key. The older UNIQUE (supermarket_id, external_id) also raises
 * 23505, but names neither.
 */
export function isDuplicateWebMappingError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; details?: unknown; message?: unknown };
  if (e.code !== '23505') return false;
  const text = `${typeof e.details === 'string' ? e.details : ''} ${typeof e.message === 'string' ? e.message : ''}`;
  return (
    text.includes(ONE_ACTIVE_WEB_MAPPING_INDEX) ||
    /\((?:supermarket_id, product_id|product_id, supermarket_id)\)/.test(text)
  );
}

export function duplicateWebMappingWarning(
  supermarketId: string,
  existing: ExistingWebMapping,
  attempted: { externalId: string; externalUrl: string },
): DuplicateWebMappingWarning {
  return {
    code: 'duplicate_web_mapping',
    message:
      `This product already has an active web mapping at ${supermarketId} ` +
      `(${existing.externalUrl ?? existing.externalId}); no second mapping was created.`,
    existing,
    attempted,
  };
}
