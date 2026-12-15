/**
 * Decision 3 backwards: rows where the source showed only the offer get the
 * chain's last regular of the previous 30 days, or the regular_missing flag.
 * Same rules as the writers (src/shared/regularPolicy.ts):
 *
 *   - flyer rows (raw_data.source revista / revista-carry-forward) with a
 *     single price;
 *   - web rows of chains in WEB_REGULAR_POLICIES (Maxi Carrefour) under an
 *     offer badge ("Folleto Maxi") without the struck price, or with a drop
 *     of more than the policy's % and nothing else on the page;
 *   - Super Mami rows whose product page was not read (the struck price is
 *     only there). Rows written before the adapter marked it
 *     (raw_data.price_block) count as unread when they carry, without a
 *     struck price, the same price that was the offer on the product's
 *     previous row, at most 3 days before.
 *
 * Each product is walked in date order, so a regular inferred for one row is
 * never proof for a later one. Rows already flagged are left as they are, and
 * so are flyer rows whose regular the operator decided in the review
 * (raw_data.regular_from_review), which count as proof like the writers do.
 * History before --from counts as proof but is not changed.
 *
 * Drops without a struck price are only applied with --drops (all of them)
 * or --drops-file=PATH (the ones someone reviewed and called offers). Looking
 * back, many are lasting price cuts, not offers (on the dump of 2026-12-15:
 * 1,009 rows of 55 Maxi Carrefour products, a median of 16 days each), so by
 * default they go to the log as `drop_candidate` for review and stay as
 * they are. Going forward the worker flags them and the monitoring marks them.
 *
 * The drops file has one offer per line: `EAN,YYYY-MM-DD`, the first day of
 * the drop in Argentina as the dry run logs it, or a bare `EAN` for every
 * drop of that product. `#` starts a comment. Once a drop is applied, the
 * following days measured against the same regular go with it. Lines that
 * match no drop are listed at the end, so a typo does not go unnoticed.
 *
 * Every changed row goes to the change log (correcciones/), in a dry run too.
 *
 *   npx tsx --env-file=.env scripts/backfill-regular-history.ts [--chains=a,b] [--from=YYYY-MM-DD] [--to=YYYY-MM-DD] [--drops | --drops-file=PATH] [--apply]
 */
import { db } from '../src/shared/db.js';
import { flattenPromotions } from '../src/worker/promotions.js';
import type { Promotion } from '../src/adapters/types.js';
import {
  REGULAR_LOOKBACK_DAYS,
  WEB_REGULAR_POLICIES,
  decideFlyerRegular,
  decideWebRegular,
  pickLastRegular,
  type RegularCandidate,
  type RegularDecision,
} from '../src/shared/regularPolicy.js';
import { openChangeLog } from './lib/changeLog.js';
import { argVal, forEachLimit, withRetry } from './lib/retry.js';
import { readFileSync } from 'node:fs';

const apply = process.argv.includes('--apply');
const includeDrops = process.argv.includes('--drops');
const dropsFile = argVal('drops-file');
const fromDate = argVal('from') ?? '2026-07-31';
const toDate = argVal('to');
const chains = (argVal('chains') ?? 'maxi-carrefour,mami,makro,vital,rosental,maxicomodin')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const PAGE = 1000;
const ID_CHUNK = 200;
const UPDATE_CONCURRENCY = 8;
const FLYER_SOURCES = new Set(['revista', 'revista-carry-forward']);

interface Row {
  id: number;
  scraped_at: string;
  status: string | null;
  price: number | string | null;
  list_price: number | string | null;
  offer_price_1: number | string | null;
  promotion_1: string | null;
  promotions: unknown;
  supermarket_product_id: string;
  source: string | null;
  rfh: unknown;
  rm: unknown;
  rfr: unknown;
  pb: string | null;
}

const COLS =
  'id, scraped_at, status, price, list_price, offer_price_1, promotion_1, promotions, supermarket_product_id, source:raw_data->>source, rfh:raw_data->regular_from_history, rm:raw_data->regular_missing, rfr:raw_data->regular_from_review, pb:raw_data->>price_block';

const num = (v: number | string | null): number | null => {
  if (v == null) return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};

function asCandidate(row: Row): RegularCandidate {
  const raw: Record<string, unknown> = {};
  if (row.source) raw.source = row.source;
  if (row.rfh != null) raw.regular_from_history = row.rfh;
  if (row.rm === true) raw.regular_missing = true;
  if (row.rfr != null) raw.regular_from_review = row.rfr;
  return {
    id: row.id,
    scraped_at: row.scraped_at,
    status: row.status,
    price: row.price,
    list_price: row.list_price,
    promotion_1: row.promotion_1,
    raw_data: raw,
  };
}

interface Change {
  row: Row;
  chain: string;
  ean: string | null;
  decision: Exclude<RegularDecision, { kind: 'as_scraped' }>;
  listPrice: number | null;
  offerPrice1: number | null;
}

async function loadChain(chain: string): Promise<{ rows: Row[]; productBySp: Map<string, { product: string; ean: string | null }> }> {
  const maps: Array<{ id: string; product_id: string; products: { ean: string | null } | null }> = [];
  for (let from = 0; ; from += PAGE) {
    const data = await withRetry(`mappings ${chain}`, () =>
      db
        .from('supermarket_products')
        .select('id, product_id, products(ean)')
        .eq('supermarket_id', chain)
        .eq('is_active', true)
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1),
    );
    maps.push(...((data ?? []) as unknown as typeof maps));
    if (!data || data.length < PAGE) break;
  }
  const productBySp = new Map(maps.map((m) => [m.id, { product: m.product_id, ean: m.products?.ean ?? null }]));
  const since = new Date(Date.parse(`${fromDate}T00:00:00Z`) - REGULAR_LOOKBACK_DAYS * 86_400_000).toISOString();
  const rows: Row[] = [];
  for (let i = 0; i < maps.length; i += ID_CHUNK) {
    const ids = maps.slice(i, i + ID_CHUNK).map((m) => m.id);
    let lastId = 0;
    for (;;) {
      const data = (await withRetry(`rows ${chain} ${i}`, () => {
        let q = db
          .from('price_snapshots')
          .select(COLS)
          .in('supermarket_product_id', ids)
          .gt('id', lastId)
          .gte('scraped_at', since)
          .order('id', { ascending: true })
          .limit(PAGE);
        if (toDate) q = q.lte('scraped_at', `${toDate}T23:59:59.999Z`);
        return q;
      })) as unknown as Row[];
      if (!data || data.length === 0) break;
      rows.push(...data);
      lastId = data[data.length - 1]!.id;
      if (data.length < PAGE) break;
    }
  }
  return { rows, productBySp };
}

/** The product's previous web row with a price, as this run leaves it (its regular may be inferred). */
interface PrevPrice {
  scrapedAt: string;
  price: number;
  regular: number | null;
}

const UNREAD_CARRY_DAYS = 3;

/**
 * Super Mami before the adapter marked unread pages: the row carries, without
 * a struck price, the price that was the offer on the previous row.
 */
function unreadBeforeMark(row: Row, price: number, listPrice: number | null, prev: PrevPrice | null): boolean {
  if (row.pb === 'unread') return true;
  if (listPrice != null || !prev || prev.regular == null || !(prev.regular > prev.price + 0.005)) return false;
  if (Math.abs(prev.price - price) > 0.005) return false;
  const days = (Date.parse(row.scraped_at) - Date.parse(prev.scrapedAt)) / 86_400_000;
  return days > 0 && days <= UNREAD_CARRY_DAYS;
}

function decide(
  chain: string,
  row: Row,
  history: ReturnType<typeof pickLastRegular>,
  prev: PrevPrice | null = null,
): Change['decision'] | null {
  if (row.status !== 'ok' || row.rfh != null || row.rm === true || row.rfr != null) return null;
  const price = num(row.price);
  if (price === null || price <= 0) return null;
  const listPrice = num(row.list_price);
  let d: RegularDecision;
  if (row.source && FLYER_SOURCES.has(row.source)) {
    d = decideFlyerRegular({ selling: price, listPrice, history });
  } else if (!row.source && WEB_REGULAR_POLICIES[chain]) {
    const promotions = Array.isArray(row.promotions) ? (row.promotions as Promotion[]) : [];
    const policy = WEB_REGULAR_POLICIES[chain]!;
    const pageUnread = policy.onlyWhenPageUnread ? unreadBeforeMark(row, price, listPrice, prev) : false;
    d = decideWebRegular({ price, listPrice, promotions, policy, history, pageUnread });
  } else {
    return null;
  }
  return d.kind === 'as_scraped' ? null : d;
}

/** Argentina calendar day of a timestamp (UTC-3, no daylight saving). */
const arDay = (iso: string): string => new Date(Date.parse(iso) - 3 * 3600_000).toISOString().slice(0, 10);

/** Offers reviewed by hand: `EAN,YYYY-MM-DD` per drop, or a bare EAN for all of them. */
function readDropsFile(path: string): { products: Set<string>; drops: Set<string> } {
  const products = new Set<string>();
  const drops = new Set<string>();
  readFileSync(path, 'utf8')
    .split('\n')
    .forEach((line, i) => {
      const text = line.replace(/#.*/, '').trim();
      if (!text) return;
      const [ean = '', day, extra] = text.split(',').map((x) => x.trim());
      if (!/^\d{8,14}$/.test(ean) || extra !== undefined || (day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(day))) {
        throw new Error(`${path}:${i + 1}: expected EAN or EAN,YYYY-MM-DD, got "${line}"`);
      }
      if (day === undefined) products.add(ean);
      else drops.add(`${ean},${day}`);
    });
  return { products, drops };
}

async function main(): Promise<void> {
  const log = openChangeLog('backfill-regular-history', { apply });
  if (includeDrops && dropsFile) throw new Error('use --drops or --drops-file, not both');
  const reviewed = dropsFile ? readDropsFile(dropsFile) : null;
  const matched = new Set<string>();
  const absorbed = new Set<string>();
  // Regular rows whose drop was applied: later drops against the same regular go with it.
  const openOffers = new Set<number>();
  const applyDrop = (ean: string | null, row: Row, mark: { snapshot_id: number }): boolean => {
    if (includeDrops) return true;
    if (!reviewed || ean == null) return false;
    const key = `${ean},${arDay(row.scraped_at)}`;
    if (openOffers.has(mark.snapshot_id)) {
      if (reviewed.drops.has(key)) absorbed.add(key);
      return true;
    }
    const hit = reviewed.products.has(ean) || reviewed.drops.has(key);
    if (hit) {
      matched.add(reviewed.drops.has(key) ? key : ean);
      openOffers.add(mark.snapshot_id);
    }
    return hit;
  };
  const dropsLabel = includeDrops
    ? 'all drops'
    : reviewed
      ? `reviewed drops (${reviewed.drops.size} + ${reviewed.products.size} whole products)`
      : 'drops logged only';
  console.log(
    `regular history backfill | ${chains.join(',')} | ${fromDate}..${toDate ?? 'now'} | ${dropsLabel} | ${apply ? 'APPLY' : 'dry-run'}`,
  );
  const stats: Record<string, Record<string, number>> = {};
  const changes: Change[] = [];
  const dropCandidates: Change[] = [];

  for (const chain of chains) {
    const { rows, productBySp } = await loadChain(chain);
    const byProduct = new Map<string, Row[]>();
    for (const row of rows) {
      const p = productBySp.get(row.supermarket_product_id);
      if (!p) continue;
      const list = byProduct.get(p.product) ?? [];
      list.push(row);
      byProduct.set(p.product, list);
    }
    const s: Record<string, number> = (stats[chain] = {
      rows: rows.length,
      flyer_single_price: 0,
      offer_badge: 0,
      drop_without_struck: 0,
      missing: 0,
    });
    for (const productRows of byProduct.values()) {
      productRows.sort((a, b) => Date.parse(a.scraped_at) - Date.parse(b.scraped_at) || a.id - b.id);
      const seen: RegularCandidate[] = [];
      let prev: PrevPrice | null = null;
      for (const row of productRows) {
        const inWindow = row.scraped_at >= fromDate;
        const history = pickLastRegular(seen, new Date(row.scraped_at));
        const decision: Change['decision'] | null = inWindow ? decide(chain, row, history, prev) : null;
        let regularAfter = num(row.list_price);
        const sp = productBySp.get(row.supermarket_product_id);
        if (
          decision &&
          decision.kind === 'from_history' &&
          decision.mark.reason === 'drop_without_struck' &&
          !applyDrop(sp?.ean ?? null, row, decision.mark)
        ) {
          dropCandidates.push({ row, chain, ean: sp?.ean ?? null, decision, listPrice: decision.listPrice, offerPrice1: null });
          s.drop_candidates = (s.drop_candidates ?? 0) + 1;
        } else if (decision) {
          const price = num(row.price)!;
          const listPrice: number | null = decision.kind === 'from_history' ? decision.listPrice : null;
          let offerPrice1: number | null;
          if (row.source && FLYER_SOURCES.has(row.source)) {
            offerPrice1 = num(row.offer_price_1) ?? price;
          } else {
            const promotions = Array.isArray(row.promotions) ? (row.promotions as Promotion[]) : [];
            offerPrice1 = flattenPromotions(promotions, price, listPrice).offer_price_1;
          }
          changes.push({ row, chain, ean: sp?.ean ?? null, decision, listPrice, offerPrice1 });
          if (decision.kind === 'missing') s.missing = (s.missing ?? 0) + 1;
          else s[decision.mark.reason] = (s[decision.mark.reason] ?? 0) + 1;
          // From here on the row carries its flag, so it never proves a regular.
          if (decision.kind === 'from_history') row.rfh = decision.mark;
          else row.rm = true;
          regularAfter = listPrice;
        }
        seen.push(asCandidate(row));
        const priceNow = num(row.price);
        if (!row.source && row.status === 'ok' && priceNow !== null && priceNow > 0) {
          prev = { scrapedAt: row.scraped_at, price: priceNow, regular: regularAfter };
        }
      }
    }
    console.log(`${chain}: ${JSON.stringify(s)}`);
  }

  for (const c of dropCandidates) {
    if (c.decision.kind !== 'from_history') continue;
    log.write({
      table: 'price_snapshots',
      id: c.row.id,
      before: { list_price: num(c.row.list_price), offer_price_1: num(c.row.offer_price_1) },
      after: { unchanged: true, regular_if_offer: c.decision.listPrice },
      reason: 'drop_candidate',
      context: { chain: c.chain, ean: c.ean, scraped_at: c.row.scraped_at, price: num(c.row.price), regular_from: c.decision.mark.scraped_at },
    });
  }

  for (const c of changes) {
    const marks =
      c.decision.kind === 'from_history' ? { regular_from_history: c.decision.mark } : { regular_missing: true };
    log.write({
      table: 'price_snapshots',
      id: c.row.id,
      before: { list_price: num(c.row.list_price), offer_price_1: num(c.row.offer_price_1) },
      after: { list_price: c.listPrice, offer_price_1: c.offerPrice1, raw_data: marks },
      reason: c.decision.kind === 'missing' ? 'regular_missing' : c.decision.mark.reason,
      context: {
        chain: c.chain,
        ean: c.ean,
        scraped_at: c.row.scraped_at,
        price: num(c.row.price),
        promotion_1: c.row.promotion_1,
        source: c.row.source ?? 'web',
      },
    });
  }

  let applied = 0;
  if (apply) {
    await forEachLimit(changes, UPDATE_CONCURRENCY, async (c) => {
      const current = await withRetry(`raw ${c.row.id}`, () =>
        db.from('price_snapshots').select('raw_data').eq('id', c.row.id).single(),
      );
      const raw = ((current as { raw_data: Record<string, unknown> | null }).raw_data ?? {}) as Record<string, unknown>;
      if (raw.regular_from_history != null || raw.regular_missing === true || raw.regular_from_review != null) return;
      const marks =
        c.decision.kind === 'from_history' ? { regular_from_history: c.decision.mark } : { regular_missing: true };
      await withRetry(`update ${c.row.id}`, () =>
        db
          .from('price_snapshots')
          .update({ list_price: c.listPrice, offer_price_1: c.offerPrice1, raw_data: { ...raw, ...marks } })
          .eq('id', c.row.id),
      );
      applied++;
    });
  }

  if (reviewed) {
    const inside = [...absorbed].filter((k) => !matched.has(k));
    const unmatched = [...reviewed.drops, ...reviewed.products].filter((k) => !matched.has(k) && !absorbed.has(k));
    if (inside.length > 0) console.log(`drops file lines inside an earlier offer, applied with it: ${inside.join(' | ')}`);
    if (unmatched.length > 0) console.warn(`drops file lines that matched no drop: ${unmatched.join(' | ')}`);
  }

  await log.close();
  console.log(
    JSON.stringify({ changes: changes.length, dropCandidates: dropCandidates.length, applied, log: log.path, mode: apply ? 'apply' : 'dry-run' }),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
