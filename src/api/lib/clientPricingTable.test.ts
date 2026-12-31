/**
 * GET /v1/data/pricing read from client_pricing (plan 3), against an
 * in-memory table. All data is made up.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const store = vi.hoisted(() => ({ rows: [] as Row[], filters: [] as string[] }));

vi.mock('../../shared/db.js', () => {
  class Query implements PromiseLike<{ data: Row[]; error: null; count: number }> {
    private filters: Array<(r: Row) => boolean> = [];
    private window: [number, number] = [0, 999];
    select(): this { return this; }
    order(): this { return this; }
    private add(desc: string, f: (r: Row) => boolean): this {
      store.filters.push(desc);
      this.filters.push(f);
      return this;
    }
    eq(c: string, v: unknown): this { return this.add(`${c}=${String(v)}`, (r) => r[c] === v); }
    in(c: string, vs: unknown[]): this { return this.add(`${c} in ${vs.join('|')}`, (r) => vs.includes(r[c])); }
    gte(c: string, v: string): this { return this.add(`${c}>=${v}`, (r) => String(r[c]) >= v); }
    lte(c: string, v: string): this { return this.add(`${c}<=${v}`, (r) => String(r[c]) <= v); }
    range(a: number, b: number): this { this.window = [a, b]; return this; }
    then<A, B>(
      ok?: ((v: { data: Row[]; error: null; count: number }) => A | PromiseLike<A>) | null,
      bad?: ((e: unknown) => B | PromiseLike<B>) | null,
    ): PromiseLike<A | B> {
      const hit = store.rows
        .filter((r) => this.filters.every((f) => f(r)))
        .sort((a, b) =>
          a['fecha_relevamiento'] !== b['fecha_relevamiento']
            ? String(b['fecha_relevamiento']).localeCompare(String(a['fecha_relevamiento']))
            : Number(b['pricing_id']) - Number(a['pricing_id']),
        );
      const data = hit.slice(this.window[0], this.window[1] + 1);
      return Promise.resolve({ data, error: null as null, count: hit.length }).then(ok, bad);
    }
  }
  return { db: { from: () => new Query() } };
});

const { loadPricingTablePage, parseModificadosDesde } = await import('./clientPricingTable.js');
const { buildFila, SERVED_KEYS } = await import('../../shared/clientPricingRows.js');

function stored(id: number, day: string, over: Row = {}): Row {
  const fila = buildFila(
    { Fecha_Relevamiento: day, Canal: 'MAYORISTA', Cadena: 'VITAL', EAN: '7790000000001', Precio_Regular: '100', Fuente: 'Web' },
    '',
  );
  return {
    pricing_id: id,
    fecha_relevamiento: day,
    canal: 'MAYORISTA',
    cadena: 'VITAL',
    ean: '7790000000001',
    fila,
    fl_borrado: 0,
    fecha_creacion: `${day}T09:00:00+00:00`,
    fecha_modificacion: `${day}T09:00:00+00:00`,
    cambiado_en: `${day}T09:00:00+00:00`,
    ...over,
  };
}

beforeEach(() => {
  store.rows = [
    stored(1, '2026-07-15', { fl_borrado: 1, cambiado_en: '2027-01-02T12:00:00+00:00' }),
    stored(2, '2026-12-01'),
    stored(3, '2026-12-01', { canal: 'SUPERMERCADO', cadena: 'COTO' }),
    stored(4, '2026-12-02', { fl_borrado: 1, fecha_modificacion: '2027-01-02T12:00:00+00:00', cambiado_en: '2027-01-02T12:00:00+00:00' }),
    stored(5, '2026-12-03', { ean: '7790000000002' }),
  ];
  store.filters = [];
});

describe('loadPricingTablePage', () => {
  it('serves every row from the floor, newest day first, with the columns in order', async () => {
    const { rows, total } = await loadPricingTablePage({ page: 1, limit: 100 });
    expect(total).toBe(4);
    expect(rows.map((r) => r.Pricing_Id)).toEqual(['5', '4', '3', '2']);
    expect(Object.keys(rows[0]!)).toEqual([...SERVED_KEYS]);
    expect(rows[1]).toMatchObject({ fl_borrado: '1', Fecha_Modificacion: '2027-01-02T12:00:00+00:00' });
  });

  it('pages with the same order', async () => {
    const p2 = await loadPricingTablePage({ page: 2, limit: 2 });
    expect(p2.rows.map((r) => r.Pricing_Id)).toEqual(['3', '2']);
    expect(p2.total).toBe(4);
  });

  it('filters by date, channel, chain and EAN', async () => {
    const byDay = await loadPricingTablePage({ page: 1, limit: 100, from: '2026-12-01', to: '2026-12-01' });
    expect(byDay.rows.map((r) => r.Pricing_Id)).toEqual(['3', '2']);
    const byCanal = await loadPricingTablePage({ page: 1, limit: 100, canal: 'SUPERMERCADO' });
    expect(byCanal.rows.map((r) => r.Pricing_Id)).toEqual(['3']);
    const byChains = await loadPricingTablePage({ page: 1, limit: 100, cadenas: ['COTO', 'OTRA'] });
    expect(byChains.rows.map((r) => r.Pricing_Id)).toEqual(['3']);
    const byEan = await loadPricingTablePage({ page: 1, limit: 100, ean: '7790000000002' });
    expect(byEan.rows.map((r) => r.Pricing_Id)).toEqual(['5']);
  });

  it('never goes below the floor with from', async () => {
    const { rows } = await loadPricingTablePage({ page: 1, limit: 100, from: '2026-07-01' });
    expect(rows.map((r) => r.Pricing_Id)).not.toContain('1');
  });

  it('serves the rows before the floor only to a read by modificados_desde alone', async () => {
    const changes = await loadPricingTablePage({ page: 1, limit: 100, modificadosDesde: '2027-01-01T00:00:00.000Z' });
    expect(changes.rows.map((r) => r.Pricing_Id)).toEqual(['4', '1']);
    expect(changes.rows[1]).toMatchObject({ fl_borrado: '1', Fecha_Relevamiento: '2026-07-15' });
    const bounded = await loadPricingTablePage({
      page: 1,
      limit: 100,
      from: '2026-07-01',
      modificadosDesde: '2027-01-01T00:00:00.000Z',
    });
    expect(bounded.rows.map((r) => r.Pricing_Id)).toEqual(['4']);
  });
});

describe('parseModificadosDesde', () => {
  it('takes an instant with its zone', () => {
    expect(parseModificadosDesde('2027-01-05T08:00:00-03:00')).toBe('2027-01-05T11:00:00.000Z');
    expect(parseModificadosDesde('2027-01-05T11:00:00Z')).toBe('2027-01-05T11:00:00.000Z');
    expect(parseModificadosDesde('2027-01-05T11:00:00.123456+00:00')).toBe('2027-01-05T11:00:00.123Z');
  });

  it('reads a date and time without zone as Argentina time', () => {
    expect(parseModificadosDesde('2027-01-05T08:00')).toBe('2027-01-05T11:00:00.000Z');
  });

  it('refuses anything that is not a date and time', () => {
    expect(parseModificadosDesde('2027-01-05')).toBeNull();
    expect(parseModificadosDesde('ayer')).toBeNull();
    expect(parseModificadosDesde('2027-13-45T99:00:00Z')).toBeNull();
  });
});
