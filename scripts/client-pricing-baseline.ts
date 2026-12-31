/**
 * Loads the baseline of client_pricing (plan 3, "Línea base"): the starting
 * state, built from client_base_all, from the Pricing_Ids the client has and
 * from the rows changed in December after the client downloaded them.
 *
 *   npx tsx --env-file=.env scripts/client-pricing-baseline.ts
 *     --cliente=<json> --modificados=<json> [--apply]
 *
 * Both files are JSON arrays of Pricing_Ids and hold client data: they are
 * read from the paths given, never from the repo.
 *
 * T0 is the start of the run. Every inserted row gets cambiado_en = T0, so the
 * first download by modificados_desde=T0 brings all of them, with the columns
 * the client does not have yet (Fuente, fl_borrado). Per row:
 *
 *   served, the client has it          fl 0; Fecha_Modificacion = Fecha_Creacion,
 *                                      or T0 when it is in --modificados or a
 *                                      served value changed against client_base
 *                                      (the index, D7)
 *   served, the client lacks it        fl 0; Fecha_Modificacion = Fecha_Creacion
 *   the client has it, hidden now      fl 1 with its reason; Fecha_Modificacion = T0
 *   hidden, never received             not inserted
 *
 * Fecha_Creacion is scraped_at, as the client has it. "Served" means visible in
 * client_base_all on or after CLIENT_DATA_FLOOR_DATE; a row before it is
 * hidden with motivo antes_del_corte (D12).
 *
 * Two passes over every day, from the first snapshot to tomorrow (UTC): the
 * first counts and checks that every Pricing_Id of the client is in the view,
 * the second, with --apply, inserts. Refuses a non-empty client_pricing and
 * aborts if any Pricing_Id of the client is missing. With --apply it clears
 * client_pricing_dirty before the second pass (what was marked before is
 * already in what the baseline reads) and ends by logging the run in
 * client_pricing_syncs with trigger 'baseline', which turns the sync on.
 *
 * The output only has counts; the missing ids and the groups per day go to
 * the change log (CORRECCIONES_DIR).
 */
import { readFileSync } from 'node:fs';
import { db, fetchAllPages } from '../src/shared/db.js';
import { argVal } from './lib/retry.js';
import { openChangeLog } from './lib/changeLog.js';
import {
  clientPricingBaselineLoaded,
  dbClientPricingStore,
  daysBetween,
  lastClientPricingDay,
} from '../src/shared/clientPricingStore.js';
import { buildDayFilas, hiddenReason, isServed, type ViewRow } from '../src/shared/clientPricingSync.js';
import { CLIENT_DATA_FLOOR_DATE, clientRowValues, filaHash, str, type Fila } from '../src/shared/clientPricingRows.js';
import { idxVsCompetencia } from '../src/shared/priceIndicators.js';
import { loadAyudinPriceRef } from '../src/api/lib/exportClientBase.js';
import { clientBaseScrapedAtBounds, utcCalendarDate } from '../src/api/lib/clientBaseWindow.js';

const INSERT_BATCH = 1000;

type Grupo =
  | 'vigente_cliente'
  | 'vigente_cliente_modificada'
  | 'vigente_nueva'
  | 'borrada_cliente'
  | 'oculta_sin_cliente';

interface BaselineRow {
  pricing_id: number;
  fecha_relevamiento: string;
  canal: string | null;
  cadena: string | null;
  ean: string | null;
  fila: Fila;
  fl_borrado: 0 | 1;
  motivo: string | null;
  fecha_creacion: string;
  fecha_modificacion: string;
  cambiado_en: string;
  hash: string;
}

function readIds(path: string | undefined, name: string): Set<number> {
  if (!path) throw new Error(`falta --${name}=<archivo json>`);
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error(`--${name}: se esperaba una lista de Pricing_Id`);
  const ids = new Set<number>();
  for (const v of parsed) {
    const n = Number(v);
    if (!Number.isSafeInteger(n)) throw new Error(`--${name}: hay un valor que no es un Pricing_Id`);
    ids.add(n);
  }
  return ids;
}

/** client_base rows of a day, as GET /v1/data/pricing serves them today. */
async function oldServedHashes(day: string, wanted: ReadonlyMap<number, string>): Promise<Map<number, string>> {
  const bounds = clientBaseScrapedAtBounds(day, day);
  const rows = await fetchAllPages<ViewRow>((from, to) =>
    db
      .from('client_base')
      .select('*')
      .eq('Fecha_Relevamiento', day)
      .gte('Fecha_Creacion', bounds.gte)
      .lt('Fecha_Creacion', bounds.lt)
      .order('ID', { ascending: true })
      .range(from, to),
  );
  const ref = await loadAyudinPriceRef({ from: day, to: day });
  const out = new Map<number, string>();
  for (const row of rows) {
    const id = Number(row['ID']);
    const fuente = wanted.get(id);
    if (fuente === undefined) continue;
    // Fuente is new: the client never had it, so it does not count as a change.
    out.set(id, filaHash({ ...clientRowValues(row, idxVsCompetencia(row, ref)), Fuente: fuente }));
  }
  return out;
}

async function planBaselineDay(
  day: string,
  t0: string,
  cliente: ReadonlySet<number>,
  modificados: ReadonlySet<number>,
): Promise<{ rows: BaselineRow[]; grupos: Map<Grupo, number>; motivos: Map<string, number>; vistos: number[] }> {
  const viewRows = await dbClientPricingStore.loadViewDay(day);
  const filas = buildDayFilas(viewRows);
  const grupos = new Map<Grupo, number>();
  const motivos = new Map<string, number>();
  const bump = <K>(m: Map<K, number>, k: K): void => void m.set(k, (m.get(k) ?? 0) + 1);
  const vistos: number[] = [];

  // Served rows the client has and that are not already marked as modified:
  // compare with what the API serves them today.
  const toCompare = new Map<number, string>();
  for (const row of viewRows) {
    const id = Number(row['ID']);
    if (isServed(row) && cliente.has(id) && !modificados.has(id)) toCompare.set(id, filas.get(id)!.Fuente);
  }
  const old = toCompare.size > 0 ? await oldServedHashes(day, toCompare) : new Map<number, string>();

  const rows: BaselineRow[] = [];
  for (const row of viewRows) {
    const id = Number(row['ID']);
    const fila = filas.get(id)!;
    const hash = filaHash(fila);
    const tiene = cliente.has(id);
    if (tiene) vistos.push(id);
    const creacion = str(row['Fecha_Creacion']);
    const base = {
      pricing_id: id,
      fecha_relevamiento: day,
      canal: fila.Canal || null,
      cadena: fila.Cadena || null,
      ean: fila.EAN || null,
      fila,
      fecha_creacion: creacion,
      hash,
    };
    if (isServed(row)) {
      let grupo: Grupo;
      let marca: string;
      if (!tiene) {
        grupo = 'vigente_nueva';
        rows.push({ ...base, fl_borrado: 0, motivo: null, fecha_modificacion: creacion, cambiado_en: t0 });
      } else {
        const cambio = modificados.has(id) || (old.has(id) && old.get(id) !== hash);
        grupo = cambio ? 'vigente_cliente_modificada' : 'vigente_cliente';
        marca = cambio ? t0 : creacion;
        // cambiado_en = T0 even unchanged: the client lacks its new columns.
        rows.push({ ...base, fl_borrado: 0, motivo: null, fecha_modificacion: marca, cambiado_en: t0 });
      }
      bump(grupos, grupo);
    } else if (tiene) {
      const motivo = hiddenReason(row);
      bump(grupos, 'borrada_cliente');
      bump(motivos, motivo);
      rows.push({ ...base, fl_borrado: 1, motivo, fecha_modificacion: t0, cambiado_en: t0 });
    } else {
      bump(grupos, 'oculta_sin_cliente');
    }
  }
  return { rows, grupos, motivos, vistos };
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const cliente = readIds(argVal('cliente'), 'cliente');
  const modificados = readIds(argVal('modificados'), 'modificados');

  const { count, error: countErr } = await db.from('client_pricing').select('pricing_id', { count: 'exact', head: true });
  if (countErr) throw countErr;
  if ((count ?? 0) > 0) throw new Error(`client_pricing ya tiene ${count} filas: la línea base se carga sobre la tabla vacía`);

  const { data: first, error: firstErr } = await db
    .from('price_snapshots')
    .select('scraped_at')
    .order('scraped_at', { ascending: true })
    .limit(1);
  if (firstErr) throw firstErr;
  const desde = utcCalendarDate(String((first ?? [])[0]?.['scraped_at'] ?? new Date().toISOString()));
  const hasta = lastClientPricingDay();
  const days = daysBetween(desde, hasta);
  const t0 = new Date().toISOString();
  const log = openChangeLog('client-pricing-baseline', { apply });

  // Pass 1: counts and the check that every Pricing_Id of the client is there.
  const grupos = new Map<Grupo, number>();
  const motivos = new Map<string, number>();
  const vistos = new Set<number>();
  const add = <K>(into: Map<K, number>, from: Map<K, number>): void => {
    for (const [k, n] of from) into.set(k, (into.get(k) ?? 0) + n);
  };
  for (const day of days) {
    const plan = await planBaselineDay(day, t0, cliente, modificados);
    add(grupos, plan.grupos);
    add(motivos, plan.motivos);
    for (const id of plan.vistos) vistos.add(id);
    if (plan.rows.length > 0) {
      log.write({
        table: 'client_pricing',
        id: day,
        before: {},
        after: Object.fromEntries(plan.grupos),
        reason: 'baseline_dia',
        context: { motivos: Object.fromEntries(plan.motivos) },
      });
    }
  }
  const faltan = [...cliente].filter((id) => !vistos.has(id));
  const modificadosSinCliente = [...modificados].filter((id) => !cliente.has(id)).length;
  const resumen = {
    modo: apply ? 'apply' : 'en seco',
    t0,
    desde,
    hasta,
    dias: days.length,
    cliente: cliente.size,
    cliente_en_la_vista: vistos.size,
    cliente_faltan: faltan.length,
    modificados: modificados.size,
    modificados_sin_cliente: modificadosSinCliente,
    grupos: Object.fromEntries(grupos),
    borradas_por_motivo: Object.fromEntries([...motivos].sort((a, b) => b[1] - a[1])),
    a_insertar:
      (grupos.get('vigente_cliente') ?? 0) +
      (grupos.get('vigente_cliente_modificada') ?? 0) +
      (grupos.get('vigente_nueva') ?? 0) +
      (grupos.get('borrada_cliente') ?? 0),
    registro: log.path,
  };
  if (faltan.length > 0) {
    log.write({ table: 'client_pricing', id: 'faltan', before: {}, after: { ids: faltan }, reason: 'baseline_faltan' });
    await log.close();
    console.log(JSON.stringify(resumen, null, 2));
    throw new Error(`${faltan.length} Pricing_Id del cliente no están en client_base_all: no se carga nada`);
  }
  if (!apply) {
    await log.close();
    console.log(JSON.stringify(resumen, null, 2));
    return;
  }

  // Pass 2: insert. What the triggers marked before now is already read here.
  const { error: dirtyErr } = await db.from('client_pricing_dirty').delete().gte('day', '1900-01-01');
  if (dirtyErr) throw dirtyErr;
  const startedAt = new Date().toISOString();
  let insertadas = 0;
  let borradas = 0;
  try {
    for (const day of days) {
      const plan = await planBaselineDay(day, t0, cliente, modificados);
      for (let i = 0; i < plan.rows.length; i += INSERT_BATCH) {
        const batch = plan.rows.slice(i, i + INSERT_BATCH);
        const { error } = await db.from('client_pricing').insert(batch);
        if (error) throw error;
        insertadas += batch.length;
        borradas += batch.filter((r) => r.fl_borrado === 1).length;
      }
    }
  } catch (err) {
    await dbClientPricingStore.logSync({
      trigger: 'baseline',
      desde,
      hasta,
      dry_run: false,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      counts: { insertadas, modificadas: 0, restauradas: 0, movidas: 0, borradas },
      bloqueada: false,
      error: err instanceof Error ? err.message : String(err),
      detalle: { t0, parcial: true },
    });
    throw err;
  }
  await dbClientPricingStore.logSync({
    trigger: 'baseline',
    desde,
    hasta,
    dry_run: false,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    counts: { insertadas, modificadas: 0, restauradas: 0, movidas: 0, borradas },
    bloqueada: false,
    error: null,
    detalle: { t0, floor: CLIENT_DATA_FLOOR_DATE, grupos: resumen.grupos, borradas_por_motivo: resumen.borradas_por_motivo },
  });
  await log.close();
  console.log(JSON.stringify({ ...resumen, insertadas, borradas }, null, 2));
  if (!(await clientPricingBaselineLoaded())) {
    throw new Error('las filas se cargaron pero no quedó el registro de la línea base en client_pricing_syncs: la sincronización sigue apagada');
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
