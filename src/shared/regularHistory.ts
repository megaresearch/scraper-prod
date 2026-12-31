/**
 * Loads the last regular known for a product in a chain (decision 3). The
 * rules are in regularPolicy.ts; this only reads the rows.
 */

import { db, fetchAllPages, fetchInChunks, PG_IN_CHUNK_SIZE } from './db.js';
import {
  REGULAR_LOOKBACK_DAYS,
  pickLastRegular,
  type KnownRegular,
  type RegularCandidate,
} from './regularPolicy.js';

const CANDIDATE_COLS =
  'id, scraped_at, status, price, list_price, promotion_1, offer_price_1, raw_data, supermarket_product_id';

export interface RegularKey {
  productId: string;
  supermarketId: string;
}

/** Map key of a (product, chain) pair in {@link loadLastKnownRegulars}. */
export function regularKey(productId: string, supermarketId: string): string {
  return `${supermarketId}|${productId}`;
}

/**
 * Last proven regular of each (product, chain), from any of its active
 * mappings (web, in-store or flyer), in the window before `before`. Reads
 * the whole batch in a few queries (mappings per chain, then their rows,
 * chunked and paged), not one per product. Every key is in the result,
 * null when there is no regular.
 *
 * `alsoMapping` counts a paused mapping too: the flyer review previews an
 * approval, which reactivates the product's flyer mapping before it looks.
 * `excludeSnapshotIds` leaves out rows that cannot prove their own regular:
 * the flyer row being rewritten in place.
 */
export async function loadLastKnownRegulars(
  keys: RegularKey[],
  opts: {
    before?: Date;
    days?: number;
    alsoMapping?: (m: { product_id: string; external_id: string | null }) => boolean;
    excludeSnapshotIds?: number[];
  } = {},
): Promise<Map<string, KnownRegular | null>> {
  const excluded = new Set(opts.excludeSnapshotIds ?? []);
  const before = opts.before ?? new Date();
  const days = opts.days ?? REGULAR_LOOKBACK_DAYS;
  const since = new Date(before.getTime() - days * 24 * 60 * 60 * 1000);

  const out = new Map<string, KnownRegular | null>();
  const productsByChain = new Map<string, Set<string>>();
  for (const k of keys) {
    out.set(regularKey(k.productId, k.supermarketId), null);
    const set = productsByChain.get(k.supermarketId) ?? new Set<string>();
    set.add(k.productId);
    productsByChain.set(k.supermarketId, set);
  }

  const keyByMapping = new Map<string, string>();
  for (const [supermarketId, productIds] of productsByChain) {
    type MappingRow = { id: string; product_id: string; external_id: string | null; is_active: boolean };
    const maps = await fetchInChunks<MappingRow>([...productIds], (chunk) => {
      const q = db
        .from('supermarket_products')
        .select('id, product_id, external_id, is_active')
        .eq('supermarket_id', supermarketId)
        .in('product_id', chunk);
      return opts.alsoMapping ? q : q.eq('is_active', true);
    });
    for (const m of maps) {
      if (m.is_active !== true && !opts.alsoMapping?.(m)) continue;
      keyByMapping.set(m.id, regularKey(m.product_id, supermarketId));
    }
  }

  const rowsByKey = new Map<string, RegularCandidate[]>();
  const mappingIds = [...keyByMapping.keys()];
  for (let i = 0; i < mappingIds.length; i += PG_IN_CHUNK_SIZE) {
    const chunk = mappingIds.slice(i, i + PG_IN_CHUNK_SIZE);
    const rows = await fetchAllPages<RegularCandidate & { supermarket_product_id: string }>((from, to) =>
      db
        .from('price_snapshots')
        .select(CANDIDATE_COLS)
        .in('supermarket_product_id', chunk)
        .gte('scraped_at', since.toISOString())
        .lt('scraped_at', before.toISOString())
        .order('id', { ascending: true })
        .range(from, to),
    );
    for (const row of rows) {
      const key = keyByMapping.get(row.supermarket_product_id);
      if (!key || excluded.has(Number(row.id))) continue;
      const list = rowsByKey.get(key) ?? [];
      list.push(row);
      rowsByKey.set(key, list);
    }
  }

  for (const [key, rows] of rowsByKey) out.set(key, pickLastRegular(rows, before, days));
  return out;
}

/** {@link loadLastKnownRegulars} for one product in one chain. */
export async function loadLastKnownRegular(args: {
  productId: string;
  supermarketId: string;
  before?: Date;
  days?: number;
  excludeSnapshotIds?: number[];
}): Promise<KnownRegular | null> {
  const found = await loadLastKnownRegulars([args], {
    before: args.before,
    days: args.days,
    excludeSnapshotIds: args.excludeSnapshotIds,
  });
  return found.get(regularKey(args.productId, args.supermarketId)) ?? null;
}
