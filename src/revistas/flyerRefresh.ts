/**
 * Today's flyer rows decided again once the chain's store visit of the day is
 * approved (F5.1 of plan 3).
 *
 * Decision 3 takes the regular of a flyer's single price from the chain's
 * store visit or web of that day, or else the last of 30 days
 * (`flyerRegularWindow`, src/shared/regularPolicy.ts). The flyer is usually
 * approved in the morning and the visit in the afternoon, so when the flyer
 * was approved the day's visit was not there yet, and the row got the
 * previous week's regular, or none. Approving the visit calls
 * {@link refreshSameDayFlyerRegulars}: today's flyer rows of those products in
 * that chain are decided again with the visit (`refreshFlyerRow`, pricing.ts).
 * Rows whose regular the flyer printed or the operator decided are left alone,
 * and `scraped_at` does not move.
 */

import { db, fetchInChunks } from '../shared/db.js';
import { logger } from '../shared/logger.js';
import { loadLastKnownRegulars, regularKey } from '../shared/regularHistory.js';
import {
  REGULAR_LOOKBACK_DAYS,
  endOfBuenosAiresDay,
  type KnownRegular,
} from '../shared/regularPolicy.js';
import { isRevistaSnapshotSource, refreshFlyerRow, type StoredFlyerRow } from './pricing.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A chain's name as the client reads it in "Folleto <name>", or null when unknown. */
export async function loadChainName(supermarketId: string): Promise<string | null> {
  const res = await db.from('supermarkets').select('name').eq('id', supermarketId).maybeSingle();
  if (res.error) throw res.error;
  const name = (res.data as { name?: unknown } | null)?.name;
  return typeof name === 'string' && name.trim() ? name.trim() : null;
}

export interface FlyerRefreshResult {
  /** Today's flyer rows of those products in the chain. */
  checked: number;
  updated: number;
}

type FlyerSnapshot = StoredFlyerRow & {
  id: number;
  supermarket_product_id: string;
  scraped_at: string;
  status: string | null;
};

/**
 * Decide again the regular of today's flyer rows of `productIds` in the chain,
 * with the regulars known now (the visit just approved included).
 */
export async function refreshSameDayFlyerRegulars(args: {
  supermarketId: string;
  productIds: string[];
  now?: Date;
}): Promise<FlyerRefreshResult> {
  const now = args.now ?? new Date();
  const productIds = [...new Set(args.productIds)];
  const none: FlyerRefreshResult = { checked: 0, updated: 0 };
  if (productIds.length === 0) return none;

  const maps = await fetchInChunks<{ id: string; product_id: string }>(
    productIds.map((id) => `revista-${id}`),
    (chunk) =>
      db
        .from('supermarket_products')
        .select('id, product_id')
        .eq('supermarket_id', args.supermarketId)
        .in('external_id', chunk),
  );
  if (maps.length === 0) return none;
  const productBySp = new Map(maps.map((m) => [m.id, m.product_id]));

  const dayEnd = endOfBuenosAiresDay(now);
  const dayStart = new Date(dayEnd.getTime() - DAY_MS);
  const rows = (
    await fetchInChunks<FlyerSnapshot>([...productBySp.keys()], (chunk) =>
      db
        .from('price_snapshots')
        .select('id, supermarket_product_id, scraped_at, status, price, list_price, offer_price_1, promotion_1, raw_data')
        .in('supermarket_product_id', chunk)
        .is('scrape_run_id', null)
        .gte('scraped_at', dayStart.toISOString())
        .lt('scraped_at', dayEnd.toISOString()),
    )
  ).filter((r) => r.status === 'ok' && isRevistaSnapshotSource(r.raw_data?.source as string | undefined));
  if (rows.length === 0) return none;

  // One read for the whole day: from 30 days before the earliest row to the
  // end of today. A pick older than 30 days before a later row is none for it.
  const earliest = Math.min(...rows.map((r) => Date.parse(r.scraped_at)));
  const picks = await loadLastKnownRegulars(
    [...new Set(rows.map((r) => productBySp.get(r.supermarket_product_id)!))].map((productId) => ({
      productId,
      supermarketId: args.supermarketId,
    })),
    { before: dayEnd, days: REGULAR_LOOKBACK_DAYS + (dayEnd.getTime() - earliest) / DAY_MS },
  );
  const historyFor = (row: FlyerSnapshot): KnownRegular | null => {
    const pick = picks.get(regularKey(productBySp.get(row.supermarket_product_id)!, args.supermarketId)) ?? null;
    if (!pick) return null;
    const since = Date.parse(row.scraped_at) - REGULAR_LOOKBACK_DAYS * DAY_MS;
    return Date.parse(pick.scrapedAt) >= since ? pick : null;
  };

  const chainName = await loadChainName(args.supermarketId);
  let updated = 0;
  for (const row of rows) {
    const patch = refreshFlyerRow({ row, history: historyFor(row), chainName });
    if (!patch) continue;
    const { source: _source, ...columns } = patch;
    void _source;
    const { error } = await db.from('price_snapshots').update(columns).eq('id', row.id);
    if (error) throw error;
    updated++;
  }
  logger.info(
    { supermarketId: args.supermarketId, checked: rows.length, updated },
    'revista: same-day flyer regulars refreshed after a store visit',
  );
  return { checked: rows.length, updated };
}
