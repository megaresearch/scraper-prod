/**
 * Re-slot Carrefour promotion columns from the stored VTEX teasers.
 *
 * The site lists card and "cuenta digital" teasers before the product promo
 * ("2do al 70%"). Only two columns are exported, so on Tuesdays and Fridays
 * the product promo was dropped and the card's 15% was written as the offer
 * price. The teasers are still in raw_data. This rewrites promotion text and
 * offer columns only, with today's slot rule (src/adapters/promoOrder.ts):
 * product promos first, a card or loyalty ("Mi Crf") promo only in
 * promotion_2, promotion_1 empty when there is no product promo, and a card
 * or loyalty promo never becomes offer_price, and a struck price with no
 * product promo is named "Rebaja directa" (withDirectMarkdown, as the worker
 * writes it). Price, stock and raw_data stay as scraped.
 *
 *   npx tsx --env-file=.env scripts/backfill-carrefour-promos.ts [--from=YYYY-MM-DD] [--to=YYYY-MM-DD] [--apply]
 */
import { db } from '../src/shared/db.js';
import { vtexTeaserPromotion } from '../src/adapters/promoOrder.js';
import { flattenPromotions, withDirectMarkdown } from '../src/worker/promotions.js';
import { isWebSource } from '../src/shared/regularPolicy.js';
import { openChangeLog } from './lib/changeLog.js';

function argVal(name: string): string | undefined {
  const pref = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(pref));
  return hit ? hit.slice(pref.length) : undefined;
}

const fromDate = argVal('from');
const toDate = argVal('to');
const apply = process.argv.includes('--apply');
// Full VTEX products are large. A page of 400 tripped a truncated JSON body.
const PAGE = 40;
const UPDATE_CONCURRENCY = 12;

interface Teaser {
  name: string;
  min?: number;
}

interface SnapRow {
  id: number;
  scraped_at?: string;
  price: number | string | null;
  list_price: number | string | null;
  offer_price_1: number | string | null;
  offer_price_2: number | string | null;
  promotion_1: string | null;
  promotion_2: string | null;
  unit_discount: number | string | null;
  raw_data: Record<string, unknown> | null;
}

interface NewCols {
  offer_price_1: number | null;
  offer_price_2: number | null;
  promotion_1: string | null;
  promotion_2: string | null;
  unit_discount: number | null;
  promotions: unknown[];
}

function numEq(a: number | string | null, b: number | null): boolean {
  const an = a == null ? null : Number(a);
  if (an === null && b === null) return true;
  if (an === null || b === null) return false;
  return Math.abs(an - b) < 0.005;
}

function teasersOf(offer: unknown): Teaser[] {
  if (!offer || typeof offer !== 'object') return [];
  const list = (offer as { PromotionTeasers?: unknown }).PromotionTeasers;
  if (!Array.isArray(list)) return [];
  const found: Teaser[] = [];
  for (const t of list) {
    const teaser = t as { Name?: string; Conditions?: { MinimumQuantity?: number } };
    if (teaser?.Name) found.push({ name: teaser.Name, min: teaser.Conditions?.MinimumQuantity });
  }
  return found;
}

/**
 * Teasers of the same offer the adapter scrapes: first item, default seller.
 * A tree walk also hits recommended products and would re-slot the wrong promo.
 */
function collectTeasers(raw: Record<string, unknown> | null): Teaser[] {
  const product = (raw?.product ?? raw) as { items?: unknown[] } | null;
  const item = product?.items?.[0];
  if (!item || typeof item !== 'object') return [];
  const sellers = (item as { sellers?: unknown[] }).sellers;
  if (!Array.isArray(sellers) || sellers.length === 0) return [];
  const seller =
    sellers.find((s) => (s as { sellerDefault?: boolean }).sellerDefault === true) ?? sellers[0];
  return teasersOf((seller as { commertialOffer?: unknown }).commertialOffer);
}

function recompute(row: SnapRow): NewCols | null {
  const teasers = collectTeasers(row.raw_data);
  if (teasers.length === 0) return null;
  const promotions = teasers.map((t) => vtexTeaserPromotion(t.name, t.min));
  const base = row.price == null ? 0 : Number(row.price);
  const list = row.list_price == null ? null : Number(row.list_price);
  const scraped = flattenPromotions(promotions, base, list, { regularMissing: row.raw_data?.regular_missing === true });
  const flat = isWebSource(row.raw_data?.source) ? withDirectMarkdown(scraped, base, list) : scraped;
  return { ...flat, promotions };
}

function changed(row: SnapRow, next: NewCols): boolean {
  return (
    !numEq(row.offer_price_1, next.offer_price_1) ||
    !numEq(row.offer_price_2, next.offer_price_2) ||
    !numEq(row.unit_discount, next.unit_discount) ||
    (row.promotion_1 ?? null) !== next.promotion_1 ||
    (row.promotion_2 ?? null) !== next.promotion_2
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadRange(from: number, to: number): Promise<SnapRow[]> {
  for (let attempt = 1; ; attempt++) {
    let query = db
      .from('price_snapshots')
      .select(
        'id, scraped_at, price, list_price, offer_price_1, offer_price_2, promotion_1, promotion_2, unit_discount, raw_data, supermarket_products!inner(supermarket_id)',
      )
      .eq('supermarket_products.supermarket_id', 'carrefour')
      .eq('status', 'ok')
      .order('id', { ascending: true })
      .range(from, to);
    if (fromDate) query = query.gte('scraped_at', fromDate);
    if (toDate) query = query.lte('scraped_at', `${toDate}T23:59:59.999Z`);
    try {
      const { data, error } = await query;
      if (error) {
        const msg = error.message ?? '';
        if (to > from && /Unterminated string|JSON/i.test(msg)) {
          const mid = from + Math.floor((to - from) / 2);
          return [...(await loadRange(from, mid)), ...(await loadRange(mid + 1, to))];
        }
        if (attempt < 6 && /ECONNRESET|terminated|fetch failed|socket|ETIMEDOUT|502|503|504/i.test(msg)) {
          console.log(`retry ${attempt} range ${from}-${to}`);
          await sleep(1500 * attempt);
          continue;
        }
        throw error;
      }
      return (data ?? []) as unknown as SnapRow[];
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt >= 6 || !/ECONNRESET|terminated|fetch failed|socket|ETIMEDOUT/i.test(msg)) throw err;
      console.log(`retry ${attempt} range ${from}-${to}: ${msg.slice(0, 140)}`);
      await sleep(1500 * attempt);
    }
  }
}

async function main(): Promise<void> {
  console.log(
    `Carrefour promo backfill | ${fromDate ?? 'start'}..${toDate ?? 'now'} | ${apply ? 'APPLY' : 'dry-run'}`,
  );
  const changeLog = openChangeLog('backfill-carrefour-promos', { apply });
  let scanned = 0;
  let withTeasers = 0;
  let toChange = 0;
  let applied = 0;
  let offerCleared = 0;
  let textOnly = 0;
  const samples: string[] = [];

  for (let offset = 0; ; offset += PAGE) {
    const rows = await loadRange(offset, offset + PAGE - 1);
    if (rows.length === 0) break;

    const pending: { id: number; next: NewCols }[] = [];
    for (const row of rows) {
      scanned++;
      const next = recompute(row);
      if (!next) continue;
      withTeasers++;
      if (!changed(row, next)) continue;
      toChange++;
      const hadOffer = row.offer_price_1 != null || row.offer_price_2 != null || row.unit_discount != null;
      const clearsOffer = next.offer_price_1 == null && next.offer_price_2 == null && next.unit_discount == null;
      if (hadOffer && clearsOffer) offerCleared++;
      else textOnly++;
      pending.push({ id: row.id, next });
      changeLog.write({
        table: 'price_snapshots',
        id: row.id,
        before: {
          promotion_1: row.promotion_1,
          promotion_2: row.promotion_2,
          offer_price_1: row.offer_price_1,
          offer_price_2: row.offer_price_2,
          unit_discount: row.unit_discount,
        },
        after: {
          promotion_1: next.promotion_1,
          promotion_2: next.promotion_2,
          offer_price_1: next.offer_price_1,
          offer_price_2: next.offer_price_2,
          unit_discount: next.unit_discount,
        },
        reason: 'carrefour_teaser_reslot',
        context: { scraped_at: row.scraped_at, price: row.price, list_price: row.list_price },
      });
      const line = `#${row.id} "${row.promotion_1 ?? ''}" / "${row.promotion_2 ?? ''}" -> "${next.promotion_1 ?? ''}" / "${next.promotion_2 ?? ''}" offer ${row.offer_price_1 ?? '∅'} -> ${next.offer_price_1 ?? '∅'}`;
      const interesting = /2do|70%/i.test(`${row.promotion_1 ?? ''} ${next.promotion_1 ?? ''}`);
      if (interesting && samples.filter((s) => s.startsWith('!')).length < 6) samples.push(`!${line}`);
      else if (samples.length < 8) samples.push(line);
    }

    if (apply) {
      for (let i = 0; i < pending.length; i += UPDATE_CONCURRENCY) {
        const batch = pending.slice(i, i + UPDATE_CONCURRENCY);
        const results = await Promise.all(
          batch.map(async (p) => {
            for (let attempt = 1; ; attempt++) {
              try {
                const res = await db
                  .from('price_snapshots')
                  .update({
                    offer_price_1: p.next.offer_price_1,
                    offer_price_2: p.next.offer_price_2,
                    promotion_1: p.next.promotion_1,
                    promotion_2: p.next.promotion_2,
                    unit_discount: p.next.unit_discount,
                    promotions: p.next.promotions,
                  })
                  .eq('id', p.id);
                if (!res.error) return res;
                const msg = res.error.message ?? '';
                if (attempt >= 6 || !/ECONNRESET|terminated|fetch failed|socket|ETIMEDOUT|502|503|504/i.test(msg)) {
                  return res;
                }
                console.log(`retry ${attempt} update ${p.id}`);
                await sleep(1500 * attempt);
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (attempt >= 6 || !/ECONNRESET|terminated|fetch failed|socket|ETIMEDOUT/i.test(msg)) throw err;
                console.log(`retry ${attempt} update ${p.id}`);
                await sleep(1500 * attempt);
              }
            }
          }),
        );
        for (const res of results) {
          if (res.error) throw res.error;
          applied++;
        }
      }
    }
    console.log(`scanned ${scanned} teasers ${withTeasers} changes ${toChange}`);
    if (rows.length < PAGE) break;
  }

  await changeLog.close();
  console.log(samples.join('\n'));
  console.log(`change log: ${changeLog.path} (${changeLog.count} rows)`);
  console.log(
    JSON.stringify({
      scanned,
      withTeasers,
      toChange,
      offerCleared,
      textOnly,
      applied,
      mode: apply ? 'apply' : 'dry-run',
    }),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
