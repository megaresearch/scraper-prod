/**
 * Loads supermarket_products.pause_reason (migration 051, plan 3) for the
 * mappings paused before the column existed, from a reviewed plan.
 *
 *   npx tsx --env-file=.env scripts/backfill-pause-reason.ts --plan=<json> [--apply]
 *
 * The plan is a JSON object with `mapeos`: [{ sp_id, pause_reason, ... }]. It
 * holds client data and is read from the path given, never from the repo. An
 * entry with pause_reason null stays without a reason: the view keeps its
 * history hidden, as before (pausa_sin_motivo).
 *
 * Only paused mappings are touched: an entry whose mapping is active now, or
 * already has that reason, is skipped and counted. Without --apply nothing is
 * written. Every change goes to the change log (CORRECCIONES_DIR), before and
 * after. The triggers of migration 054 mark the days of each mapping for the
 * client_pricing sync.
 */
import { readFileSync } from 'node:fs';
import { db, fetchInChunks } from '../src/shared/db.js';
import { argVal } from './lib/retry.js';
import { openChangeLog } from './lib/changeLog.js';
import { isPauseReason, type PauseReason as Reason } from '../src/shared/pauseReason.js';

interface PlanEntry {
  sp_id: string;
  pause_reason: Reason | null;
  por_que?: string;
}

interface Mapping {
  id: string;
  is_active: boolean;
  pause_reason: string | null;
}

function readPlan(path: string | undefined): PlanEntry[] {
  if (!path) throw new Error('falta --plan=<archivo json>');
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { mapeos?: unknown };
  if (!Array.isArray(parsed.mapeos)) throw new Error('--plan: se esperaba un objeto con la lista "mapeos"');
  const seen = new Set<string>();
  return parsed.mapeos.map((raw, i) => {
    const e = raw as Partial<PlanEntry>;
    if (typeof e.sp_id !== 'string' || e.sp_id.length === 0) throw new Error(`--plan: la entrada ${i} no tiene sp_id`);
    if (seen.has(e.sp_id)) throw new Error(`--plan: el mapeo ${e.sp_id} está dos veces`);
    seen.add(e.sp_id);
    const reason = e.pause_reason ?? null;
    if (reason !== null && !isPauseReason(reason)) throw new Error(`--plan: motivo desconocido en ${e.sp_id}: ${String(reason)}`);
    return { sp_id: e.sp_id, pause_reason: reason, por_que: e.por_que };
  });
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const plan = readPlan(argVal('plan'));
  const mappings = await fetchInChunks<Mapping>(
    plan.map((e) => e.sp_id),
    (ids) => db.from('supermarket_products').select('id, is_active, pause_reason').in('id', ids) as unknown as PromiseLike<{
      data: Mapping[] | null;
      error: unknown;
    }>,
  );
  const byId = new Map(mappings.map((m) => [m.id, m]));

  const log = openChangeLog('backfill-pause-reason', { apply });
  const counts = {
    en_el_plan: plan.length,
    sin_motivo_en_el_plan: 0,
    no_existe: 0,
    activo: 0,
    ya_tenia_ese_motivo: 0,
    a_cambiar: 0,
    por_motivo: {} as Record<string, number>,
  };
  const byReason = new Map<Reason, string[]>();
  for (const e of plan) {
    if (e.pause_reason === null) {
      counts.sin_motivo_en_el_plan += 1;
      continue;
    }
    const m = byId.get(e.sp_id);
    if (!m) {
      counts.no_existe += 1;
      continue;
    }
    if (m.is_active) {
      counts.activo += 1;
      continue;
    }
    if (m.pause_reason === e.pause_reason) {
      counts.ya_tenia_ese_motivo += 1;
      continue;
    }
    counts.a_cambiar += 1;
    counts.por_motivo[e.pause_reason] = (counts.por_motivo[e.pause_reason] ?? 0) + 1;
    byReason.set(e.pause_reason, [...(byReason.get(e.pause_reason) ?? []), e.sp_id]);
    log.write({
      table: 'supermarket_products',
      id: e.sp_id,
      before: { pause_reason: m.pause_reason },
      after: { pause_reason: e.pause_reason },
      reason: 'pause_reason_backfill',
      context: { por_que: e.por_que },
    });
  }

  if (apply) {
    for (const [reason, ids] of byReason) {
      for (let i = 0; i < ids.length; i += 200) {
        const { error } = await db
          .from('supermarket_products')
          .update({ pause_reason: reason })
          .in('id', ids.slice(i, i + 200))
          .eq('is_active', false);
        if (error) throw error;
      }
    }
  }
  await log.close();
  console.log(JSON.stringify({ modo: apply ? 'apply' : 'en seco', ...counts, registro: log.path }, null, 2));
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
