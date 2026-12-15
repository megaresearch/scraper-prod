/**
 * One spelling per brand and category in the products already stored (list 4
 * of the December 2026 client report, decided: the listing's spelling).
 *
 * New and edited products already go through normalizeProductLabels
 * (src/shared/productLabels.ts). The rows stored before it still carry the
 * same label written several ways ("Ayudin", "AYUDÍN", "Ayudín"). This script
 * only touches those labels: a value with more than one spelling among the
 * products (case, accents and spaces ignored) becomes the one
 * normalizeProductLabels gives, the listing's spelling, or the value
 * upper-cased when the listing does not have it (HARPERS). A label with a
 * single spelling is left as it is, even when it is not upper-case.
 *
 * Every changed product goes to the change log (correcciones/), in a dry run
 * too.
 *
 *   npx tsx --env-file=.env scripts/unify-product-labels.ts [--apply]
 */
import { db, fetchAllPages } from '../src/shared/db.js';
import { normalizeProductLabels } from '../src/shared/productLabels.js';
import { openChangeLog } from './lib/changeLog.js';

const apply = process.argv.includes('--apply');
const changeLog = openChangeLog('unify-product-labels', { apply });

type Field = 'brand' | 'category';

interface ProductRow {
  id: string;
  ean: string | null;
  name: string | null;
  brand: string | null;
  category: string | null;
}

/** The key two spellings of one label share: upper case, no accents, single spaces. */
function foldKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

/** For each label written more than one way, the spelling it goes to. */
function targets(products: ProductRow[], field: Field): Map<string, string> {
  const spellings = new Map<string, Set<string>>();
  for (const p of products) {
    const value = p[field];
    if (!value || !value.trim()) continue;
    const key = foldKey(value);
    const set = spellings.get(key) ?? new Set<string>();
    set.add(value);
    spellings.set(key, set);
  }
  const out = new Map<string, string>();
  for (const [key, set] of spellings) {
    if (set.size < 2) continue;
    const [any] = [...set];
    const target = normalizeProductLabels({ [field]: any } as Record<Field, string>)[field];
    if (target) out.set(key, target);
  }
  return out;
}

async function main(): Promise<void> {
  const products = await fetchAllPages<ProductRow>((from, to) =>
    db.from('products').select('id, ean, name, brand, category').order('id').range(from, to),
  );
  const byField: Record<Field, Map<string, string>> = {
    brand: targets(products, 'brand'),
    category: targets(products, 'category'),
  };

  const summary = new Map<string, number>();
  let changed = 0;
  for (const p of products) {
    const after: Partial<Record<Field, string>> = {};
    for (const field of ['brand', 'category'] as const) {
      const value = p[field];
      if (!value) continue;
      const target = byField[field].get(foldKey(value));
      if (target && target !== value) {
        after[field] = target;
        const label = `${field} ${value} -> ${target}`;
        summary.set(label, (summary.get(label) ?? 0) + 1);
      }
    }
    if (Object.keys(after).length === 0) continue;
    changed++;
    const before = Object.fromEntries(Object.keys(after).map((f) => [f, p[f as Field]]));
    changeLog.write({
      table: 'products',
      id: p.id,
      before,
      after,
      reason: 'label_spelling',
      context: { ean: p.ean, name: p.name },
    });
    if (apply) {
      const { error } = await db.from('products').update(after).eq('id', p.id);
      if (error) throw error;
    }
  }

  for (const field of ['brand', 'category'] as const) {
    console.log(`${field}: ${byField[field].size} labels written more than one way`);
  }
  for (const [label, n] of [...summary].sort()) console.log(`  ${label}: ${n}`);
  console.log(`${changed} products ${apply ? 'updated' : 'would change'} (change log: ${changeLog.path})`);
  await changeLog.close();
}

main().catch(async (err) => {
  console.error(err);
  await changeLog.close().catch(() => undefined);
  process.exit(1);
});
