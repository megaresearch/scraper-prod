/**
 * Promoción_1 of the flyer rows that go out with an offer and no text:
 * "Folleto <chain>" ("Folleto Makro"), as the client already takes Maxi
 * Carrefour's own "Folleto Maxi" badge (F5.2 of plan 3). The rule is the one
 * the flyer approval writes with (`storedFlyerPromotion` →
 * `flyerPromotionText`, src/revistas/pricing.ts):
 *
 *   - a text read off the flyer or typed in the review stays;
 *   - without one, the label when the client gets an offer below the regular
 *     (a regular printed next to the offer, one from history, or the regular
 *     empty);
 *   - a label on a row that no longer goes out with an offer is taken off.
 *
 * Only flyer rows (raw_data.source revista / revista-carry-forward of a
 * `revista-` mapping), paused mappings included. Run it after
 * backfill-regular-history.ts, which can take an offer away; running it again
 * changes nothing.
 *
 * Every changed row goes to the change log (correcciones/), in a dry run too.
 *
 *   npx tsx --env-file=.env scripts/backfill-flyer-promo-text.ts [--chains=a,b] [--from=YYYY-MM-DD] [--to=YYYY-MM-DD] [--apply]
 */
import { db } from '../src/shared/db.js';
import { loadChainName } from '../src/revistas/flyerRefresh.js';
import { isRevistaSnapshotSource, storedFlyerPromotion } from '../src/revistas/pricing.js';
import { openChangeLog } from './lib/changeLog.js';
import { argVal, forEachLimit, withRetry } from './lib/retry.js';

const apply = process.argv.includes('--apply');
/** The client's first day (CLIENT_DATA_FLOOR_DATE in src/api/lib/exportClientBase.ts). */
const CLIENT_FLOOR = '2026-07-31';
/** Days are Buenos Aires days (UTC-3), as in the export. */
const fromDate = argVal('from') ?? CLIENT_FLOOR;
const toDate = argVal('to');
const chainsArg = argVal('chains')
  ?.split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const PAGE = 1000;
const ID_CHUNK = 200;
const UPDATE_CONCURRENCY = 8;

interface Row {
  id: number;
  scraped_at: string;
  price: number | string;
  list_price: number | string | null;
  offer_price_1: number | string | null;
  promotion_1: string | null;
  promotions: unknown;
  supermarket_product_id: string;
  source: string | null;
  rm: unknown;
}

const COLS =
  'id, scraped_at, price, list_price, offer_price_1, promotion_1, promotions, supermarket_product_id, source:raw_data->>source, rm:raw_data->regular_missing';

const num = (v: number | string | null): number | null => (v == null ? null : Number(v));

/** The chains with flyer mappings, unless --chains names some. */
async function loadChains(): Promise<string[]> {
  if (chainsArg && chainsArg.length > 0) return chainsArg;
  const chains = new Set<string>();
  for (let from = 0; ; from += PAGE) {
    const data = (await withRetry('chains', () =>
      db
        .from('supermarket_products')
        .select('supermarket_id')
        .like('external_id', 'revista-%')
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1),
    )) as unknown as Array<{ supermarket_id: string }>;
    for (const m of data ?? []) chains.add(m.supermarket_id);
    if (!data || data.length < PAGE) break;
  }
  return [...chains].sort();
}

async function loadMappings(chain: string): Promise<Map<string, string | null>> {
  const eanBySp = new Map<string, string | null>();
  for (let from = 0; ; from += PAGE) {
    const data = (await withRetry(`mappings ${chain}`, () =>
      db
        .from('supermarket_products')
        .select('id, products(ean)')
        .eq('supermarket_id', chain)
        .like('external_id', 'revista-%')
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1),
    )) as unknown as Array<{ id: string; products: { ean: string | null } | null }>;
    for (const m of data ?? []) eanBySp.set(m.id, m.products?.ean ?? null);
    if (!data || data.length < PAGE) break;
  }
  return eanBySp;
}

async function loadRows(spIds: string[]): Promise<Row[]> {
  const rows: Row[] = [];
  for (let i = 0; i < spIds.length; i += ID_CHUNK) {
    const ids = spIds.slice(i, i + ID_CHUNK);
    let lastId = 0;
    for (;;) {
      const data = (await withRetry(`rows ${i}`, () => {
        let q = db
          .from('price_snapshots')
          .select(COLS)
          .in('supermarket_product_id', ids)
          .eq('status', 'ok')
          .gt('id', lastId)
          .gte('scraped_at', `${fromDate}T00:00:00-03:00`)
          .order('id', { ascending: true })
          .limit(PAGE);
        if (toDate) q = q.lte('scraped_at', `${toDate}T23:59:59.999-03:00`);
        return q;
      })) as unknown as Row[];
      if (!data || data.length === 0) break;
      rows.push(...data);
      lastId = data[data.length - 1]!.id;
      if (data.length < PAGE) break;
    }
  }
  return rows;
}

interface Change {
  row: Row;
  chain: string;
  ean: string | null;
  promotion_1: string | null;
  promotions: Array<{ type: string; description: string }>;
}

async function main(): Promise<void> {
  const log = openChangeLog('backfill-flyer-promo-text', { apply });
  const chains = await loadChains();
  console.log(
    `flyer promo text backfill | ${chains.join(',')} | ${fromDate}..${toDate ?? 'now'} | ${apply ? 'APPLY' : 'dry-run'}`,
  );
  const changes: Change[] = [];
  for (const chain of chains) {
    const name = await loadChainName(chain);
    if (!name) {
      console.warn(`${chain}: no name in supermarkets, skipped`);
      continue;
    }
    const eanBySp = await loadMappings(chain);
    const rows = (await loadRows([...eanBySp.keys()])).filter((r) => isRevistaSnapshotSource(r.source));
    const s = { rows: rows.length, label: 0, label_removed: 0 };
    for (const row of rows) {
      const next = storedFlyerPromotion(
        {
          price: row.price,
          list_price: row.list_price,
          offer_price_1: row.offer_price_1,
          promotion_1: row.promotion_1,
          raw_data: row.rm === true ? { regular_missing: true } : {},
        },
        name,
      );
      if (!next) continue;
      changes.push({ row, chain, ean: eanBySp.get(row.supermarket_product_id) ?? null, ...next });
      if (next.promotion_1) s.label++;
      else s.label_removed++;
    }
    console.log(`${chain} (Folleto ${name}): ${JSON.stringify(s)}`);
  }

  for (const c of changes) {
    log.write({
      table: 'price_snapshots',
      id: c.row.id,
      before: { promotion_1: c.row.promotion_1, promotions: c.row.promotions },
      after: { promotion_1: c.promotion_1, promotions: c.promotions },
      reason: c.promotion_1 ? 'flyer_offer_label' : 'flyer_label_removed',
      context: {
        chain: c.chain,
        ean: c.ean,
        scraped_at: c.row.scraped_at,
        price: num(c.row.price),
        list_price: num(c.row.list_price),
        offer_price_1: num(c.row.offer_price_1),
        regular_missing: c.row.rm === true,
        source: c.row.source,
      },
    });
  }

  let applied = 0;
  if (apply) {
    await forEachLimit(changes, UPDATE_CONCURRENCY, async (c) => {
      // Only if Promoción_1 is still the one this run read.
      const current = (await withRetry(`read ${c.row.id}`, () =>
        db.from('price_snapshots').select('promotion_1').eq('id', c.row.id).single(),
      )) as { promotion_1: string | null };
      if ((current.promotion_1 ?? null) !== (c.row.promotion_1 ?? null)) return;
      await withRetry(`update ${c.row.id}`, () =>
        db
          .from('price_snapshots')
          .update({ promotion_1: c.promotion_1, promotions: c.promotions })
          .eq('id', c.row.id),
      );
      applied++;
    });
  }

  await log.close();
  console.log(JSON.stringify({ changes: changes.length, applied, log: log.path, mode: apply ? 'apply' : 'dry-run' }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
