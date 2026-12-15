/**
 * Loads the last regular known for a product in a chain (decision 3). The
 * rules are in regularPolicy.ts; this only reads the rows.
 */

import { db } from './db.js';
import {
  REGULAR_LOOKBACK_DAYS,
  pickLastRegular,
  type KnownRegular,
  type RegularCandidate,
} from './regularPolicy.js';

const CANDIDATE_COLS = 'id, scraped_at, status, price, list_price, promotion_1, raw_data';

/**
 * Last proven regular for `productId` in `supermarketId`, from any of its
 * active mappings (web, in-store or flyer), in the window before `before`.
 */
export async function loadLastKnownRegular(args: {
  productId: string;
  supermarketId: string;
  before?: Date;
  days?: number;
}): Promise<KnownRegular | null> {
  const before = args.before ?? new Date();
  const days = args.days ?? REGULAR_LOOKBACK_DAYS;
  const since = new Date(before.getTime() - days * 24 * 60 * 60 * 1000);

  const maps = await db
    .from('supermarket_products')
    .select('id')
    .eq('product_id', args.productId)
    .eq('supermarket_id', args.supermarketId)
    .eq('is_active', true);
  if (maps.error) throw maps.error;
  const ids = (maps.data ?? []).map((m) => m.id as string);
  if (ids.length === 0) return null;

  const snaps = await db
    .from('price_snapshots')
    .select(CANDIDATE_COLS)
    .in('supermarket_product_id', ids)
    .gte('scraped_at', since.toISOString())
    .lt('scraped_at', before.toISOString())
    .order('scraped_at', { ascending: false })
    .limit(200);
  if (snaps.error) throw snaps.error;
  return pickLastRegular((snaps.data ?? []) as RegularCandidate[], before, days);
}
