/**
 * Re-point or pause the web mappings listed in a plan file: the repeated EANs
 * at one chain that the team already decided on (item 6 of the December 2026
 * marketing review).
 *
 *   npx tsx --env-file=.env scripts/fix-mappings.ts --plan <file.json> [--apply]
 *
 * The plan names client products, so it lives outside the repo (next to the
 * change log, in CORRECCIONES_DIR). It is a JSON array of:
 *
 *   { "supermarket_id": "<chain id>", "external_id": "<chain product id>",
 *     "ean_actual": "<EAN the mapping carries today>",
 *     "accion": "remap" | "pause",
 *     "ean_nuevo": "<EAN it should carry>",   // remap only
 *     "motivo": "<short reference>" }         // optional, for the report
 *
 * - remap re-points supermarket_products.product_id to the master that carries
 *   ean_nuevo. Snapshots key on the mapping, so its whole history moves with
 *   it. Unlike bindMappingToEan (src/ingest/bindEan.ts) it never stamps an EAN
 *   onto the current master, which still has the right mapping, and never
 *   deletes it: the target master must already exist.
 * - pause sets is_active = false: the daily run skips the mapping and the
 *   client view hides its history. Reversible with PATCH
 *   /v1/supermarket-products/:id { is_active: true }.
 *
 * Every entry is checked before anything is written: the mapping exists and is
 * a web mapping, its product carries ean_actual, the target master exists and
 * has no other active web mapping at that chain. With any entry failing,
 * --apply writes nothing. Every change goes to the change log, in a dry run
 * too.
 */
import { readFileSync } from 'node:fs';
import { db } from '../src/shared/db.js';
import { isWebMapping } from '../src/discovery/origins.js';
import { findActiveWebMapping } from '../src/ingest/webMapping.js';
import { openChangeLog } from './lib/changeLog.js';

interface PlanEntry {
  supermarket_id: string;
  external_id: string;
  ean_actual: string;
  accion: 'remap' | 'pause';
  ean_nuevo?: string;
  motivo?: string;
}

interface Checked {
  entry: PlanEntry;
  mappingId?: string;
  productId?: string;
  isActive?: boolean;
  siteName?: string | null;
  snapshots?: number;
  targetId?: string;
  targetName?: string;
  /** Nothing to write: already paused, or already on the target. */
  noop?: boolean;
  warnings: string[];
  problem?: string;
}

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const planPath = args[args.indexOf('--plan') + 1];
if (!args.includes('--plan') || !planPath || planPath.startsWith('--')) {
  console.error('usage: scripts/fix-mappings.ts --plan <file.json> [--apply]');
  process.exit(2);
}

function readPlan(path: string): PlanEntry[] {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('the plan must be a JSON array');
  return parsed.map((raw, i) => {
    const e = raw as Partial<PlanEntry>;
    const where = `plan entry ${i + 1}`;
    if (!e.supermarket_id || !e.external_id || !e.ean_actual) {
      throw new Error(`${where}: supermarket_id, external_id and ean_actual are required`);
    }
    if (e.accion !== 'remap' && e.accion !== 'pause') {
      throw new Error(`${where}: accion must be "remap" or "pause"`);
    }
    if (e.accion === 'remap' && !e.ean_nuevo) throw new Error(`${where}: remap needs ean_nuevo`);
    if (e.accion === 'pause' && e.ean_nuevo) throw new Error(`${where}: pause takes no ean_nuevo`);
    return e as PlanEntry;
  });
}

async function check(entry: PlanEntry): Promise<Checked> {
  const out: Checked = { entry, warnings: [] };

  const maps = await db
    .from('supermarket_products')
    .select('id, product_id, is_active')
    .eq('supermarket_id', entry.supermarket_id)
    .eq('external_id', entry.external_id);
  if (maps.error) throw maps.error;
  const rows = (maps.data ?? []) as Array<{ id: string; product_id: string; is_active: boolean }>;
  if (rows.length !== 1) {
    out.problem = rows.length === 0 ? 'mapping not found' : `${rows.length} mappings with that external_id`;
    return out;
  }
  const mapping = rows[0]!;
  out.mappingId = mapping.id;
  out.productId = mapping.product_id;
  out.isActive = mapping.is_active;
  if (!isWebMapping(entry.external_id)) {
    out.problem = 'not a web mapping';
    return out;
  }

  const product = await db.from('products').select('ean').eq('id', mapping.product_id).maybeSingle();
  if (product.error) throw product.error;
  const currentEan = (product.data?.ean as string | null | undefined) ?? null;
  if (currentEan !== entry.ean_actual) {
    out.problem = `its product carries EAN ${currentEan ?? '(none)'}, not ${entry.ean_actual}`;
    return out;
  }

  const last = await db
    .from('price_snapshots')
    .select('site_product_name')
    .eq('supermarket_product_id', mapping.id)
    .not('site_product_name', 'is', null)
    .order('scraped_at', { ascending: false })
    .limit(1);
  if (last.error) throw last.error;
  out.siteName = (last.data?.[0]?.site_product_name as string | undefined) ?? null;

  const count = await db
    .from('price_snapshots')
    .select('id', { count: 'exact', head: true })
    .eq('supermarket_product_id', mapping.id);
  if (count.error) throw count.error;
  out.snapshots = count.count ?? 0;

  if (entry.accion === 'pause') {
    if (!mapping.is_active) out.noop = true;
    return out;
  }

  if (!mapping.is_active) out.warnings.push('the mapping is paused; it stays paused');
  const targets = await db
    .from('products')
    .select('id, name')
    .eq('ean', entry.ean_nuevo!)
    .order('created_at', { ascending: true })
    .limit(2);
  if (targets.error) throw targets.error;
  const target = targets.data?.[0] as { id: string; name: string } | undefined;
  if (!target) {
    out.problem = `no product carries EAN ${entry.ean_nuevo}`;
    return out;
  }
  if ((targets.data?.length ?? 0) > 1) out.warnings.push(`more than one product carries EAN ${entry.ean_nuevo}; using the oldest`);
  out.targetId = target.id;
  out.targetName = target.name;
  if (target.id === mapping.product_id) {
    out.noop = true;
    return out;
  }
  if (mapping.is_active) {
    const existing = await findActiveWebMapping(entry.supermarket_id, target.id);
    if (existing && existing.supermarketProductId !== mapping.id) {
      out.problem = `EAN ${entry.ean_nuevo} already has an active web mapping at this chain (${existing.externalId})`;
    }
  }
  return out;
}

function line(c: Checked): string {
  const e = c.entry;
  const change = e.accion === 'remap' ? `${e.ean_actual} -> ${e.ean_nuevo}` : `${e.ean_actual} pause`;
  const state = c.problem ? `PROBLEM: ${c.problem}` : c.noop ? 'no change' : 'ok';
  return [
    e.motivo ?? '-',
    e.supermarket_id,
    e.external_id,
    change,
    `"${(c.siteName ?? '').slice(0, 50)}"`,
    e.accion === 'remap' ? `target "${(c.targetName ?? '').slice(0, 40)}"` : '',
    `${c.snapshots ?? '?'} snapshots`,
    state,
    ...c.warnings.map((w) => `warning: ${w}`),
  ]
    .filter(Boolean)
    .join(' | ');
}

async function main(): Promise<void> {
  const plan = readPlan(planPath!);
  const checked: Checked[] = [];
  for (const entry of plan) checked.push(await check(entry));

  console.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${plan.length} entries from ${planPath}`);
  for (const c of checked) console.log(line(c));

  const problems = checked.filter((c) => c.problem);
  if (problems.length > 0) {
    console.log(`\n${problems.length} entr${problems.length === 1 ? 'y fails' : 'ies fail'} the checks: nothing is written.`);
    process.exitCode = 1;
    return;
  }

  const changeLog = openChangeLog('fix-mappings', { apply });
  let written = 0;
  for (const c of checked) {
    if (c.noop) continue;
    const e = c.entry;
    const before = { product_id: c.productId, is_active: c.isActive };
    const after = e.accion === 'remap' ? { product_id: c.targetId, is_active: c.isActive } : { product_id: c.productId, is_active: false };
    changeLog.write({
      table: 'supermarket_products',
      id: c.mappingId!,
      before,
      after,
      reason: e.accion === 'remap' ? 'remap_to_ean' : 'pause',
      context: {
        motivo: e.motivo,
        supermarket_id: e.supermarket_id,
        external_id: e.external_id,
        ean_antes: e.ean_actual,
        ean_despues: e.accion === 'remap' ? e.ean_nuevo : e.ean_actual,
        nombre_sitio: c.siteName,
        snapshots: c.snapshots,
      },
    });
    if (!apply) continue;
    // Guarded on the values just read: a mapping changed meanwhile is not touched.
    const update =
      e.accion === 'remap'
        ? db.from('supermarket_products').update({ product_id: c.targetId }).eq('id', c.mappingId!).eq('product_id', c.productId!)
        : db.from('supermarket_products').update({ is_active: false }).eq('id', c.mappingId!).eq('is_active', true);
    const res = await update.select('id');
    if (res.error) throw res.error;
    if ((res.data?.length ?? 0) !== 1) {
      console.log(`not written, changed meanwhile: ${e.supermarket_id} ${e.external_id}`);
      continue;
    }
    written++;
  }
  await changeLog.close();

  const pending = checked.filter((c) => !c.noop).length;
  console.log(
    apply
      ? `\nWritten ${written} of ${pending} changes. Change log: ${changeLog.path}`
      : `\nWould write ${pending} changes (${checked.length - pending} without change). Change log: ${changeLog.path}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
