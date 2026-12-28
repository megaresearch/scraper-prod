/**
 * The client's `supermarket` filter against a simulated database (no Supabase):
 * a chain id reaches the view as its Cadena label, a label as before.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

interface Call {
  table: string;
  filters: Array<[op: string, column: string, value: unknown]>;
  range?: [number, number];
}

const fake = vi.hoisted(() => {
  const calls: Call[] = [];
  const tables: Record<string, Record<string, unknown>[]> = { supermarkets: [], client_base: [] };

  function run(call: Call): { data: Record<string, unknown>[]; error: null; count: number } {
    let rows = [...(tables[call.table] ?? [])];
    for (const [op, column, value] of call.filters) {
      rows = rows.filter((r) => {
        const v = r[column];
        if (op === 'eq') return String(v) === String(value);
        if (op === 'in') return (value as unknown[]).map(String).includes(String(v));
        if (op === 'gte') return String(v) >= String(value);
        if (op === 'lte') return String(v) <= String(value);
        if (op === 'lt') return String(v) < String(value);
        return true;
      });
    }
    const count = rows.length;
    if (call.range) rows = rows.slice(call.range[0], call.range[1] + 1);
    return { data: rows, error: null, count };
  }

  function from(table: string) {
    const call: Call = { table, filters: [] };
    calls.push(call);
    const q = {
      select: () => q,
      order: () => q,
      eq: (c: string, v: unknown) => (call.filters.push(['eq', c, v]), q),
      in: (c: string, v: unknown) => (call.filters.push(['in', c, v]), q),
      gte: (c: string, v: unknown) => (call.filters.push(['gte', c, v]), q),
      lte: (c: string, v: unknown) => (call.filters.push(['lte', c, v]), q),
      lt: (c: string, v: unknown) => (call.filters.push(['lt', c, v]), q),
      range(a: number, b: number) {
        call.range = [a, b];
        return q;
      },
      then<T>(resolve: (v: ReturnType<typeof run>) => T, reject?: (e: unknown) => T) {
        return Promise.resolve(run(call)).then(resolve, reject);
      },
    };
    return q;
  }

  return { calls, tables, db: { from } };
});

vi.mock('../../shared/db.js', () => ({
  db: fake.db,
  PG_PAGE_SIZE: 1000,
  PG_IN_CHUNK_SIZE: 200,
  fetchAllPages: async () => [],
}));

const { loadPricingPage, resolveCadenaFilter } = await import('./exportClientBase.js');

beforeEach(() => {
  fake.calls.length = 0;
  fake.tables.supermarkets = [
    { id: 'maxi-carrefour', name: 'Carrefour Maxi Pedido', cadena_display_name: 'MAXI CARREFOUR' },
    { id: 'coto', name: 'Coto Digital', cadena_display_name: 'COTO' },
    { id: 'comodin', name: 'Comodin', cadena_display_name: null },
  ];
  fake.tables.client_base = [
    { ID: 3, Fecha_Relevamiento: '2026-12-01', Fecha_Creacion: '2026-12-01T09:00:00.000Z', Cadena: 'MAXI CARREFOUR', EAN: '7790000000017' },
    { ID: 2, Fecha_Relevamiento: '2026-12-01', Fecha_Creacion: '2026-12-01T09:00:00.000Z', Cadena: 'COTO', EAN: '7790000000017' },
    { ID: 1, Fecha_Relevamiento: '2026-12-01', Fecha_Creacion: '2026-12-01T09:00:00.000Z', Cadena: 'COMODIN', EAN: '7790000000017' },
  ];
});

async function cadenasFor(supermarket: string | undefined): Promise<unknown[]> {
  const cadenas = await resolveCadenaFilter(supermarket);
  const { rows } = await loadPricingPage({ page: 1, limit: 100, from: '2026-12-01', to: '2026-12-01', cadenas });
  return rows.map((r) => r['Cadena']);
}

describe('client supermarket filter', () => {
  it('returns the chain of an id whose label is not the id uppercased', async () => {
    expect(await cadenasFor('maxi-carrefour')).toEqual(['MAXI CARREFOUR']);
  });

  it('keeps answering labels and mixes them with ids', async () => {
    expect(await cadenasFor('MAXI CARREFOUR')).toEqual(['MAXI CARREFOUR']);
    expect(await cadenasFor('Coto,comodin')).toEqual(['COTO', 'COMODIN']);
  });

  it('gives an empty page for an unknown chain, not an error', async () => {
    expect(await cadenasFor('no-such-chain')).toEqual([]);
  });

  it('reads the chains once and not at all without a filter', async () => {
    await resolveCadenaFilter('maxi-carrefour,coto');
    expect(fake.calls.filter((c) => c.table === 'supermarkets')).toHaveLength(1);
    fake.calls.length = 0;
    expect(await cadenasFor(undefined)).toEqual(['MAXI CARREFOUR', 'COTO', 'COMODIN']);
    expect(fake.calls.filter((c) => c.table === 'supermarkets')).toHaveLength(0);
  });
});
