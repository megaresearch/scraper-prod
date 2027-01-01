/**
 * Which Ayudín prices loadAyudinPriceRef takes for IDX_VS_COMPETENCIA: the
 * mappings the client views show (active, or paused as operativa, migration
 * 055), against an in-memory database. All data is made up.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const store = vi.hoisted(() => ({ tables: {} as Record<string, Row[]> }));

vi.mock('../../shared/db.js', () => {
  class Query implements PromiseLike<{ data: Row[]; error: null }> {
    private filters: Array<(r: Row) => boolean> = [];
    private window: [number, number] | null = null;
    constructor(private table: string) {}
    select(): this { return this; }
    order(): this { return this; }
    eq(col: string, v: unknown): this { this.filters.push((r) => r[col] === v); return this; }
    neq(col: string, v: unknown): this { this.filters.push((r) => r[col] !== v); return this; }
    in(col: string, vs: unknown[]): this { this.filters.push((r) => vs.includes(r[col])); return this; }
    gte(col: string, v: string): this { this.filters.push((r) => String(r[col]) >= v); return this; }
    lt(col: string, v: string): this { this.filters.push((r) => String(r[col]) < v); return this; }
    /** Only `col.eq.value` terms, joined by commas (PostgREST OR); `true` is the boolean. */
    or(expr: string): this {
      const terms = expr.split(',').map((term) => {
        const [col, op, value] = term.split('.');
        if (op !== 'eq' || !col || value === undefined) throw new Error(`unsupported or() term: ${term}`);
        return { col, value: value === 'true' ? true : value };
      });
      this.filters.push((r) => terms.some((t) => r[t.col] === t.value));
      return this;
    }
    range(from: number, to: number): this { this.window = [from, to]; return this; }
    then<A, B>(
      ok?: ((v: { data: Row[]; error: null }) => A | PromiseLike<A>) | null,
      bad?: ((e: unknown) => B | PromiseLike<B>) | null,
    ): PromiseLike<A | B> {
      const hit = (store.tables[this.table] ?? []).filter((r) => this.filters.every((f) => f(r)));
      const data = this.window ? hit.slice(this.window[0], this.window[1] + 1) : hit;
      return Promise.resolve({ data, error: null as null }).then(ok, bad);
    }
  }
  return {
    db: { from: (t: string) => new Query(t) },
    PG_IN_CHUNK_SIZE: 200,
    async fetchAllPages<T>(run: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>) {
      const { data, error } = await run(0, 999);
      if (error) throw error;
      return data ?? [];
    },
  };
});
vi.mock('../../shared/logger.js', () => ({ logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} } }));

const { loadAyudinPriceRef } = await import('./exportClientBase.js');
const { ayudinEans } = await import('../../shared/priceIndicators.js');
const { nuevaCategorizacionFor } = await import('../../shared/nuevaCategorizacion.js');

const EAN = ayudinEans()[0]!;
const CODE = nuevaCategorizacionFor(EAN);

function seed(mapping: Row): void {
  store.tables = {
    products: [{ id: 'p1', ean: EAN }],
    supermarkets: [{ id: 'vital', name: 'Vital', cadena_display_name: null, canal: 'Mayorista', is_active: true }],
    supermarket_products: [{ id: 'm1', product_id: 'p1', supermarket_id: 'vital', ...mapping }],
    price_snapshots: [{
      id: 10,
      scraped_at: '2026-08-18T15:00:00.000Z',
      price: 1019,
      list_price: 1172,
      scrape_run_id: 'r1',
      supermarket_product_id: 'm1',
      status: 'ok',
      regular_missing: null,
    }],
    scrape_runs: [{ id: 'r1', review_status: 'published' }],
  };
}

const ref = () => loadAyudinPriceRef({ from: '2026-08-01', to: '2026-08-31' });

describe('loadAyudinPriceRef', () => {
  beforeEach(() => { store.tables = {}; });

  it('takes the price of an active mapping', async () => {
    seed({ is_active: true, pause_reason: null });
    expect([...(await ref()).values()]).toEqual([1172]);
  });

  it('takes the price of a mapping paused as operativa (a flyer that ended)', async () => {
    seed({ is_active: false, pause_reason: 'operativa' });
    const prices = await ref();
    expect([...prices.values()]).toEqual([1172]);
    expect([...prices.keys()][0]).toContain(CODE);
  });

  it.each(['fuera_de_catalogo', 'mapeo_incorrecto', null])(
    'leaves out a mapping paused with its history hidden (%s)',
    async (reason) => {
      seed({ is_active: false, pause_reason: reason });
      expect((await ref()).size).toBe(0);
    },
  );
});
