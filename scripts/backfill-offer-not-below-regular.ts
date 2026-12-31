/**
 * An offer that is not below the regular is not an offer (F5.8 of the
 * December 2026 client report): the flyer, store-visit and manual rows that
 * show the client a Precio_c_Oferta equal to or above Precio_Regular, written
 * again as their writers write them today (scripts/lib/offerNotBelowRegular.ts):
 *
 *   - a store visit (instore, instore-carry-forward): the wholesale price goes
 *     out of Precio_c_Oferta_1, with its "Precio mayorista" text; one above
 *     the regular stays in raw_data.wholesale_not_below_regular, as
 *     src/instore/entry.ts writes it;
 *   - a flyer (revista, revista-carry-forward): the promo price with no
 *     regular above it is the price itself, so offer_price_1 empties and the
 *     flyer's text stays (src/revistas/pricing.ts);
 *   - a price typed by hand (manual): the promotion columns recomputed with
 *     flattenPromotions.
 *
 * Interest-free installments in Promoción_2 are priced at the selling price on
 * purpose and stay. Web rows are recomputed by backfill-promo-columns.ts.
 *
 * Dry run by default. Every row to change goes to the change log
 * (correcciones/), in a dry run too.
 *
 *   npx tsx --env-file=.env scripts/backfill-offer-not-below-regular.ts [--from=YYYY-MM-DD] [--to=YYYY-MM-DD] [--apply]
 */
import { db } from '../src/shared/db.js';
import { openChangeLog } from './lib/changeLog.js';
import { offerNotBelowRegularFix, type StoredOfferRow } from './lib/offerNotBelowRegular.js';
import { argVal, forEachLimit, withRetry } from './lib/retry.js';

const apply = process.argv.includes('--apply');
/** The client's first day (CLIENT_DATA_FLOOR_DATE in src/api/lib/exportClientBase.ts). */
const CLIENT_FLOOR = '2026-07-31';
const fromDate = argVal('from') ?? CLIENT_FLOOR;
const toDate = argVal('to');
const PAGE = 1000;
const UPDATE_CONCURRENCY = 8;
const SOURCES = ['instore', 'instore-carry-forward', 'revista', 'revista-carry-forward', 'manual'];

interface Row {
  id: number;
  scraped_at: string;
  price: number | string | null;
  list_price: number | string | null;
  offer_price_1: number | string | null;
  offer_price_2: number | string | null;
  promotion_1: string | null;
  promotion_2: string | null;
  promotions: unknown;
  raw_data: Record<string, unknown> | null;
  supermarket_products: { supermarket_id: string; products: { ean: string | null } | null } | null;
}

const n = (v: number | string | null): number | null => (v == null ? null : Number(v));

async function main(): Promise<void> {
  const log = openChangeLog('backfill-offer-not-below-regular', { apply });
  console.log(`offer not below regular | ${fromDate}..${toDate ?? 'now'} | ${apply ? 'APPLY' : 'dry-run'}`);
  const stats = {
    scanned: 0,
    toChange: 0,
    applied: 0,
    byKind: {} as Record<string, number>,
    byChainKind: {} as Record<string, Record<string, number>>,
  };
  const bump = (map: Record<string, number>, key: string): void => {
    map[key] = (map[key] ?? 0) + 1;
  };

  let lastId = 0;
  for (;;) {
    const rows = (await withRetry(`rows after ${lastId}`, () => {
      let q = db
        .from('price_snapshots')
        .select(
          'id, scraped_at, price, list_price, offer_price_1, offer_price_2, promotion_1, promotion_2, promotions, raw_data, supermarket_products(supermarket_id, products(ean))',
        )
        .eq('status', 'ok')
        .in('raw_data->>source', SOURCES)
        .or('offer_price_1.not.is.null,offer_price_2.not.is.null')
        .gt('id', lastId)
        .gte('scraped_at', fromDate)
        .order('id', { ascending: true })
        .limit(PAGE);
      if (toDate) q = q.lte('scraped_at', `${toDate}T23:59:59.999Z`);
      return q;
    })) as unknown as Row[];
    if (!rows || rows.length === 0) break;
    lastId = rows[rows.length - 1]!.id;

    const pending: { id: number; next: Record<string, unknown> }[] = [];
    for (const row of rows) {
      stats.scanned++;
      const raw = row.raw_data ?? {};
      const stored: StoredOfferRow = {
        source: typeof raw.source === 'string' ? raw.source : null,
        price: n(row.price),
        list_price: n(row.list_price),
        offer_price_1: n(row.offer_price_1),
        offer_price_2: n(row.offer_price_2),
        promotion_1: row.promotion_1,
        promotion_2: row.promotion_2,
        promotions: row.promotions,
        regular_missing: raw.regular_missing === true,
      };
      const fix = offerNotBelowRegularFix(stored);
      if (!fix) continue;
      const chain = row.supermarket_products?.supermarket_id ?? '?';
      stats.toChange++;
      bump(stats.byKind, fix.kind);
      bump((stats.byChainKind[chain] ??= {}), fix.kind);
      const next: Record<string, unknown> = { ...fix.next };
      if (Object.keys(fix.rawMarks).length > 0) next.raw_data = { ...raw, ...fix.rawMarks };
      const before: Record<string, unknown> = {};
      for (const key of Object.keys(fix.next)) before[key] = (row as unknown as Record<string, unknown>)[key] ?? null;
      log.write({
        table: 'price_snapshots',
        id: row.id,
        before,
        after: { ...fix.next, ...(Object.keys(fix.rawMarks).length > 0 ? { raw_marks: fix.rawMarks } : {}) },
        reason: fix.kind,
        context: {
          chain,
          ean: row.supermarket_products?.products?.ean ?? null,
          scraped_at: row.scraped_at,
          source: stored.source,
          column: fix.column,
          offer: fix.offer,
          regular: fix.regular,
        },
      });
      pending.push({ id: row.id, next });
    }

    if (apply && pending.length > 0) {
      await forEachLimit(pending, UPDATE_CONCURRENCY, async (p) => {
        await withRetry(`update ${p.id}`, () => db.from('price_snapshots').update(p.next).eq('id', p.id));
        stats.applied++;
      });
    }
    if (rows.length < PAGE) break;
  }

  await log.close();
  console.log(JSON.stringify({ ...stats, log: log.path, mode: apply ? 'apply' : 'dry-run' }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
