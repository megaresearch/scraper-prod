/**
 * Keeps client_pricing (migration 053) in step with client_base_all (052), one
 * day at a time (plan 3).
 *
 * For a day, the sync rebuilds every visible row as the client is served it,
 * and compares it with what client_pricing holds:
 *
 *   new and visible            insert; Fecha_Creacion = now, the moment it
 *                              enters the client's base (decision 10)
 *   a value changed            update fila; Fecha_Modificacion = now
 *   visible, then hidden       fl_borrado = 1 with the reason; fila keeps the
 *                              last values served (R1)
 *   hidden, then visible again fl_borrado = 0; Fecha_Modificacion = now
 *   moved to another day       an update, not a delete: the day it moved to
 *                              is marked dirty and its sync moves it
 *   snapshot gone              fl_borrado = 1, motivo borrado_fisico
 *
 * A row before CLIENT_DATA_FLOOR_DATE is never served by date, so here it is
 * hidden with motivo antes_del_corte (decision 12).
 *
 * Every change sets cambiado_en = now, which is what modificados_desde reads.
 *
 * Alarm: a run that would delete logically more rows than its cap writes
 * nothing, logs the plan in client_pricing_syncs and raises an alert, like
 * catalogBaseSync.ts with the listing. A person checks it and runs
 * scripts/client-pricing-sync.ts with a higher cap.
 *
 * Pure apart from the {@link ClientPricingStore} it is given; the database one
 * is src/shared/clientPricingStore.ts.
 */

import { buildAyudinPriceRefBySource, idxVsCompetenciaBySource } from './priceIndicators.js';
import { buildFila, CLIENT_DATA_FLOOR_DATE, filaHash, str, type Fila } from './clientPricingRows.js';

/** Default cap of logical deletes per run (the whole run, every day in it). */
export const MAX_BORRADOS_POR_SYNC = 300;

/** A client_base_all row, as PostgREST returns it. */
export type ViewRow = Record<string, unknown>;

/** What the sync reads of a client_pricing row. */
export interface StoredRow {
  pricing_id: number;
  fecha_relevamiento: string;
  fl_borrado: number;
  motivo: string | null;
  hash: string;
  fecha_creacion: string;
}

/** Where a Pricing_Id is now in client_base_all, if anywhere. */
export interface ViewLocation {
  id: number;
  day: string;
  visible: boolean;
  motivo: string | null;
}

/** A row to write with its values: new, changed, restored or moved here. */
export interface RowWrite {
  pricing_id: number;
  fecha_relevamiento: string;
  canal: string;
  cadena: string;
  ean: string;
  fila: Fila;
  hash: string;
  /** Stored Fecha_Creacion for an update; null for an insert. */
  fecha_creacion: string | null;
  kind: 'nueva' | 'modificada' | 'restaurada' | 'movida';
}

export interface DayPlan {
  day: string;
  writes: RowWrite[];
  /** fl_borrado 0 → 1. */
  borrar: Array<{ pricing_id: number; motivo: string }>;
  /** Already 1: only the internal reason changes, no dates. */
  motivos: Array<{ pricing_id: number; motivo: string }>;
  /** Days a row of this day moved to, to sync next. */
  diasMovidos: string[];
}

export interface PlanCounts {
  insertadas: number;
  modificadas: number;
  restauradas: number;
  movidas: number;
  borradas: number;
}

export function countPlan(plan: DayPlan): PlanCounts {
  const c: PlanCounts = { insertadas: 0, modificadas: 0, restauradas: 0, movidas: 0, borradas: plan.borrar.length };
  for (const w of plan.writes) {
    if (w.kind === 'nueva') c.insertadas += 1;
    else if (w.kind === 'modificada') c.modificadas += 1;
    else if (w.kind === 'restaurada') c.restauradas += 1;
    else c.movidas += 1;
  }
  return c;
}

function addCounts(a: PlanCounts, b: PlanCounts): PlanCounts {
  return {
    insertadas: a.insertadas + b.insertadas,
    modificadas: a.modificadas + b.modificadas,
    restauradas: a.restauradas + b.restauradas,
    movidas: a.movidas + b.movidas,
    borradas: a.borradas + b.borradas,
  };
}

const ZERO: PlanCounts = { insertadas: 0, modificadas: 0, restauradas: 0, movidas: 0, borradas: 0 };

/** True when the row reaches the client: visible in the view and not before the floor. */
export function isServed(row: ViewRow): boolean {
  return row['visible'] === true && str(row['Fecha_Relevamiento']) >= CLIENT_DATA_FLOOR_DATE;
}

/** Why a view row does not reach the client. */
export function hiddenReason(row: { motivo?: unknown; Fecha_Relevamiento?: unknown }): string {
  if (str(row['Fecha_Relevamiento']) < CLIENT_DATA_FLOOR_DATE) return 'antes_del_corte';
  return str(row['motivo']) || 'oculta';
}

/**
 * The served rows of a day, IDX_VS_COMPETENCIA included (decision 7: against
 * the Ayudín row of the same source, else local, web, flyer). Only visible rows
 * count for the index: a hidden Ayudín row is not something the client has.
 * Returns every row of the day, hidden ones too, so the baseline can store
 * the last values of a row the client had.
 */
export function buildDayFilas(viewRows: readonly ViewRow[]): Map<number, Fila> {
  const served = viewRows
    .filter(isServed)
    .sort((a, b) => {
      const fa = str(a['Fecha_Relevamiento']);
      const fb = str(b['Fecha_Relevamiento']);
      if (fa !== fb) return fa < fb ? 1 : -1;
      return Number(b['ID']) - Number(a['ID']);
    });
  const ref = buildAyudinPriceRefBySource(served);
  const out = new Map<number, Fila>();
  for (const row of viewRows) {
    out.set(Number(row['ID']), buildFila(row, idxVsCompetenciaBySource(row, ref)));
  }
  return out;
}

/**
 * Plan one day. `stored` holds the client_pricing rows of the day plus any row
 * found by id for a visible row of the day (it may have moved here).
 * `elsewhere` says where the ids of the day's stored rows that are not in its
 * view are now (missing: the snapshot is gone).
 */
export function planDay(args: {
  day: string;
  viewRows: readonly ViewRow[];
  stored: readonly StoredRow[];
  elsewhere: ReadonlyMap<number, ViewLocation>;
}): DayPlan {
  const { day } = args;
  const plan: DayPlan = { day, writes: [], borrar: [], motivos: [], diasMovidos: [] };
  const storedById = new Map(args.stored.map((s) => [Number(s.pricing_id), s]));
  const viewById = new Map(args.viewRows.map((r) => [Number(r['ID']), r]));
  const filas = buildDayFilas(args.viewRows.filter(isServed));

  const servedIds = new Set<number>();
  for (const row of args.viewRows) {
    if (!isServed(row)) continue;
    const id = Number(row['ID']);
    servedIds.add(id);
    const fila = filas.get(id);
    if (!fila) continue;
    const hash = filaHash(fila);
    const prev = storedById.get(id);
    let kind: RowWrite['kind'] | null = null;
    if (!prev) kind = 'nueva';
    else if (Number(prev.fl_borrado) === 1) kind = 'restaurada';
    else if (prev.fecha_relevamiento !== day) kind = 'movida';
    else if (prev.hash !== hash) kind = 'modificada';
    if (!kind) continue;
    plan.writes.push({
      pricing_id: id,
      fecha_relevamiento: day,
      canal: fila.Canal,
      cadena: fila.Cadena,
      ean: fila.EAN,
      fila,
      hash,
      fecha_creacion: prev ? prev.fecha_creacion : null,
      kind,
    });
  }

  const moved = new Set<string>();
  for (const prev of args.stored) {
    const id = Number(prev.pricing_id);
    if (servedIds.has(id)) continue;
    // A row found by id that lives on another day and is not served here:
    // that day's sync owns it.
    if (prev.fecha_relevamiento !== day) continue;
    let motivo: string;
    const here = viewById.get(id);
    if (here) {
      motivo = hiddenReason(here);
    } else {
      const loc = args.elsewhere.get(id);
      if (!loc) {
        motivo = 'borrado_fisico';
      } else if (loc.visible && loc.day >= CLIENT_DATA_FLOOR_DATE) {
        moved.add(loc.day);
        continue;
      } else {
        motivo = hiddenReason({ motivo: loc.motivo, Fecha_Relevamiento: loc.day });
      }
    }
    if (Number(prev.fl_borrado) === 0) plan.borrar.push({ pricing_id: id, motivo });
    else if (prev.motivo !== motivo) plan.motivos.push({ pricing_id: id, motivo });
  }
  plan.diasMovidos = [...moved].sort();
  return plan;
}

/** Reads and writes of a sync. The database one is in clientPricingStore.ts. */
export interface ClientPricingStore {
  /** Every client_base_all row of a day (Fecha_Relevamiento), visible or not. */
  loadViewDay(day: string): Promise<ViewRow[]>;
  /** client_pricing rows of a day. */
  loadStoredDay(day: string): Promise<StoredRow[]>;
  /** client_pricing rows by id, whatever their day. */
  loadStoredByIds(ids: readonly number[]): Promise<StoredRow[]>;
  /** Where these ids are in client_base_all now. */
  locateInView(ids: readonly number[]): Promise<ViewLocation[]>;
  /** Write one day's plan, every change stamped with `now`. */
  writeDay(plan: DayPlan, now: string): Promise<void>;
  markDirty(days: readonly string[]): Promise<void>;
  logSync(entry: SyncLogEntry): Promise<void>;
  alert(entry: SyncLogEntry): Promise<void>;
}

export interface SyncLogEntry {
  trigger: string;
  desde: string | null;
  hasta: string | null;
  dry_run: boolean;
  started_at: string;
  finished_at: string;
  counts: PlanCounts;
  bloqueada: boolean;
  error: string | null;
  detalle: Record<string, unknown>;
}

export interface SyncOptions {
  /** Who asked: dirty, sweep, script, test. Logged. */
  trigger: string;
  /** Plan and report, write nothing. */
  dryRun?: boolean;
  /** Logical deletes allowed in the whole run. */
  maxBorrados?: number;
  /** Log even when nothing changed (scripts). The drain only logs changes. */
  alwaysLog?: boolean;
  now?: () => Date;
}

export interface SyncResult {
  days: string[];
  counts: PlanCounts;
  bloqueada: boolean;
  dryRun: boolean;
  /** Per day, what changed (only days with changes). */
  porDia: Array<{ day: string } & PlanCounts>;
  /** A sample of the logical deletes, by reason. */
  borradasPorMotivo: Record<string, number>;
  diasMovidos: string[];
}

async function planDayFromStore(store: ClientPricingStore, day: string): Promise<DayPlan> {
  const [viewRows, storedDay] = await Promise.all([store.loadViewDay(day), store.loadStoredDay(day)]);
  const storedIds = new Set(storedDay.map((s) => Number(s.pricing_id)));
  const servedMissing = viewRows
    .filter(isServed)
    .map((r) => Number(r['ID']))
    .filter((id) => !storedIds.has(id));
  const storedElsewhere = servedMissing.length > 0 ? await store.loadStoredByIds(servedMissing) : [];
  const viewIds = new Set(viewRows.map((r) => Number(r['ID'])));
  const lost = storedDay.map((s) => Number(s.pricing_id)).filter((id) => !viewIds.has(id));
  const found = lost.length > 0 ? await store.locateInView(lost) : [];
  return planDay({
    day,
    viewRows,
    stored: [...storedDay, ...storedElsewhere],
    elsewhere: new Map(found.map((f) => [f.id, f])),
  });
}

/**
 * Sync these days. With more than one day, the run first plans every day
 * (keeping only the counts) to check the cap, then plans and writes them one
 * by one, so a long range never holds all its rows in memory.
 */
export async function syncClientPricingDays(
  days: readonly string[],
  opts: SyncOptions,
  store: ClientPricingStore,
): Promise<SyncResult> {
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const maxBorrados = opts.maxBorrados ?? MAX_BORRADOS_POR_SYNC;
  const sorted = [...new Set(days)].sort();
  const result: SyncResult = {
    days: sorted,
    counts: ZERO,
    bloqueada: false,
    dryRun: opts.dryRun === true,
    porDia: [],
    borradasPorMotivo: {},
    diasMovidos: [],
  };
  const log = async (error: string | null): Promise<SyncLogEntry> => {
    const entry: SyncLogEntry = {
      trigger: opts.trigger,
      desde: sorted[0] ?? null,
      hasta: sorted[sorted.length - 1] ?? null,
      dry_run: result.dryRun,
      started_at: startedAt,
      finished_at: now().toISOString(),
      counts: result.counts,
      bloqueada: result.bloqueada,
      error,
      detalle: {
        dias: sorted.length,
        por_dia: result.porDia.slice(0, 400),
        borradas_por_motivo: result.borradasPorMotivo,
        dias_movidos: result.diasMovidos,
        max_borrados: maxBorrados,
      },
    };
    const changed = Object.values(result.counts).some((n) => n > 0);
    if (opts.alwaysLog || changed || result.bloqueada || error) await store.logSync(entry);
    return entry;
  };

  const tally = (plan: DayPlan): void => {
    const c = countPlan(plan);
    result.counts = addCounts(result.counts, c);
    if (Object.values(c).some((n) => n > 0)) result.porDia.push({ day: plan.day, ...c });
    for (const b of plan.borrar) result.borradasPorMotivo[b.motivo] = (result.borradasPorMotivo[b.motivo] ?? 0) + 1;
    for (const d of plan.diasMovidos) if (!result.diasMovidos.includes(d)) result.diasMovidos.push(d);
  };

  try {
    if (sorted.length === 1) {
      const plan = await planDayFromStore(store, sorted[0]!);
      tally(plan);
      if (result.counts.borradas > maxBorrados) {
        result.bloqueada = true;
      } else if (!result.dryRun) {
        await store.writeDay(plan, now().toISOString());
      }
    } else {
      for (const day of sorted) tally(await planDayFromStore(store, day));
      if (result.counts.borradas > maxBorrados) {
        result.bloqueada = true;
      } else if (!result.dryRun) {
        // Second pass: the same days again, written one by one. A change made
        // between the passes is picked up here; the cap was checked on the
        // first pass.
        result.counts = ZERO;
        result.porDia = [];
        result.borradasPorMotivo = {};
        result.diasMovidos = [];
        for (const day of sorted) {
          const plan = await planDayFromStore(store, day);
          tally(plan);
          await store.writeDay(plan, now().toISOString());
        }
      }
    }
    // A day of this run already moved its rows when it was planned; only the
    // days outside the run need a sync of their own.
    const pendientes = result.diasMovidos.filter((d) => !sorted.includes(d));
    if (!result.dryRun && !result.bloqueada && pendientes.length > 0) {
      await store.markDirty(pendientes);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await log(message).catch(() => undefined);
    throw err;
  }

  const entry = await log(null);
  if (result.bloqueada) await store.alert(entry);
  return result;
}
