/**
 * Decision 3 backwards: rows where the source showed only the offer get the
 * chain's last regular of the previous 30 days, or the regular_missing flag.
 * Same rules as the writers (src/shared/regularPolicy.ts), in every chain:
 *
 *   - flyer rows (raw_data.source revista / revista-carry-forward) with a
 *     single price. Their regular is the one of the chain's store visit or
 *     web of that same day, also when it came after the flyer, or else the
 *     last of the 30 days before (`flyerRegularWindow`). Flyer rows already
 *     flagged are decided again with that rule (`refreshFlyerRow`,
 *     src/revistas/pricing.ts, the same the visit approval runs): the flyer
 *     is usually approved in the morning and the visit in the afternoon, so
 *     they carry the previous week's regular, or none (F5.1 of plan 3). A
 *     flyer price not below the regular of the day goes without an offer;
 *     Promoción_1 is not touched here (scripts/backfill-flyer-promo-text.ts,
 *     run after this one);
 *   - web rows with an offer badge in Promoción_1 and no struck price: a
 *     product promotion that gives no price ("En oferta", "Folleto Maxi",
 *     "Promoción");
 *   - web rows whose page with the struck price was not read, more than 3 %
 *     below the last regular. Rows of a chain whose adapter marks unread
 *     pages (`marksUnreadPriceBlock`, today Super Mami) written before the
 *     adapter marked them in production (`marksUnreadPriceBlockSince`) count
 *     as unread when they carry, without a struck price, the same price that
 *     was the offer on the previous row, at most 3 days before. Later rows
 *     without the mark had their page read and stay as they are
 *     (scripts/lib/unreadInference.ts).
 *
 * Every chain by default, and the rows of paused mappings too: they do not
 * reach the client today, but would come back uncorrected if the mapping is
 * reactivated. A paused mapping's rows prove a regular only for themselves,
 * never for another mapping: a mapping can be paused because it was wrong.
 *
 * Each product is walked in date order, so a regular inferred for one row is
 * never proof for a later one. Rows already flagged are left as they are, and
 * so are flyer rows whose regular the operator decided in the review
 * (raw_data.regular_from_review), which count as proof like the writers do.
 * History before --from counts as proof but is not changed.
 *
 * Except a flagged row whose regular came from a row that no longer proves
 * one (an "Ofertón - Solo por hoy" price, before every badge counted): it is
 * decided again as if it had no flag, and logged as `redo_<reason>`. If the
 * new decision is a drop without signal, it stays as it was.
 *
 * Drops without any signal (more than 10 % below the last regular, no struck
 * price, no product promotion) are only applied with --drops (all of them)
 * or --drops-file=PATH (the ones someone reviewed and called offers). Looking
 * back, many are lasting price cuts, not offers (on the dump of 2026-12-15:
 * 1,009 rows of 55 Maxi Carrefour products, a median of 16 days each), so by
 * default they go to the log as `drop_candidate` and stay as they are. Each
 * chain's drops also go to a list next to the log
 * (`<log>-bajas-<chain>.txt`), one line per drop, commented out: uncommenting
 * a line and passing the file as --drops-file applies that drop.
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
  DROP_REVIEW_PCT,
  REGULAR_LOOKBACK_DAYS,
  decideWebRegular,
  isWebSource,
  pickFlyerRegular,
  pickLastRegular,
  provenRegular,
  webDropFromHistory,
  type KnownRegular,
  type RegularCandidate,
  type RegularDecision,
} from '../src/shared/regularPolicy.js';
import { marksUnreadPriceBlock, unreadPriceBlockMarkedSince } from '../src/adapters/registry.js';
import { refreshFlyerRow, type FlyerRowPatch } from '../src/revistas/pricing.js';
import { countsAsUnread, type PrevPrice } from './lib/unreadInference.js';
import { openChangeLog } from './lib/changeLog.js';
import { argVal, forEachLimit, withRetry } from './lib/retry.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const apply = process.argv.includes('--apply');
const includeDrops = process.argv.includes('--drops');
const dropsFile = argVal('drops-file');
const fromDate = argVal('from') ?? '2026-07-31';
const toDate = argVal('to');
const chainsArg = argVal('chains')
  ?.split(',')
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
    offer_price_1: row.offer_price_1,
    raw_data: raw,
  };
}

interface Change {
  row: Row;
  chain: string;
  ean: string | null;
  /** `as_scraped` only for a redo: the flag goes and the row keeps its own price as the regular. */
  decision: RegularDecision;
  listPrice: number | null;
  offerPrice1: number | null;
  /** A flagged row decided again: what it carried before. */
  redoOf?: { snapshotId: number; listPrice: number | null; offerPrice1: number | null };
}

/** The reason a change goes to the log with. */
function changeReason(c: Change): string {
  const base = c.decision.kind === 'missing' ? 'regular_missing' : c.decision.kind === 'as_scraped' ? 'as_scraped' : c.decision.mark.reason;
  return c.redoOf ? `redo_${base}` : base;
}

/** The snapshot a flag's regular came from, or null. */
function markSnapshotId(rfh: unknown): number | null {
  const id = Number((rfh as { snapshot_id?: unknown } | null)?.snapshot_id);
  return Number.isFinite(id) && id > 0 ? id : null;
}

/** A flyer row decided again with the regular of its day (F5.1). */
interface FlyerChange {
  row: Row;
  chain: string;
  ean: string | null;
  patch: FlyerRowPatch;
  /** It carried a decision-3 flag already: decided again, not for the first time. */
  flagged: boolean;
  /** Decided with a regular of the flyer's own day it did not carry before. */
  sameDay: boolean;
}

const isFlyer = (row: Row): boolean => row.source != null && FLYER_SOURCES.has(row.source);

/** The decision-3 marks of a raw_data. */
function flagsOf(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (raw.regular_from_history != null) out.regular_from_history = raw.regular_from_history;
  if (raw.regular_missing === true) out.regular_missing = true;
  return out;
}

/** The reason a flyer change goes to the log with. */
function flyerReason(c: FlyerChange): string {
  const base = c.patch.source === 'history' ? 'flyer_single_price' : c.patch.source === 'missing' ? 'regular_missing' : 'as_scraped';
  return c.flagged ? `redo_${base}` : base;
}

interface Mapping {
  product: string;
  ean: string | null;
  active: boolean;
}

/** Every chain, unless --chains names some. */
async function loadChains(): Promise<string[]> {
  if (chainsArg && chainsArg.length > 0) return chainsArg;
  const data = (await withRetry('chains', () => db.from('supermarkets').select('id').order('id'))) as unknown as Array<{
    id: string;
  }>;
  return (data ?? []).map((c) => c.id);
}

async function loadChain(chain: string): Promise<{ rows: Row[]; mappingBySp: Map<string, Mapping> }> {
  const maps: Array<{ id: string; product_id: string; is_active: boolean; products: { ean: string | null } | null }> = [];
  for (let from = 0; ; from += PAGE) {
    const data = await withRetry(`mappings ${chain}`, () =>
      db
        .from('supermarket_products')
        .select('id, product_id, is_active, products(ean)')
        .eq('supermarket_id', chain)
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1),
    );
    maps.push(...((data ?? []) as unknown as typeof maps));
    if (!data || data.length < PAGE) break;
  }
  const mappingBySp = new Map<string, Mapping>(
    maps.map((m) => [m.id, { product: m.product_id, ean: m.products?.ean ?? null, active: m.is_active === true }]),
  );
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
  return { rows, mappingBySp };
}

function decide(
  row: Row,
  history: KnownRegular | null,
  prev: PrevPrice | null,
  unread: { marks: boolean; since: string | null },
): Exclude<RegularDecision, { kind: 'as_scraped' }> | null {
  if (row.status !== 'ok' || row.rfh != null || row.rm === true || row.rfr != null) return null;
  const price = num(row.price);
  if (price === null || price <= 0) return null;
  const listPrice = num(row.list_price);
  if (!isWebSource(row.source)) return null;
  const promotions = Array.isArray(row.promotions) ? (row.promotions as Promotion[]) : [];
  const pageUnread = countsAsUnread({
    priceBlock: row.pb,
    scrapedAt: row.scraped_at,
    price,
    listPrice,
    prev,
    marksUnread: unread.marks,
    markedSince: unread.since,
  });
  const web = { price, listPrice, promotions, pageUnread };
  const d: RegularDecision = decideWebRegular({ ...web, history });
  if (d.kind !== 'as_scraped') return d;
  return webDropFromHistory({ ...web, history });
}

/** The raw_data marks a decision leaves on the row. */
function marksOf(d: RegularDecision): Record<string, unknown> {
  if (d.kind === 'from_history') return { regular_from_history: d.mark };
  if (d.kind === 'missing') return { regular_missing: true };
  return {};
}

/** The later of two known regulars. */
function latest(a: KnownRegular | null, b: KnownRegular | null): KnownRegular | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(b.scrapedAt) > Date.parse(a.scrapedAt) ? b : a;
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

/**
 * One list per chain of the drops left as they are, next to the change log:
 * a line per drop (its first day), commented out, so the file works as
 * --drops-file once the lines that are offers are uncommented.
 */
function writeDropLists(logPath: string, drops: Change[]): string[] {
  type Drop = { ean: string; first: Row; regular: number; regularFrom: string };
  const byChain = new Map<string, Map<string, Drop>>();
  for (const c of drops) {
    if (c.decision.kind !== 'from_history' || c.ean == null) continue;
    const list = byChain.get(c.chain) ?? new Map<string, Drop>();
    byChain.set(c.chain, list);
    // A drop left as it is proves its own price, so it is one row: one line per EAN and day.
    const key = `${c.ean}|${arDay(c.row.scraped_at)}`;
    if (list.has(key)) continue;
    list.set(key, {
      ean: c.ean,
      first: c.row,
      regular: c.decision.mark.regular,
      regularFrom: arDay(c.decision.mark.scraped_at),
    });
  }
  const base = join(dirname(logPath), basename(logPath, '.jsonl'));
  const paths: string[] = [];
  for (const [chain, list] of [...byChain].sort(([a], [b]) => a.localeCompare(b))) {
    const lines = [...list.values()]
      .sort((a, b) => a.ean.localeCompare(b.ean) || a.first.scraped_at.localeCompare(b.first.scraped_at))
      .map(
        (d) => `# ${d.ean},${arDay(d.first.scraped_at)}  # ${num(d.first.price)} contra ${d.regular} del ${d.regularFrom}`,
      );
    const path = `${base}-bajas-${chain}.txt`;
    writeFileSync(
      path,
      [
        `# Bajas sin señal en ${chain}: el precio quedó más de ${DROP_REVIEW_PCT} % debajo del último regular,`,
        '# sin precio tachado ni promoción. Pueden ser ofertas o precios nuevos, y se dejaron como estaban.',
        '# Para aplicar una como oferta, sacale el "# " del principio y pasá este archivo con --drops-file.',
        '# Formato: EAN,primer día de la baja (Argentina). Lo que sigue al segundo # es para leer.',
        ...lines,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    paths.push(path);
  }
  return paths;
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
  const chains = await loadChains();
  console.log(
    `regular history backfill | ${chainsArg ? chains.join(',') : `all ${chains.length} chains`} | ${fromDate}..${toDate ?? 'now'} | ${dropsLabel} | ${apply ? 'APPLY' : 'dry-run'}`,
  );
  const stats: Record<string, Record<string, number>> = {};
  const changes: Change[] = [];
  const flyerChanges: FlyerChange[] = [];
  const dropCandidates: Change[] = [];

  for (const chain of chains) {
    const { rows, mappingBySp } = await loadChain(chain);
    // From the adapter, not from the rows: before the adapter that marks them
    // is deployed, the chain has no marked row at all.
    const marksUnread = marksUnreadPriceBlock(chain) || rows.some((r) => r.pb === 'unread');
    // After this instant a row without the mark had its page read (17/12/2026:
    // 41 Super Mami rows of that day were inferred unread before this check).
    const unread = { marks: marksUnread, since: unreadPriceBlockMarkedSince(chain) };
    const byProduct = new Map<string, Row[]>();
    for (const row of rows) {
      const m = mappingBySp.get(row.supermarket_product_id);
      if (!m) continue;
      const list = byProduct.get(m.product) ?? [];
      list.push(row);
      byProduct.set(m.product, list);
    }
    const s: Record<string, number> = (stats[chain] = {
      rows: rows.length,
      flyer_single_price: 0,
      offer_badge: 0,
      page_unread: 0,
      drop_without_struck: 0,
      missing: 0,
      paused: 0,
    });
    for (const productRows of byProduct.values()) {
      productRows.sort((a, b) => Date.parse(a.scraped_at) - Date.parse(b.scraped_at) || a.id - b.id);
      // Proof of a regular: rows of active mappings, and a paused mapping's own rows for itself.
      const seenActive: RegularCandidate[] = [];
      const seenPaused = new Map<string, RegularCandidate[]>();
      const prevBySp = new Map<string, PrevPrice>();
      // Whether each row walked so far proves a regular, for the flags whose proof no longer counts.
      const proves = new Map<number, boolean>();
      // Flyer rows wait for the end of their day: their regular is the one of
      // that day, also when it came after them. A flyer row never proves a
      // regular it is decided on (only a printed one or the operator's, which
      // are not decided), so waiting changes no proof.
      let pendingFlyers: Row[] = [];
      const decideFlyers = (untilDay: string | null): void => {
        const later: Row[] = [];
        for (const f of pendingFlyers) {
          if (untilDay !== null && arDay(f.scraped_at) >= untilDay) {
            later.push(f);
            continue;
          }
          const sp = f.supermarket_product_id;
          const mapping = mappingBySp.get(sp)!;
          const at = new Date(f.scraped_at);
          const history = mapping.active
            ? pickFlyerRegular(seenActive, at)
            : latest(pickFlyerRegular(seenActive, at), pickFlyerRegular(seenPaused.get(sp) ?? [], at));
          const raw: Record<string, unknown> = { source: f.source };
          if (f.rfh != null) raw.regular_from_history = f.rfh;
          if (f.rm === true) raw.regular_missing = true;
          if (f.rfr != null) raw.regular_from_review = f.rfr;
          const patch = refreshFlyerRow({
            row: { price: f.price ?? 0, list_price: f.list_price, offer_price_1: f.offer_price_1, promotion_1: f.promotion_1, raw_data: raw },
            history,
          });
          if (!patch) continue;
          const flagged = f.rfh != null || f.rm === true;
          const sameDay =
            history !== null &&
            arDay(history.scrapedAt) === arDay(f.scraped_at) &&
            markSnapshotId(f.rfh) !== history.snapshotId;
          flyerChanges.push({ row: f, chain, ean: mapping.ean, patch, flagged, sameDay });
          const key = flagged ? 'flyer_redo' : patch.source === 'missing' ? 'missing' : 'flyer_single_price';
          s[key] = (s[key] ?? 0) + 1;
          if (sameDay) s.flyer_same_day = (s.flyer_same_day ?? 0) + 1;
          if (!mapping.active) s.paused = (s.paused ?? 0) + 1;
        }
        pendingFlyers = later;
      };
      for (const row of productRows) {
        decideFlyers(arDay(row.scraped_at));
        const sp = row.supermarket_product_id;
        const mapping = mappingBySp.get(sp)!;
        const inWindow = row.scraped_at >= fromDate;
        if (isFlyer(row)) {
          if (inWindow && row.status === 'ok' && row.rfr == null) pendingFlyers.push(row);
          const candidate = asCandidate(row);
          proves.set(row.id, provenRegular(candidate) !== null);
          if (mapping.active) seenActive.push(candidate);
          else {
            const own = seenPaused.get(sp) ?? [];
            own.push(candidate);
            seenPaused.set(sp, own);
          }
          continue;
        }
        const at = new Date(row.scraped_at);
        const history = mapping.active
          ? pickLastRegular(seenActive, at)
          : latest(pickLastRegular(seenActive, at), pickLastRegular(seenPaused.get(sp) ?? [], at));
        const prev = prevBySp.get(sp) ?? null;
        const staleId = inWindow && row.rfr == null ? markSnapshotId(row.rfh) : null;
        if (staleId !== null && proves.get(staleId) === false) {
          // Decided again, without its flag and with no struck price (it had none: the flag says so).
          const fresh: Row = { ...row, rfh: null, list_price: null };
          const again = decide(fresh, history, prev, unread);
          const sameMark = again?.kind === 'from_history' && again.mark.snapshot_id === staleId;
          const isDrop = again?.kind === 'from_history' && again.mark.reason === 'drop_without_struck';
          if (isDrop) {
            s.redo_kept = (s.redo_kept ?? 0) + 1;
          } else if (!sameMark) {
            const decision: RegularDecision = again ?? { kind: 'as_scraped' };
            const price = num(row.price)!;
            const listPrice = decision.kind === 'from_history' ? decision.listPrice : null;
            const offerPrice1 = flattenPromotions(
              Array.isArray(row.promotions) ? (row.promotions as Promotion[]) : [],
              price,
              listPrice,
              { regularMissing: decision.kind === 'missing' },
            ).offer_price_1;
            changes.push({
              row,
              chain,
              ean: mapping.ean,
              decision,
              listPrice,
              offerPrice1,
              redoOf: { snapshotId: staleId, listPrice: num(row.list_price), offerPrice1: num(row.offer_price_1) },
            });
            s.redo = (s.redo ?? 0) + 1;
            row.rfh = decision.kind === 'from_history' ? decision.mark : null;
            row.rm = decision.kind === 'missing' ? true : null;
            row.list_price = listPrice;
            row.offer_price_1 = offerPrice1;
          }
        }
        const decision = inWindow ? decide(row, history, prev, unread) : null;
        let regularAfter = num(row.list_price);
        if (
          decision &&
          decision.kind === 'from_history' &&
          decision.mark.reason === 'drop_without_struck' &&
          !applyDrop(mapping.ean, row, decision.mark)
        ) {
          dropCandidates.push({ row, chain, ean: mapping.ean, decision, listPrice: decision.listPrice, offerPrice1: null });
          s.drop_candidates = (s.drop_candidates ?? 0) + 1;
        } else if (decision) {
          const price = num(row.price)!;
          const listPrice: number | null = decision.kind === 'from_history' ? decision.listPrice : null;
          const promotions = Array.isArray(row.promotions) ? (row.promotions as Promotion[]) : [];
          const offerPrice1 = flattenPromotions(promotions, price, listPrice, {
            regularMissing: decision.kind === 'missing',
          }).offer_price_1;
          changes.push({ row, chain, ean: mapping.ean, decision, listPrice, offerPrice1 });
          if (decision.kind === 'missing') s.missing = (s.missing ?? 0) + 1;
          else s[decision.mark.reason] = (s[decision.mark.reason] ?? 0) + 1;
          if (!mapping.active) s.paused = (s.paused ?? 0) + 1;
          // From here on the row carries its flag, so it never proves a regular.
          if (decision.kind === 'from_history') row.rfh = decision.mark;
          else row.rm = true;
          regularAfter = listPrice;
        }
        const candidate = asCandidate(row);
        proves.set(row.id, provenRegular(candidate) !== null);
        if (mapping.active) seenActive.push(candidate);
        else {
          const own = seenPaused.get(sp) ?? [];
          own.push(candidate);
          seenPaused.set(sp, own);
        }
        const priceNow = num(row.price);
        if (isWebSource(row.source) && row.status === 'ok' && priceNow !== null && priceNow > 0) {
          prevBySp.set(sp, { scrapedAt: row.scraped_at, price: priceNow, regular: regularAfter });
        }
      }
      decideFlyers(null);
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
  const dropLists = writeDropLists(log.path, dropCandidates);

  for (const c of changes) {
    log.write({
      table: 'price_snapshots',
      id: c.row.id,
      before: c.redoOf
        ? { list_price: c.redoOf.listPrice, offer_price_1: c.redoOf.offerPrice1, regular_from_snapshot: c.redoOf.snapshotId }
        : { list_price: num(c.row.list_price), offer_price_1: num(c.row.offer_price_1) },
      after: { list_price: c.listPrice, offer_price_1: c.offerPrice1, raw_data: marksOf(c.decision) },
      reason: changeReason(c),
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

  for (const c of flyerChanges) {
    log.write({
      table: 'price_snapshots',
      id: c.row.id,
      before: {
        list_price: num(c.row.list_price),
        offer_price_1: num(c.row.offer_price_1),
        raw_data: flagsOf({ regular_from_history: c.row.rfh, regular_missing: c.row.rm }),
      },
      after: { list_price: c.patch.list_price, offer_price_1: c.patch.offer_price_1, raw_data: flagsOf(c.patch.raw_data) },
      reason: flyerReason(c),
      context: {
        chain: c.chain,
        ean: c.ean,
        scraped_at: c.row.scraped_at,
        price: num(c.row.price),
        promotion_1: c.row.promotion_1,
        source: c.row.source,
        same_day: c.sameDay,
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
      if (raw.regular_from_review != null) return;
      if (c.redoOf) {
        // Only if the row still carries the flag this run decided again.
        if (markSnapshotId(raw.regular_from_history) !== c.redoOf.snapshotId) return;
      } else if (raw.regular_from_history != null || raw.regular_missing === true) {
        return;
      }
      const { regular_from_history: _rfh, regular_missing: _rm, ...rest } = raw;
      void _rfh;
      void _rm;
      await withRetry(`update ${c.row.id}`, () =>
        db
          .from('price_snapshots')
          .update({ list_price: c.listPrice, offer_price_1: c.offerPrice1, raw_data: { ...rest, ...marksOf(c.decision) } })
          .eq('id', c.row.id),
      );
      applied++;
    });
    await forEachLimit(flyerChanges, UPDATE_CONCURRENCY, async (c) => {
      const current = await withRetry(`raw ${c.row.id}`, () =>
        db.from('price_snapshots').select('raw_data').eq('id', c.row.id).single(),
      );
      const raw = ((current as { raw_data: Record<string, unknown> | null }).raw_data ?? {}) as Record<string, unknown>;
      // Only if the row still carries the flags this run read.
      if (raw.regular_from_review != null) return;
      if (markSnapshotId(raw.regular_from_history) !== markSnapshotId(c.row.rfh)) return;
      if ((raw.regular_missing === true) !== (c.row.rm === true)) return;
      const { regular_from_history: _rfh, regular_missing: _rm, ...rest } = raw;
      void _rfh;
      void _rm;
      await withRetry(`update ${c.row.id}`, () =>
        db
          .from('price_snapshots')
          .update({
            list_price: c.patch.list_price,
            offer_price_1: c.patch.offer_price_1,
            raw_data: { ...rest, ...flagsOf(c.patch.raw_data) },
          })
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
    JSON.stringify({
      changes: changes.length + flyerChanges.length,
      flyerChanges: flyerChanges.length,
      dropCandidates: dropCandidates.length,
      applied,
      log: log.path,
      dropLists,
      mode: apply ? 'apply' : 'dry-run',
    }),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
