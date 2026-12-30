/**
 * The database side of the client_pricing sync (src/shared/clientPricingSync.ts):
 * reads client_base_all and client_pricing, writes client_pricing, logs each run
 * in client_pricing_syncs and keeps client_pricing_dirty (migrations 052-054).
 *
 * Side effects: imports db (Supabase client).
 */

import { db, fetchAllPages, PG_IN_CHUNK_SIZE } from './db.js';
import { logger } from './logger.js';
import { addUtcDays, clientBaseScrapedAtBounds, utcCalendarDate } from '../api/lib/clientBaseWindow.js';
import {
  syncClientPricingDays,
  type ClientPricingStore,
  type DayPlan,
  type StoredRow,
  type SyncLogEntry,
  type SyncOptions,
  type SyncResult,
  type ViewLocation,
  type ViewRow,
} from './clientPricingSync.js';

const WRITE_BATCH = 500;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const STORED_COLUMNS = 'pricing_id, fecha_relevamiento, fl_borrado, motivo, hash, fecha_creacion';

export const dbClientPricingStore: ClientPricingStore = {
  async loadViewDay(day) {
    // The scraped_at window lets Postgres use its index; the day itself is
    // Fecha_Relevamiento (clientBaseScrapedAtBounds).
    const bounds = clientBaseScrapedAtBounds(day, day);
    return fetchAllPages<ViewRow>((from, to) =>
      db
        .from('client_base_all')
        .select('*')
        .eq('Fecha_Relevamiento', day)
        .gte('Fecha_Creacion', bounds.gte)
        .lt('Fecha_Creacion', bounds.lt)
        .order('ID', { ascending: true })
        .range(from, to),
    );
  },

  async loadStoredDay(day) {
    return fetchAllPages<StoredRow>((from, to) =>
      db
        .from('client_pricing')
        .select(STORED_COLUMNS)
        .eq('fecha_relevamiento', day)
        .order('pricing_id', { ascending: true })
        .range(from, to),
    );
  },

  async loadStoredByIds(ids) {
    const out: StoredRow[] = [];
    for (const chunk of chunks(ids, PG_IN_CHUNK_SIZE)) {
      const { data, error } = await db.from('client_pricing').select(STORED_COLUMNS).in('pricing_id', chunk);
      if (error) throw error;
      out.push(...((data ?? []) as StoredRow[]));
    }
    return out;
  },

  async locateInView(ids) {
    const out: ViewLocation[] = [];
    for (const chunk of chunks(ids, PG_IN_CHUNK_SIZE)) {
      const { data, error } = await db
        .from('client_base_all')
        .select('ID, Fecha_Relevamiento, visible, motivo')
        .in('ID', chunk);
      if (error) throw error;
      for (const r of (data ?? []) as Array<Record<string, unknown>>) {
        out.push({
          id: Number(r['ID']),
          day: String(r['Fecha_Relevamiento']),
          visible: r['visible'] === true,
          motivo: (r['motivo'] as string | null) ?? null,
        });
      }
    }
    return out;
  },

  async writeDay(plan: DayPlan, now: string) {
    const inserts = plan.writes.filter((w) => w.fecha_creacion === null);
    const updates = plan.writes.filter((w) => w.fecha_creacion !== null);
    const row = (w: DayPlan['writes'][number], fechaCreacion: string) => ({
      pricing_id: w.pricing_id,
      fecha_relevamiento: w.fecha_relevamiento,
      canal: w.canal || null,
      cadena: w.cadena || null,
      ean: w.ean || null,
      fila: w.fila,
      fl_borrado: 0,
      motivo: null,
      fecha_creacion: fechaCreacion,
      fecha_modificacion: now,
      cambiado_en: now,
      hash: w.hash,
    });
    for (const batch of chunks(inserts, WRITE_BATCH)) {
      // DO NOTHING: a row another sync inserted first keeps its Fecha_Creacion.
      const { error } = await db
        .from('client_pricing')
        .upsert(batch.map((w) => row(w, now)), { onConflict: 'pricing_id', ignoreDuplicates: true });
      if (error) throw error;
    }
    for (const batch of chunks(updates, WRITE_BATCH)) {
      const { error } = await db
        .from('client_pricing')
        .upsert(batch.map((w) => row(w, w.fecha_creacion ?? now)), { onConflict: 'pricing_id' });
      if (error) throw error;
    }
    const byMotivo = new Map<string, number[]>();
    for (const b of plan.borrar) byMotivo.set(b.motivo, [...(byMotivo.get(b.motivo) ?? []), b.pricing_id]);
    for (const [motivo, ids] of byMotivo) {
      for (const chunk of chunks(ids, PG_IN_CHUNK_SIZE)) {
        const { error } = await db
          .from('client_pricing')
          .update({ fl_borrado: 1, motivo, fecha_modificacion: now, cambiado_en: now })
          .in('pricing_id', chunk)
          .eq('fl_borrado', 0);
        if (error) throw error;
      }
    }
    const motivoOnly = new Map<string, number[]>();
    for (const m of plan.motivos) motivoOnly.set(m.motivo, [...(motivoOnly.get(m.motivo) ?? []), m.pricing_id]);
    for (const [motivo, ids] of motivoOnly) {
      for (const chunk of chunks(ids, PG_IN_CHUNK_SIZE)) {
        const { error } = await db.from('client_pricing').update({ motivo }).in('pricing_id', chunk);
        if (error) throw error;
      }
    }
  },

  async markDirty(days) {
    if (days.length === 0) return;
    const { error } = await db
      .from('client_pricing_dirty')
      .upsert(days.map((day) => ({ day })), { onConflict: 'day', ignoreDuplicates: true });
    if (error) throw error;
  },

  async logSync(entry: SyncLogEntry) {
    const { error } = await db.from('client_pricing_syncs').insert({
      started_at: entry.started_at,
      finished_at: entry.finished_at,
      trigger: entry.trigger,
      desde: entry.desde,
      hasta: entry.hasta,
      dry_run: entry.dry_run,
      insertadas: entry.counts.insertadas,
      modificadas: entry.counts.modificadas + entry.counts.movidas,
      borradas: entry.counts.borradas,
      restauradas: entry.counts.restauradas,
      bloqueada: entry.bloqueada,
      error: entry.error,
      detalle: entry.detalle,
    });
    if (error) logger.error({ err: error }, 'client_pricing_syncs: could not log the sync');
  },

  async alert(entry: SyncLogEntry) {
    // Loaded lazily: createAlert reads env and Telegram, which scripts and
    // tests of the pure sync do not need.
    const { createAlert } = await import('../alerts/createAlert.js');
    await createAlert({
      severity: 'warning',
      type: 'data_quality',
      title: 'Sincronización de la base del cliente frenada',
      message:
        `Iba a marcar como borradas ${entry.counts.borradas} filas (tope ${String(entry.detalle['max_borrados'])}), ` +
        `del ${entry.desde ?? '?'} al ${entry.hasta ?? '?'}. No se escribió nada. ` +
        'Revisá client_pricing_syncs y corré scripts/client-pricing-sync.ts con --max-borrados si está bien.',
      fingerprint: 'client-pricing:bloqueada',
      evidence: { borradas_por_motivo: entry.detalle['borradas_por_motivo'], desde: entry.desde, hasta: entry.hasta },
    }).catch((err: unknown) => logger.error({ err }, 'client_pricing: could not raise the alert'));
  },
};

/**
 * True once the baseline was loaded (scripts/client-pricing-baseline.ts with
 * --apply). Until then the sync does nothing: with client_pricing empty it
 * would take every row the client already has for a new one.
 */
export async function clientPricingBaselineLoaded(): Promise<boolean> {
  const { data, error } = await db
    .from('client_pricing_syncs')
    .select('id')
    .eq('trigger', 'baseline')
    .eq('dry_run', false)
    .is('error', null)
    .not('finished_at', 'is', null)
    .limit(1);
  // Code deployed before migrations 053-054: nothing to sync yet.
  if (error && isMissingTable(error)) return false;
  if (error) throw error;
  return (data ?? []).length > 0;
}

/**
 * How many rows the client holds today (fl_borrado = 0) among the snapshots of
 * these mappings. Zero before migration 053. Deleting a mapping that has any
 * would take away rows the client was served: it has to be paused instead.
 */
export async function servedRowsOfMappings(mappingIds: readonly string[]): Promise<number> {
  const snapshotIds: number[] = [];
  for (const chunk of chunks(mappingIds, PG_IN_CHUNK_SIZE)) {
    const rows = await fetchAllPages<{ id: number }>((from, to) =>
      db
        .from('price_snapshots')
        .select('id')
        .in('supermarket_product_id', chunk)
        .order('id')
        .range(from, to),
    );
    for (const r of rows) snapshotIds.push(Number(r.id));
  }
  let served = 0;
  for (const chunk of chunks(snapshotIds, PG_IN_CHUNK_SIZE)) {
    const { count, error } = await db
      .from('client_pricing')
      .select('pricing_id', { count: 'exact', head: true })
      .in('pricing_id', chunk)
      .eq('fl_borrado', 0);
    if (error && isMissingTable(error)) return 0;
    if (error) throw error;
    served += count ?? 0;
  }
  return served;
}

function isMissingTable(err: { code?: string; message?: string }): boolean {
  const msg = err.message ?? '';
  return (
    err.code === '42P01' ||
    err.code === 'PGRST205' ||
    (/client_pricing/i.test(msg) && /does not exist|schema cache/i.test(msg))
  );
}

/** Sync some days against the database. Refuses before the baseline. */
export async function syncClientPricing(days: readonly string[], opts: SyncOptions): Promise<SyncResult> {
  if (!(await clientPricingBaselineLoaded())) {
    throw new Error('client_pricing has no baseline yet: run scripts/client-pricing-baseline.ts first');
  }
  return syncClientPricingDays(days, opts, dbClientPricingStore);
}

/** First and last Fecha_Relevamiento in client_pricing, or null when empty. */
export async function clientPricingDayRange(): Promise<{ desde: string; hasta: string } | null> {
  const first = await db.from('client_pricing').select('fecha_relevamiento').order('fecha_relevamiento', { ascending: true }).limit(1);
  if (first.error) throw first.error;
  const last = await db.from('client_pricing').select('fecha_relevamiento').order('fecha_relevamiento', { ascending: false }).limit(1);
  if (last.error) throw last.error;
  const a = (first.data ?? [])[0] as { fecha_relevamiento: string } | undefined;
  const b = (last.data ?? [])[0] as { fecha_relevamiento: string } | undefined;
  return a && b ? { desde: a.fecha_relevamiento, hasta: b.fecha_relevamiento } : null;
}

/**
 * The last day a sync covers by default: tomorrow in UTC. Fecha_Relevamiento
 * is the UTC day of scraped_at, which runs ahead of Argentina after 21:00.
 */
export function lastClientPricingDay(now: Date = new Date()): string {
  return addUtcDays(utcCalendarDate(now.toISOString()), 1);
}

/** Every day from `desde` to `hasta`, inclusive. */
export function daysBetween(desde: string, hasta: string): string[] {
  const out: string[] = [];
  for (let d = desde; d <= hasta; d = addUtcDays(d, 1)) out.push(d);
  return out;
}

let draining = false;

/**
 * Sync the days the triggers marked (migration 054). Called every minute by the
 * orchestrator; a run already in progress makes the next tick skip. The days
 * are taken off the table before reading, so a change made meanwhile marks
 * them again; on an error they are put back.
 */
export async function drainClientPricingDirty(): Promise<SyncResult | null> {
  if (draining) return null;
  draining = true;
  try {
    if (!(await clientPricingBaselineLoaded())) return null;
    const { data, error } = await db.from('client_pricing_dirty').delete().gte('day', '1900-01-01').select('day');
    if (error && isMissingTable(error)) return null;
    if (error) throw error;
    const days = ((data ?? []) as Array<{ day: string }>).map((r) => r.day);
    if (days.length === 0) return null;
    try {
      return await syncClientPricingDays(days, { trigger: 'dirty' }, dbClientPricingStore);
    } catch (err) {
      await dbClientPricingStore.markDirty(days).catch(() => undefined);
      throw err;
    }
  } finally {
    draining = false;
  }
}

/**
 * The nightly sweep: mark every day of client_pricing up to tomorrow (UTC), for what no
 * trigger sees (the reference maps in the code change with a deploy). The next
 * drain syncs them, under the same cap.
 */
export async function markAllClientPricingDaysDirty(today: string = lastClientPricingDay()): Promise<number> {
  if (!(await clientPricingBaselineLoaded())) return 0;
  const range = await clientPricingDayRange();
  if (!range) return 0;
  const days = daysBetween(range.desde, today > range.hasta ? today : range.hasta);
  for (const batch of chunks(days, WRITE_BATCH)) await dbClientPricingStore.markDirty(batch);
  return days.length;
}
