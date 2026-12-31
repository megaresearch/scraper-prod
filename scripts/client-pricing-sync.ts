/**
 * Syncs client_pricing with client_base_all for a range of days (plan 3),
 * the same sync the orchestrator runs for the days the triggers mark.
 *
 *   npx tsx --env-file=.env scripts/client-pricing-sync.ts [--apply]
 *     [--desde=AAAA-MM-DD] [--hasta=AAAA-MM-DD] [--max-borrados=N]
 *
 * Without --apply nothing is written to client_pricing (the run is still
 * logged in client_pricing_syncs, as a dry run). --desde defaults to the first
 * day in client_pricing and --hasta to tomorrow in UTC (Fecha_Relevamiento is
 * the UTC day of scraped_at). --max-borrados
 * raises the cap of logical deletes for the whole run (default
 * MAX_BORRADOS_POR_SYNC): over it, the run writes nothing and raises an alert.
 *
 * Refuses to run before the baseline (scripts/client-pricing-baseline.ts).
 * The plan per day goes to the change log (CORRECCIONES_DIR, client data); the
 * output only has counts. The data correction scripts run this after
 * applying, over the days they touched.
 */
import { argVal } from './lib/retry.js';
import { openChangeLog } from './lib/changeLog.js';
import { MAX_BORRADOS_POR_SYNC } from '../src/shared/clientPricingSync.js';
import {
  clientPricingBaselineLoaded,
  clientPricingDayRange,
  daysBetween,
  lastClientPricingDay,
  syncClientPricing,
} from '../src/shared/clientPricingStore.js';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const desdeArg = argVal('desde');
  const hastaArg = argVal('hasta');
  const maxArg = argVal('max-borrados');
  for (const [name, v] of [['desde', desdeArg], ['hasta', hastaArg]] as const) {
    if (v !== undefined && !DAY.test(v)) throw new Error(`--${name} tiene que ser AAAA-MM-DD`);
  }
  const maxBorrados = maxArg === undefined ? MAX_BORRADOS_POR_SYNC : Number(maxArg);
  if (!Number.isInteger(maxBorrados) || maxBorrados < 0) throw new Error('--max-borrados tiene que ser un entero');

  if (!(await clientPricingBaselineLoaded())) {
    throw new Error('client_pricing no tiene línea base: correr antes scripts/client-pricing-baseline.ts --apply');
  }
  const range = await clientPricingDayRange();
  const desde = desdeArg ?? range?.desde;
  const hasta = hastaArg ?? lastClientPricingDay();
  if (!desde) throw new Error('client_pricing está vacía: no hay días para sincronizar');
  if (hasta < desde) throw new Error('--hasta es anterior a --desde');
  const days = daysBetween(desde, hasta);

  const log = openChangeLog('client-pricing-sync', { apply });
  const result = await syncClientPricing(days, {
    trigger: 'script',
    dryRun: !apply,
    maxBorrados,
    alwaysLog: true,
  });
  log.write({
    table: 'client_pricing',
    id: `${desde}..${hasta}`,
    before: {},
    after: { counts: result.counts, bloqueada: result.bloqueada },
    reason: apply ? 'sync' : 'sync_prueba',
    context: { por_dia: result.porDia, borradas_por_motivo: result.borradasPorMotivo, dias_movidos: result.diasMovidos },
  });
  await log.close();

  console.log(
    JSON.stringify(
      {
        modo: apply ? 'apply' : 'en seco',
        desde,
        hasta,
        dias: days.length,
        ...result.counts,
        bloqueada: result.bloqueada,
        max_borrados: maxBorrados,
        borradas_por_motivo: result.borradasPorMotivo,
        dias_movidos: result.diasMovidos,
        registro: log.path,
      },
      null,
      2,
    ),
  );
  if (result.bloqueada) process.exitCode = 2;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
