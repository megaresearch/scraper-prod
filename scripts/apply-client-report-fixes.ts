/**
 * One-shot corrections from the December 2026 client report, besides the
 * Carrefour promo re-slot (scripts/backfill-carrefour-promos.ts):
 *
 *   - Maxi Carrefour: where the saved HTML has a flyer badge or a struck
 *     regular, fill promotion_1 / list_price. Never invent a regular that
 *     the page did not show.
 *   - Makro Ayudín gel 1.5 L on 2026-11-02: the flyer review has regular
 *     $7406 and offer $5999, but the published in-store row only has $5999.
 *   - Limpialin 7798238110327: catalog extra says format 700 and description 1 L.
 *   - Catalog EANs whose brand/category/format drifted from the official list.
 *
 *   npx tsx --env-file=.env scripts/apply-client-report-fixes.ts [--apply]
 */
import { db, fetchAllPages, fetchInChunks } from '../src/shared/db.js';
import { extractMaxiCarrefourOffer } from '../src/adapters/maxi-carrefour.js';
import { lookupTaxonomy } from '../src/shared/taxonomy.js';
import { openChangeLog } from './lib/changeLog.js';

const apply = process.argv.includes('--apply');
// Every row this script changes, before and after (correcciones/, gitignored).
const changeLog = openChangeLog('apply-client-report-fixes', { apply });

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Supabase drops long scans. A dropped page is safe to retry; the writes are idempotent. */
async function resilient<T>(
  label: string,
  run: () => PromiseLike<{ data: T; error: { message?: string } | null }>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { data, error } = await run();
      if (!error) return data;
      const msg = error.message ?? '';
      if (attempt >= 6 || !/ECONNRESET|terminated|fetch failed|socket|ETIMEDOUT|502|503|504/i.test(msg)) {
        throw error;
      }
      console.log(`retry ${attempt} ${label}: ${msg.slice(0, 140)}`);
      await sleep(1500 * attempt);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt >= 6 || !/ECONNRESET|terminated|fetch failed|socket|ETIMEDOUT/i.test(msg)) throw err;
      console.log(`retry ${attempt} ${label}: ${msg.slice(0, 140)}`);
      await sleep(1500 * attempt);
    }
  }
}

function emptyToNull(value: string | null | undefined): string | null {
  const v = value?.trim() ?? '';
  return v.length > 0 ? v : null;
}

async function backfillMaxi(): Promise<void> {
  const maps = await fetchAllPages<{ id: string }>((from, to) =>
    resilient(`maxi mappings ${from}`, () =>
      db.from('supermarket_products').select('id').eq('supermarket_id', 'maxi-carrefour').range(from, to),
    ).then((data) => ({ data, error: null })),
  );
  let scanned = 0;
  let changed = 0;
  let listFilled = 0;
  const byBadge = new Map<string, number>();
  const samples: string[] = [];
  let seen = 0;
  for (const map of maps) {
    seen++;
    if (seen % 20 === 0) console.log(`maxi ${seen}/${maps.length} changed ${changed}`);
    const rows = await fetchAllPages<{
      id: number;
      price: number | null;
      list_price: number | null;
      promotion_1: string | null;
      raw_data: { html?: string } | null;
    }>((from, to) =>
      resilient(`maxi snaps ${map.id} ${from}`, () =>
        db
          .from('price_snapshots')
          .select('id, price, list_price, promotion_1, raw_data')
          .eq('supermarket_product_id', map.id)
          .eq('status', 'ok')
          .range(from, to),
      ).then((data) => ({ data, error: null })),
    );
    for (const row of rows) {
      scanned++;
      const html = row.raw_data?.html;
      if (!html || row.price == null) continue;
      const offer = extractMaxiCarrefourOffer(html, Number(row.price));
      const patch: Record<string, unknown> = {};
      if (offer.saleName && !row.promotion_1) {
        patch.promotion_1 = offer.saleName;
        patch.promotions = [{ type: 'discount', description: offer.saleName }];
      }
      if (offer.listPrice != null && row.list_price == null) {
        patch.list_price = offer.listPrice;
      }
      if (Object.keys(patch).length === 0) continue;
      changed++;
      if (offer.saleName && !row.promotion_1) {
        byBadge.set(offer.saleName, (byBadge.get(offer.saleName) ?? 0) + 1);
      }
      if (patch.list_price != null) listFilled++;
      changeLog.write({
        table: 'price_snapshots',
        id: row.id,
        before: { promotion_1: row.promotion_1, list_price: row.list_price },
        after: patch,
        reason: 'maxi_carrefour_offer_from_html',
        context: { supermarket_product_id: map.id, price: row.price },
      });
      if (samples.length < 8) {
        samples.push(`#${row.id} ${JSON.stringify(patch)}`);
      }
      if (apply) {
        await resilient(`maxi update ${row.id}`, () =>
          db.from('price_snapshots').update(patch).eq('id', row.id),
        );
      }
    }
  }
  const badges = [...byBadge.entries()].sort((a, b) => b[1] - a[1]);
  console.log('MAXI', JSON.stringify({ scanned, changed, listFilled, badges, samples, apply }));
}

async function fixMakroGel(): Promise<void> {
  const prod = await db.from('products').select('id').eq('ean', '7793253003869').maybeSingle();
  if (prod.error) throw prod.error;
  if (!prod.data) {
    console.log('MAKRO product missing');
    return;
  }
  const maps = await db
    .from('supermarket_products')
    .select('id, metadata')
    .eq('product_id', prod.data.id)
    .eq('supermarket_id', 'makro');
  if (maps.error) throw maps.error;
  const instore = (maps.data ?? []).find(
    (m) => (m.metadata as { source?: string } | null)?.source === 'instore',
  );
  if (!instore) {
    console.log('MAKRO instore mapping missing');
    return;
  }
  const snaps = await db
    .from('price_snapshots')
    .select('id, price, list_price, offer_price_1, promotion_1, raw_data, scraped_at')
    .eq('supermarket_product_id', instore.id)
    .gte('scraped_at', '2026-11-02T00:00:00Z')
    .lt('scraped_at', '2026-11-03T03:00:00Z');
  if (snaps.error) throw snaps.error;
  console.log(
    'MAKRO rows',
    JSON.stringify(
      (snaps.data ?? []).map((s) => ({
        id: s.id,
        day: String(s.scraped_at).slice(0, 10),
        price: s.price,
        list: s.list_price,
        off: s.offer_price_1,
      })),
    ),
  );
  for (const row of snaps.data ?? []) {
    if (Number(row.price) !== 5999) continue;
    const raw = (row.raw_data as Record<string, unknown> | null) ?? {};
    const patch = {
      list_price: 7406,
      offer_price_1: 5999,
      raw_data: {
        ...raw,
        flyer_regular_from_review: 7406,
        flyer_offer_from_review: 5999,
      },
    };
    console.log('MAKRO patch', row.id, JSON.stringify(patch));
    if (row.list_price != null && Number(row.list_price) === 7406 && Number(row.offer_price_1) === 5999) continue;
    changeLog.write({
      table: 'price_snapshots',
      id: row.id,
      before: { list_price: row.list_price, offer_price_1: row.offer_price_1 },
      after: { list_price: patch.list_price, offer_price_1: patch.offer_price_1 },
      reason: 'makro_gel_flyer_review',
    });
    if (apply) {
      const { error } = await db.from('price_snapshots').update(patch).eq('id', row.id);
      if (error) throw error;
    }
  }
}

async function fixLimpialin(): Promise<void> {
  console.log('LIMPIALIN format 700 -> 1L');
  const before = await db.from('products').select('id, format').eq('ean', '7798238110327').maybeSingle();
  if (before.error) throw before.error;
  if (before.data && before.data.format !== '1L') {
    changeLog.write({
      table: 'products',
      id: before.data.id as string,
      before: { format: before.data.format },
      after: { format: '1L' },
      reason: 'limpialin_format',
      context: { ean: '7798238110327' },
    });
  }
  if (!apply) return;
  const extra = await db.from('catalog_extra_eans').update({ format: '1L' }).eq('ean', '7798238110327');
  if (extra.error) throw extra.error;
  const prod = await db.from('products').update({ format: '1L' }).eq('ean', '7798238110327');
  if (prod.error) throw prod.error;
}

async function homologateCatalog(): Promise<void> {
  const products = await fetchAllPages<{
    id: string;
    ean: string | null;
    brand: string | null;
    category: string | null;
    subcategory: string | null;
    manufacturer: string | null;
    format: string | null;
    variety: string | null;
    description_forms: string | null;
  }>((from, to) =>
    db
      .from('products')
      .select('id, ean, brand, category, subcategory, manufacturer, format, variety, description_forms')
      .not('ean', 'is', null)
      .range(from, to),
  );
  let changed = 0;
  const samples: string[] = [];
  for (const product of products) {
    if (!product.ean) continue;
    const tax = lookupTaxonomy(product.ean);
    if (!tax) continue;
    // The site name on this EAN is an Harpers refill, the official list says
    // Odex 1 L. The client has to decide which product the barcode is.
    if (product.ean === '7791905023197') continue;
    const next = {
      brand: emptyToNull(tax.brand),
      category: emptyToNull(tax.category),
      subcategory: emptyToNull(tax.subcategory),
      manufacturer: emptyToNull(tax.manufacturer),
      format: emptyToNull(tax.format),
      variety: emptyToNull(tax.variety),
      description_forms: emptyToNull(tax.descriptionForms),
    };
    const norm = (value: string | null): string | null => {
      const v = value?.trim() ?? '';
      return v.length > 0 ? v : null;
    };
    const same =
      norm(product.brand) === next.brand &&
      norm(product.category) === next.category &&
      norm(product.subcategory) === next.subcategory &&
      norm(product.manufacturer) === next.manufacturer &&
      norm(product.format) === next.format &&
      norm(product.variety) === next.variety &&
      norm(product.description_forms) === next.description_forms;
    if (same) continue;
    changed++;
    if (samples.length < 15) {
      const diffs: string[] = [];
      for (const key of Object.keys(next) as (keyof typeof next)[]) {
        const before = product[key] ?? null;
        if (before !== next[key]) diffs.push(`${key} "${before ?? ''}" -> "${next[key] ?? ''}"`);
      }
      samples.push(`${product.ean} ${diffs.join(' | ')}`);
    }
    changeLog.write({
      table: 'products',
      id: product.id,
      before: {
        brand: product.brand,
        category: product.category,
        subcategory: product.subcategory,
        manufacturer: product.manufacturer,
        format: product.format,
        variety: product.variety,
        description_forms: product.description_forms,
      },
      after: next,
      reason: 'catalog_homologation',
      context: { ean: product.ean },
    });
    if (apply) {
      const { error } = await db.from('products').update(next).eq('id', product.id);
      if (error) throw error;
    }
  }
  console.log('CATALOG', JSON.stringify({ changed, samples, apply }, null, 2));
}

async function listDuplicateMappings(): Promise<void> {
  const maps = await fetchAllPages<{
    id: string;
    product_id: string;
    supermarket_id: string;
    external_url: string | null;
    is_active: boolean;
    metadata: { source?: string } | null;
  }>((from, to) =>
    db
      .from('supermarket_products')
      .select('id, product_id, supermarket_id, external_url, is_active, metadata')
      .eq('is_active', true)
      .range(from, to),
  );
  const groups = new Map<string, typeof maps>();
  for (const m of maps) {
    if (m.metadata?.source === 'phantom') continue;
    const key = `${m.supermarket_id}|${m.product_id}|${m.metadata?.source ?? 'web'}`;
    const list = groups.get(key) ?? [];
    list.push(m);
    groups.set(key, list);
  }
  const productIds = [...new Set([...groups.values()].filter((g) => g.length > 1).flat().map((m) => m.product_id))];
  const products = await fetchInChunks<{ id: string; ean: string | null; name: string | null }>(productIds, (chunk) =>
    db.from('products').select('id, ean, name').in('id', chunk),
  );
  const byId = new Map(products.map((p) => [p.id, p]));
  console.log('DUPLICATE MAPPINGS');
  for (const [key, group] of groups) {
    if (group.length < 2) continue;
    const product = byId.get(group[0]!.product_id);
    console.log(
      JSON.stringify({
        key,
        ean: product?.ean,
        name: product?.name,
        urls: group.map((m) => m.external_url),
      }),
    );
  }
}

async function main(): Promise<void> {
  console.log(apply ? 'APPLY' : 'dry-run');
  await backfillMaxi();
  await fixMakroGel();
  await fixLimpialin();
  await homologateCatalog();
  await listDuplicateMappings();
  await changeLog.close();
  console.log(`change log: ${changeLog.path} (${changeLog.count} rows)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
