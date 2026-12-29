/**
 * In-store rows whose wholesale price equals the regular: no discount, so the
 * offer and its text are cleared (client mail of 29/12/2026, point 8). New rows
 * are already written this way by src/instore/entry.ts.
 *
 * Rows with the wholesale price ABOVE the regular are only listed: one of the
 * two was typed wrong and nobody but the field team can tell which.
 *
 * Every changed row goes to the change log (correcciones/), in a dry run too.
 *
 *   npx tsx --env-file=.env scripts/clear-equal-wholesale.ts [--from=YYYY-MM-DD] [--apply]
 */
import { db } from '../src/shared/db.js';
import { openChangeLog } from './lib/changeLog.js';
import { argVal, forEachLimit, withRetry } from './lib/retry.js';

const apply = process.argv.includes('--apply');
const from = argVal('from') ?? '2026-08-01';
const PAGE = 1000;
const MAPPING_CHUNK = 40;
const UPDATE_CONCURRENCY = 8;

interface Mapping {
  id: string;
  supermarket_id: string;
  products: { ean: string | null; name: string | null } | null;
}

interface Row {
  id: number;
  supermarket_product_id: string;
  scraped_at: string;
  price: number | string;
  list_price: number | string | null;
  offer_price_1: number | string;
  promotion_1: string | null;
  promotions: unknown;
  source: string | null;
}

async function loadInStoreMappings(): Promise<Mapping[]> {
  const out: Mapping[] = [];
  for (let start = 0; ; start += PAGE) {
    const data = (await withRetry('mappings', () =>
      db
        .from('supermarket_products')
        .select('id, supermarket_id, products(ean, name)')
        .like('external_id', 'instore-%')
        .order('id')
        .range(start, start + PAGE - 1),
    )) as unknown as Mapping[];
    out.push(...data);
    if (data.length < PAGE) return out;
  }
}

/** Priced rows with an offer, for a group of mappings. */
async function loadOfferRows(ids: string[]): Promise<Row[]> {
  const out: Row[] = [];
  for (let lastId = 0; ; ) {
    const data = (await withRetry('rows', () =>
      db
        .from('price_snapshots')
        .select('id, supermarket_product_id, scraped_at, price, list_price, offer_price_1, promotion_1, promotions, source:raw_data->>source')
        .in('supermarket_product_id', ids)
        .gte('scraped_at', from)
        .eq('status', 'ok')
        .not('offer_price_1', 'is', null)
        .gt('id', lastId)
        .order('id')
        .limit(PAGE),
    )) as unknown as Row[];
    out.push(...data);
    if (data.length < PAGE) return out;
    lastId = data[data.length - 1]!.id;
  }
}

async function main(): Promise<void> {
  const log = openChangeLog('clear-equal-wholesale', { apply });
  const mappings = await loadInStoreMappings();
  const byId = new Map(mappings.map((m) => [m.id, m]));
  const equal: Row[] = [];
  const above: Row[] = [];
  for (let i = 0; i < mappings.length; i += MAPPING_CHUNK) {
    for (const row of await loadOfferRows(mappings.slice(i, i + MAPPING_CHUNK).map((m) => m.id))) {
      const regular = Number(row.list_price ?? row.price);
      const offer = Number(row.offer_price_1);
      if (offer === regular) equal.push(row);
      else if (offer > regular) above.push(row);
    }
  }

  for (const row of equal) {
    const m = byId.get(row.supermarket_product_id)!;
    log.write({
      table: 'price_snapshots',
      id: row.id,
      before: { offer_price_1: row.offer_price_1, promotion_1: row.promotion_1, promotions: row.promotions },
      after: { offer_price_1: null, promotion_1: null, promotions: [] },
      reason: 'wholesale_equals_regular',
      context: { chain: m.supermarket_id, ean: m.products?.ean, scraped_at: row.scraped_at, price: row.price, source: row.source },
    });
  }

  let applied = 0;
  if (apply) {
    await forEachLimit(equal, UPDATE_CONCURRENCY, async (row) => {
      // Only if the row still holds the offer this run read.
      const updated = (await withRetry(`update ${row.id}`, () =>
        db
          .from('price_snapshots')
          .update({ offer_price_1: null, promotion_1: null, promotions: [] })
          .eq('id', row.id)
          .eq('offer_price_1', row.offer_price_1)
          .select('id'),
      )) as unknown as unknown[];
      applied += updated.length;
    });
  }
  await log.close();

  console.log(`wholesale above the regular, left as typed: ${above.length}`);
  for (const row of above) {
    const m = byId.get(row.supermarket_product_id)!;
    console.log(
      [row.scraped_at.slice(0, 10), m.supermarket_id, m.products?.ean, m.products?.name, Number(row.list_price ?? row.price), Number(row.offer_price_1), row.source].join(' | '),
    );
  }
  console.log(JSON.stringify({ equal: equal.length, applied, log: log.path, mode: apply ? 'apply' : 'dry-run' }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
