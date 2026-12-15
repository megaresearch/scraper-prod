/**
 * Recompute the client promotion columns of scraped rows from what each row
 * already stores (promotions, price, list_price), with today's rules:
 *
 *   - product promo in Promoción_1, card or account promo in Promoción_2,
 *     and a card never becomes an offer price (#1);
 *   - a multi-unit deal ("2do al 70%", "3x2") priced per unit, and with a
 *     struck price the lower of the two (decision 1);
 *   - with a struck price, a computed percentage never below the selling
 *     price (the stored double discounts of La Coope and California).
 *
 * Only scraped rows (no raw_data.source): flyer and in-store rows have their
 * own writers. Carrefour's promotions were rebuilt from the VTEX teasers by
 * backfill-carrefour-promos.ts; run that first for Carrefour.
 *
 * Every changed row goes to the change log (correcciones/), in a dry run too.
 *
 *   npx tsx --env-file=.env scripts/backfill-promo-columns.ts [--chains=a,b] [--from=YYYY-MM-DD] [--to=YYYY-MM-DD] [--apply]
 */
import { db } from '../src/shared/db.js';
import { flattenPromotions } from '../src/worker/promotions.js';
import type { Promotion } from '../src/adapters/types.js';
import { isPaymentPromo } from '../src/adapters/promoOrder.js';
import { openChangeLog } from './lib/changeLog.js';
import { argVal, forEachLimit, withRetry } from './lib/retry.js';

const apply = process.argv.includes('--apply');
const chainsArg = argVal('chains');
const fromDate = argVal('from') ?? '2026-07-31';
const toDate = argVal('to');
const PAGE = 1000;
const ID_CHUNK = 200;
const UPDATE_CONCURRENCY = 12;

interface Mapping {
  id: string;
  supermarket_id: string;
  ean: string | null;
}

interface Row {
  id: number;
  scraped_at: string;
  status: string;
  price: number | string | null;
  list_price: number | string | null;
  promotions: unknown;
  promotion_1: string | null;
  promotion_2: string | null;
  offer_price_1: number | string | null;
  offer_price_2: number | string | null;
  unit_discount: number | string | null;
  supermarket_product_id: string;
  source: string | null;
}

const COLS =
  'id, scraped_at, status, price, list_price, promotions, promotion_1, promotion_2, offer_price_1, offer_price_2, unit_discount, supermarket_product_id, source:raw_data->>source';

type Cols = Pick<Row, 'promotion_1' | 'promotion_2' | 'offer_price_1' | 'offer_price_2' | 'unit_discount'>;

const n = (v: number | string | null): number | null => (v == null ? null : Number(v));
const numEq = (a: number | string | null, b: number | null): boolean => {
  const x = n(a);
  if (x === null || b === null) return x === b;
  return Math.abs(x - b) < 0.005;
};

async function loadMappings(): Promise<Mapping[]> {
  const out: Mapping[] = [];
  const chains = chainsArg?.split(',').map((s) => s.trim()).filter(Boolean);
  for (let from = 0; ; from += PAGE) {
    const data = await withRetry('mappings', () => {
      let q = db
        .from('supermarket_products')
        .select('id, supermarket_id, products(ean)')
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1);
      if (chains && chains.length > 0) q = q.in('supermarket_id', chains);
      return q;
    });
    for (const m of (data ?? []) as unknown as Array<{ id: string; supermarket_id: string; products: { ean: string | null } | null }>) {
      out.push({ id: m.id, supermarket_id: m.supermarket_id, ean: m.products?.ean ?? null });
    }
    if (!data || data.length < PAGE) break;
  }
  return out;
}

async function main(): Promise<void> {
  const log = openChangeLog('backfill-promo-columns', { apply });
  console.log(
    `promo columns backfill | chains ${chainsArg ?? 'all'} | ${fromDate}..${toDate ?? 'now'} | ${apply ? 'APPLY' : 'dry-run'}`,
  );
  const mappings = await loadMappings();
  const byId = new Map(mappings.map((m) => [m.id, m]));
  const stats = { scanned: 0, toChange: 0, applied: 0, byReason: {} as Record<string, number>, byChain: {} as Record<string, number> };

  for (let i = 0; i < mappings.length; i += ID_CHUNK) {
    const ids = mappings.slice(i, i + ID_CHUNK).map((m) => m.id);
    let lastId = 0;
    for (;;) {
      const rows = (await withRetry(`rows ${i}`, () => {
        let q = db
          .from('price_snapshots')
          .select(COLS)
          .in('supermarket_product_id', ids)
          .eq('status', 'ok')
          .gt('id', lastId)
          .gte('scraped_at', fromDate)
          .order('id', { ascending: true })
          .limit(PAGE);
        if (toDate) q = q.lte('scraped_at', `${toDate}T23:59:59.999Z`);
        return q;
      })) as unknown as Row[];
      if (!rows || rows.length === 0) break;
      lastId = rows[rows.length - 1]!.id;

      const pending: { id: number; next: Cols }[] = [];
      for (const row of rows) {
        stats.scanned++;
        if (row.source) continue;
        const price = n(row.price);
        if (price === null) continue;
        const promotions = Array.isArray(row.promotions) ? (row.promotions as Promotion[]) : [];
        const flat = flattenPromotions(promotions, price, n(row.list_price));
        // Two product promos stored the other way round: keep the stored order.
        // No rule says which of two product deals goes first.
        if (
          flat.promotion_1 !== null &&
          flat.promotion_2 !== null &&
          row.promotion_1 === flat.promotion_2 &&
          row.promotion_2 === flat.promotion_1 &&
          !promotions.some((p) => (p.description === flat.promotion_1 || p.description === flat.promotion_2) && isPaymentPromo(p))
        ) {
          [flat.promotion_1, flat.promotion_2] = [flat.promotion_2, flat.promotion_1];
          [flat.offer_price_1, flat.offer_price_2] = [flat.offer_price_2, flat.offer_price_1];
        }
        const same =
          (row.promotion_1 ?? null) === flat.promotion_1 &&
          (row.promotion_2 ?? null) === flat.promotion_2 &&
          numEq(row.offer_price_1, flat.offer_price_1) &&
          numEq(row.offer_price_2, flat.offer_price_2) &&
          numEq(row.unit_discount, flat.unit_discount);
        if (same) continue;
        const reason =
          (row.promotion_1 ?? null) !== flat.promotion_1 || (row.promotion_2 ?? null) !== flat.promotion_2
            ? 'promo_order'
            : n(row.offer_price_1) !== null && flat.offer_price_1 !== null && flat.offer_price_1 > (n(row.offer_price_1) ?? 0)
              ? 'struck_double_discount'
              : row.offer_price_1 == null && flat.offer_price_1 != null
                ? 'bundle_unit_price'
                : 'offer_recomputed';
        const mapping = byId.get(row.supermarket_product_id);
        stats.toChange++;
        stats.byReason[reason] = (stats.byReason[reason] ?? 0) + 1;
        const chain = mapping?.supermarket_id ?? '?';
        stats.byChain[chain] = (stats.byChain[chain] ?? 0) + 1;
        const before: Cols = {
          promotion_1: row.promotion_1,
          promotion_2: row.promotion_2,
          offer_price_1: n(row.offer_price_1),
          offer_price_2: n(row.offer_price_2),
          unit_discount: n(row.unit_discount),
        };
        log.write({
          table: 'price_snapshots',
          id: row.id,
          before,
          after: { ...flat },
          reason,
          context: { chain, ean: mapping?.ean ?? null, scraped_at: row.scraped_at, price, list_price: n(row.list_price) },
        });
        pending.push({ id: row.id, next: { ...flat } });
      }

      if (apply && pending.length > 0) {
        await forEachLimit(pending, UPDATE_CONCURRENCY, async (p) => {
          await withRetry(`update ${p.id}`, () => db.from('price_snapshots').update(p.next).eq('id', p.id));
          stats.applied++;
        });
      }
      if (rows.length < PAGE) break;
    }
    if ((i / ID_CHUNK) % 5 === 0) {
      console.log(`mappings ${Math.min(i + ID_CHUNK, mappings.length)}/${mappings.length} scanned ${stats.scanned} changes ${stats.toChange}`);
    }
  }

  await log.close();
  console.log(JSON.stringify({ ...stats, log: log.path, mode: apply ? 'apply' : 'dry-run' }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
