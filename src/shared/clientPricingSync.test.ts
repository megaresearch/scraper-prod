import { describe, expect, it } from 'vitest';
import { buildFila, filaHash, type Fila } from './clientPricingRows.js';
import {
  buildDayFilas,
  planDay,
  syncClientPricingDays,
  type ClientPricingStore,
  type DayPlan,
  type StoredRow,
  type SyncLogEntry,
  type ViewRow,
} from './clientPricingSync.js';

const DAY = '2026-12-10';
const OTHER = '2026-12-11';
const T0 = '2026-12-01T00:00:00.000Z';
const NOW = '2026-12-30T15:00:00.000Z';

function view(id: number, over: Record<string, unknown> = {}): ViewRow {
  return {
    ID: id,
    Fecha_Creacion: `${String(over['Fecha_Relevamiento'] ?? DAY)}T09:00:00+00:00`,
    Fecha_Actualizacion: `${String(over['Fecha_Relevamiento'] ?? DAY)}T09:00:00+00:00`,
    Fecha_Relevamiento: DAY,
    Canal: 'MAYORISTA',
    Cadena: 'MAXI CONSUMO',
    EAN: `990000000000${id}`,
    Precio_Regular: '100',
    Fuente: 'Web',
    visible: true,
    motivo: null,
    ...over,
  };
}

interface Held extends StoredRow {
  fila: Fila;
  fecha_modificacion: string;
  cambiado_en: string;
}

/** client_pricing as the sync left it: the row of a view row, served as is. */
function held(v: ViewRow, over: Partial<Held> = {}): Held {
  const fila = buildDayFilas([v]).get(Number(v['ID']))!;
  return {
    pricing_id: Number(v['ID']),
    fecha_relevamiento: String(v['Fecha_Relevamiento']),
    fl_borrado: 0,
    motivo: null,
    hash: filaHash(fila),
    fecha_creacion: T0,
    fecha_modificacion: T0,
    cambiado_en: T0,
    fila,
    ...over,
  };
}

class MemoryStore implements ClientPricingStore {
  viewRows: ViewRow[];
  rows = new Map<number, Held>();
  dirty: string[] = [];
  logs: SyncLogEntry[] = [];
  alerts: SyncLogEntry[] = [];
  writes = 0;
  failWrite = false;

  constructor(viewRows: ViewRow[], stored: Held[] = []) {
    this.viewRows = viewRows;
    for (const s of stored) this.rows.set(s.pricing_id, s);
  }
  async loadViewDay(day: string) {
    return this.viewRows.filter((r) => r['Fecha_Relevamiento'] === day);
  }
  async loadStoredDay(day: string) {
    return [...this.rows.values()].filter((r) => r.fecha_relevamiento === day);
  }
  async loadStoredByIds(ids: readonly number[]) {
    return ids.flatMap((id) => (this.rows.has(id) ? [this.rows.get(id)!] : []));
  }
  async locateInView(ids: readonly number[]) {
    return this.viewRows
      .filter((r) => ids.includes(Number(r['ID'])))
      .map((r) => ({
        id: Number(r['ID']),
        day: String(r['Fecha_Relevamiento']),
        visible: r['visible'] === true,
        motivo: (r['motivo'] as string | null) ?? null,
      }));
  }
  async writeDay(plan: DayPlan, now: string) {
    if (this.failWrite) throw new Error('disco lleno');
    this.writes += 1;
    for (const w of plan.writes) {
      this.rows.set(w.pricing_id, {
        pricing_id: w.pricing_id,
        fecha_relevamiento: w.fecha_relevamiento,
        fl_borrado: 0,
        motivo: null,
        hash: w.hash,
        fecha_creacion: w.fecha_creacion ?? now,
        fecha_modificacion: now,
        cambiado_en: now,
        fila: w.fila,
      });
    }
    for (const b of plan.borrar) {
      const r = this.rows.get(b.pricing_id)!;
      if (r.fl_borrado === 0) Object.assign(r, { fl_borrado: 1, motivo: b.motivo, fecha_modificacion: now, cambiado_en: now });
    }
    for (const m of plan.motivos) this.rows.get(m.pricing_id)!.motivo = m.motivo;
  }
  async markDirty(days: readonly string[]) {
    this.dirty.push(...days);
  }
  async logSync(entry: SyncLogEntry) {
    this.logs.push(entry);
  }
  async alert(entry: SyncLogEntry) {
    this.alerts.push(entry);
  }
}

const opts = { trigger: 'test', now: () => new Date(NOW) };

describe('syncClientPricingDays: one day', () => {
  it('inserts a new visible row, dated now', async () => {
    const store = new MemoryStore([view(1)]);
    const r = await syncClientPricingDays([DAY], opts, store);
    expect(r.counts.insertadas).toBe(1);
    const row = store.rows.get(1)!;
    expect(row).toMatchObject({ fl_borrado: 0, fecha_creacion: NOW, fecha_modificacion: NOW, cambiado_en: NOW });
    expect(row.fila.Precio_Regular).toBe('100');
    expect(store.logs).toHaveLength(1);
  });

  it('leaves an unchanged row alone and logs nothing', async () => {
    const v = view(1);
    const store = new MemoryStore([v], [held(v)]);
    const r = await syncClientPricingDays([DAY], opts, store);
    expect(r.counts).toEqual({ insertadas: 0, modificadas: 0, restauradas: 0, movidas: 0, borradas: 0 });
    expect(store.rows.get(1)!.cambiado_en).toBe(T0);
    expect(store.logs).toHaveLength(0);
  });

  it('updates a changed value, keeping Fecha_Creacion', async () => {
    const before = view(1);
    const store = new MemoryStore([view(1, { Precio_Regular: '120' })], [held(before)]);
    const r = await syncClientPricingDays([DAY], opts, store);
    expect(r.counts.modificadas).toBe(1);
    expect(store.rows.get(1)).toMatchObject({ fecha_creacion: T0, fecha_modificacion: NOW, cambiado_en: NOW });
    expect(store.rows.get(1)!.fila.Precio_Regular).toBe('120');
  });

  it('marks a row that became hidden as deleted with its reason, keeping the last values', async () => {
    const before = view(1);
    const store = new MemoryStore([view(1, { visible: false, motivo: 'repetida', Precio_Regular: '999' })], [held(before)]);
    const r = await syncClientPricingDays([DAY], opts, store);
    expect(r.counts.borradas).toBe(1);
    expect(r.borradasPorMotivo).toEqual({ repetida: 1 });
    expect(store.rows.get(1)).toMatchObject({ fl_borrado: 1, motivo: 'repetida', fecha_modificacion: NOW });
    expect(store.rows.get(1)!.fila.Precio_Regular).toBe('100');
  });

  it('restores a deleted row that is visible again', async () => {
    const v = view(1);
    const store = new MemoryStore([v], [held(v, { fl_borrado: 1, motivo: 'repetida' })]);
    const r = await syncClientPricingDays([DAY], opts, store);
    expect(r.counts.restauradas).toBe(1);
    expect(store.rows.get(1)).toMatchObject({ fl_borrado: 0, motivo: null, fecha_creacion: T0, fecha_modificacion: NOW });
  });

  it('marks a row whose snapshot is gone as borrado_fisico', async () => {
    const store = new MemoryStore([], [held(view(1))]);
    const r = await syncClientPricingDays([DAY], opts, store);
    expect(r.borradasPorMotivo).toEqual({ borrado_fisico: 1 });
    expect(store.rows.get(1)!.fl_borrado).toBe(1);
  });

  it('only updates the reason of a row already deleted, without touching its dates', async () => {
    const v = view(1, { visible: false, motivo: 'pausa_mapeo_incorrecto' });
    const store = new MemoryStore([v], [held(view(1), { fl_borrado: 1, motivo: 'pausa_sin_motivo' })]);
    const r = await syncClientPricingDays([DAY], opts, store);
    expect(r.counts.borradas).toBe(0);
    expect(store.rows.get(1)).toMatchObject({ fl_borrado: 1, motivo: 'pausa_mapeo_incorrecto', cambiado_en: T0 });
  });

  it('never inserts a hidden row the client never had', async () => {
    const store = new MemoryStore([view(1, { visible: false, motivo: 'sin_ean' })]);
    const r = await syncClientPricingDays([DAY], opts, store);
    expect(store.rows.size).toBe(0);
    expect(r.counts.insertadas).toBe(0);
  });

  it('treats a row before the floor as hidden (antes_del_corte)', async () => {
    const early = view(1, { Fecha_Relevamiento: '2026-07-30' });
    const store = new MemoryStore([early], [held(early)]);
    const r = await syncClientPricingDays(['2026-07-30'], opts, store);
    expect(r.borradasPorMotivo).toEqual({ antes_del_corte: 1 });
  });
});

describe('a row that moves to another day', () => {
  it('is not deleted on its old day: that sync marks the new day dirty', async () => {
    const store = new MemoryStore([view(1, { Fecha_Relevamiento: OTHER })], [held(view(1))]);
    const r = await syncClientPricingDays([DAY], opts, store);
    expect(r.counts.borradas).toBe(0);
    expect(r.diasMovidos).toEqual([OTHER]);
    expect(store.dirty).toEqual([OTHER]);
    expect(store.rows.get(1)!.fl_borrado).toBe(0);
  });

  it('is moved by the sync of the new day, as an update', async () => {
    const store = new MemoryStore([view(1, { Fecha_Relevamiento: OTHER })], [held(view(1))]);
    const r = await syncClientPricingDays([OTHER], opts, store);
    expect(r.counts.movidas).toBe(1);
    expect(store.rows.get(1)).toMatchObject({ fecha_relevamiento: OTHER, fecha_creacion: T0, fl_borrado: 0 });
    expect(store.rows.get(1)!.fila.Fecha_Relevamiento).toBe(OTHER);
  });

  it('moves it in one run that covers both days, without marking the new day again', async () => {
    const store = new MemoryStore([view(1, { Fecha_Relevamiento: OTHER })], [held(view(1))]);
    const r = await syncClientPricingDays([DAY, OTHER], opts, store);
    expect(r.counts).toMatchObject({ movidas: 1, borradas: 0 });
    expect(store.rows.get(1)!.fecha_relevamiento).toBe(OTHER);
    expect(store.dirty).toEqual([]);
  });

  it('takes the reason of where it is now when it moved and is hidden there', async () => {
    const store = new MemoryStore(
      [view(1, { Fecha_Relevamiento: OTHER, visible: false, motivo: 'falla_lectura' })],
      [held(view(1))],
    );
    const r = await syncClientPricingDays([DAY], opts, store);
    expect(r.borradasPorMotivo).toEqual({ falla_lectura: 1 });
    expect(store.dirty).toEqual([]);
  });
});

describe('the cap on logical deletes', () => {
  it('blocks the run, writes nothing, logs it and raises an alert', async () => {
    const stored = [1, 2, 3].map((id) => held(view(id)));
    const store = new MemoryStore([], stored);
    const r = await syncClientPricingDays([DAY], { ...opts, maxBorrados: 2 }, store);
    expect(r.bloqueada).toBe(true);
    expect(store.writes).toBe(0);
    expect([...store.rows.values()].every((row) => row.fl_borrado === 0)).toBe(true);
    expect(store.logs).toHaveLength(1);
    expect(store.logs[0]).toMatchObject({ bloqueada: true });
    expect(store.alerts).toHaveLength(1);
  });

  it('counts every day of the run against the same cap', async () => {
    const stored = [held(view(1)), held(view(2)), held(view(3, { Fecha_Relevamiento: OTHER }))];
    const store = new MemoryStore([], stored);
    const r = await syncClientPricingDays([DAY, OTHER], { ...opts, maxBorrados: 2 }, store);
    expect(r.bloqueada).toBe(true);
    expect(r.counts.borradas).toBe(3);
    expect(store.writes).toBe(0);
  });

  it('lets a run at the cap through', async () => {
    const store = new MemoryStore([], [held(view(1)), held(view(2))]);
    const r = await syncClientPricingDays([DAY], { ...opts, maxBorrados: 2 }, store);
    expect(r.bloqueada).toBe(false);
    expect(store.alerts).toHaveLength(0);
    expect([...store.rows.values()].every((row) => row.fl_borrado === 1)).toBe(true);
  });
});

describe('several days, dry run and errors', () => {
  it('writes every day of a range and adds up the counts', async () => {
    const store = new MemoryStore([view(1), view(2, { Fecha_Relevamiento: OTHER })]);
    const r = await syncClientPricingDays([OTHER, DAY, DAY], opts, store);
    expect(r.days).toEqual([DAY, OTHER]);
    expect(r.counts.insertadas).toBe(2);
    expect(r.porDia.map((d) => d.day)).toEqual([DAY, OTHER]);
    expect(store.rows.size).toBe(2);
    expect(store.logs).toHaveLength(1);
    expect(store.logs[0]).toMatchObject({ desde: DAY, hasta: OTHER, dry_run: false });
  });

  it('plans without writing on a dry run', async () => {
    const store = new MemoryStore([view(1)], [held(view(2))]);
    const r = await syncClientPricingDays([DAY], { ...opts, dryRun: true }, store);
    expect(r.dryRun).toBe(true);
    expect(r.counts).toMatchObject({ insertadas: 1, borradas: 1 });
    expect(store.writes).toBe(0);
    expect(store.rows.size).toBe(1);
    expect(store.logs[0]).toMatchObject({ dry_run: true });
  });

  it('logs the error and rethrows it', async () => {
    const store = new MemoryStore([view(1)]);
    store.failWrite = true;
    await expect(syncClientPricingDays([DAY], opts, store)).rejects.toThrow('disco lleno');
    expect(store.logs).toHaveLength(1);
    expect(store.logs[0]!.error).toBe('disco lleno');
  });

  it('logs a run without changes when asked to', async () => {
    const v = view(1);
    const store = new MemoryStore([v], [held(v)]);
    await syncClientPricingDays([DAY], { ...opts, alwaysLog: true }, store);
    expect(store.logs).toHaveLength(1);
  });
});

describe('planDay', () => {
  it('computes the index of a day with web and flyer rows against the Ayudín row of each source', () => {
    const AYUDIN = '7793253005061';
    const COMPETIDOR = '7791290795785';
    const rows = [
      view(1, { EAN: AYUDIN, Fuente: 'Web', Precio_Regular: '100' }),
      view(2, { EAN: AYUDIN, Fuente: 'Folleto', Precio_Regular: '80' }),
      view(3, { EAN: COMPETIDOR, Fuente: 'Web', Precio_Regular: '110' }),
      view(4, { EAN: COMPETIDOR, Fuente: 'Folleto', Precio_Regular: '88' }),
      // Hidden: not a reference for anyone.
      view(5, { EAN: AYUDIN, Fuente: 'Local', Precio_Regular: '50', visible: false, motivo: 'repetida' }),
      view(6, { EAN: COMPETIDOR, Fuente: 'Local', Precio_Regular: '55' }),
    ];
    const plan = planDay({ day: DAY, viewRows: rows, stored: [], elsewhere: new Map() });
    const idx = new Map(plan.writes.map((w) => [w.pricing_id, w.fila.IDX_VS_COMPETENCIA]));
    expect(idx.get(3)).toBe('10%');
    expect(idx.get(4)).toBe('10%');
    // No visible Ayudín local row: falls back to web.
    expect(idx.get(6)).toBe('-45%');
    expect(idx.has(5)).toBe(false);
  });

  it('copies canal, cadena and ean to their columns', () => {
    const plan = planDay({ day: DAY, viewRows: [view(1)], stored: [], elsewhere: new Map() });
    expect(plan.writes[0]).toMatchObject({ canal: 'MAYORISTA', cadena: 'MAXI CONSUMO', ean: '9900000000001' });
  });

  it('builds the same fila as buildFila for a row without index', () => {
    const v = view(1);
    const plan = planDay({ day: DAY, viewRows: [v], stored: [], elsewhere: new Map() });
    expect(plan.writes[0]!.fila).toEqual(buildFila(v, ''));
  });
});
