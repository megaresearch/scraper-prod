/**
 * Recompute the client promotion columns of scraped rows from what each row
 * already stores (promotions, price, list_price), with today's rules:
 *
 *   - slots (src/adapters/promoOrder.ts): product deals ("primary") first; a
 *     card, payment-method or loyalty deal ("secondary", e.g. "Mi Crf") only
 *     in Promoción_2, and only when there is no second product deal. With
 *     only secondaries, Promoción_1 stays empty;
 *   - each slot priced from its own promotion, whatever its kind: a card or
 *     loyalty percentage off the selling price, interest-free installments at
 *     the selling price, installments with interest in no slot. A secondary
 *     never drives the unit discount;
 *   - a multi-unit deal ("2do al 70%", "3x2") priced per unit, and with a
 *     struck price the lower of the two (decision 1);
 *   - with a struck price, a computed percentage never below the selling
 *     price (the stored double discounts of La Coope and California);
 *   - a Cencosud quantity deal is a product deal in any bucket: the "2do al
 *     70/80%" Jumbo and Disco list under jumbo_prime were stored as loyalty
 *     deals, in Promoción_2. Their stored type is read again from the raw
 *     promo (retypeCencosudPromotions) and written back to `promotions`, and
 *     the deal goes to Promoción_1 with its unit price (F5.5);
 *   - a struck price with no product deal for Promoción_1 is named "Rebaja
 *     directa", at the selling price; a card stays in Promoción_2 (F5.6,
 *     withDirectMarkdown). Rows without a struck price get no text;
 *   - a promotion priced at or above the regular goes in no slot: an offer
 *     that is not below the regular is not an offer (F5.8). Interest-free
 *     installments stay, at the selling price. Flyer, in-store and manual
 *     rows: backfill-offer-not-below-regular.ts.
 *
 * Only scraped rows (no raw_data.source): flyer and in-store rows have their
 * own writers, and they only ever fill Promoción_1 with a product deal.
 * Carrefour's promotions were rebuilt from the VTEX teasers by
 * backfill-carrefour-promos.ts; run that first for Carrefour.
 *
 * Every changed row goes to the change log (correcciones/), in a dry run too,
 * with the kind of change (scripts/lib/promoChange.ts). The summary counts
 * them by chain and kind, for the whole range and from the client's first
 * day (CLIENT_DATA_FLOOR_DATE) on.
 *
 *   npx tsx --env-file=.env scripts/backfill-promo-columns.ts [--chains=a,b] [--from=YYYY-MM-DD] [--to=YYYY-MM-DD] [--apply]
 */
import { db } from '../src/shared/db.js';
import { flattenPromotions, withDirectMarkdown } from '../src/worker/promotions.js';
import type { Promotion } from '../src/adapters/types.js';
import { isSecondaryPromo } from '../src/adapters/promoOrder.js';
import { retypeCencosudPromotions } from '../src/adapters/cencosud-promotions.js';
import { openChangeLog } from './lib/changeLog.js';
import { classifyPromoChange, type PromoCols } from './lib/promoChange.js';
import { argVal, forEachLimit, withRetry } from './lib/retry.js';

const apply = process.argv.includes('--apply');
const chainsArg = argVal('chains');
/** The client's first day (CLIENT_DATA_FLOOR_DATE in src/api/lib/exportClientBase.ts). */
const CLIENT_FLOOR = '2026-07-31';
const fromDate = argVal('from') ?? CLIENT_FLOOR;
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
  regular_missing: string | null;
}

const COLS =
  'id, scraped_at, status, price, list_price, promotions, promotion_1, promotion_2, offer_price_1, offer_price_2, unit_discount, supermarket_product_id, source:raw_data->>source, regular_missing:raw_data->>regular_missing';

type Cols = PromoCols;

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
  const stats = {
    scanned: 0,
    toChange: 0,
    applied: 0,
    byReason: {} as Record<string, number>,
    byChain: {} as Record<string, number>,
    byChainReason: {} as Record<string, Record<string, number>>,
    /** The same, only rows the client receives (from CLIENT_FLOOR on). */
    client: { toChange: 0, byReason: {} as Record<string, number>, byChainReason: {} as Record<string, Record<string, number>> },
  };
  const bump = (map: Record<string, number>, key: string): void => {
    map[key] = (map[key] ?? 0) + 1;
  };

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

      const pending: { id: number; next: Cols & { promotions?: readonly Promotion[] } }[] = [];
      for (const row of rows) {
        stats.scanned++;
        if (row.source) continue;
        const price = n(row.price);
        if (price === null) continue;
        const stored = Array.isArray(row.promotions) ? (row.promotions as Promotion[]) : [];
        const promotions = retypeCencosudPromotions(stored);
        const retyped = promotions !== stored;
        const flat = withDirectMarkdown(
          flattenPromotions(promotions, price, n(row.list_price), { regularMissing: row.regular_missing === 'true' }),
          price,
          n(row.list_price),
        );
        // Two product promos stored the other way round: keep the stored order.
        // No rule says which of two product deals goes first.
        if (
          flat.promotion_1 !== null &&
          flat.promotion_2 !== null &&
          row.promotion_1 === flat.promotion_2 &&
          row.promotion_2 === flat.promotion_1 &&
          !promotions.some((p) => (p.description === flat.promotion_1 || p.description === flat.promotion_2) && isSecondaryPromo(p))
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
        if (same && !retyped) continue;
        const before: Cols = {
          promotion_1: row.promotion_1 ?? null,
          promotion_2: row.promotion_2 ?? null,
          offer_price_1: n(row.offer_price_1),
          offer_price_2: n(row.offer_price_2),
          unit_discount: n(row.unit_discount),
        };
        const list = n(row.list_price);
        const regular = row.regular_missing === 'true' ? null : list !== null && list > price ? list : price;
        const reason = classifyPromoChange(before, flat, promotions, { retyped, regular });
        const mapping = byId.get(row.supermarket_product_id);
        const chain = mapping?.supermarket_id ?? '?';
        stats.toChange++;
        bump(stats.byReason, reason);
        bump(stats.byChain, chain);
        bump((stats.byChainReason[chain] ??= {}), reason);
        if (row.scraped_at.slice(0, 10) >= CLIENT_FLOOR) {
          stats.client.toChange++;
          bump(stats.client.byReason, reason);
          bump((stats.client.byChainReason[chain] ??= {}), reason);
        }
        const types = (list: readonly Promotion[]) => list.map((p) => p.type);
        log.write({
          table: 'price_snapshots',
          id: row.id,
          before: retyped ? { ...before, promotion_types: types(stored) } : before,
          after: retyped ? { ...flat, promotion_types: types(promotions) } : { ...flat },
          reason,
          context: { chain, ean: mapping?.ean ?? null, scraped_at: row.scraped_at, price, list_price: n(row.list_price) },
        });
        pending.push({ id: row.id, next: retyped ? { ...flat, promotions } : { ...flat } });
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
