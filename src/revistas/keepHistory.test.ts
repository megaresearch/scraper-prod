/**
 * Which paused flyer mappings keep their past rows in the client views
 * (supermarket_products.keep_history, migration 050, and pause_reason,
 * migration 051), against an in-memory database. All data is made up.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const store = vi.hoisted(() => ({ tables: {} as Record<string, Array<Record<string, unknown>>> }));

vi.mock('../shared/db.js', () => {
  class Query implements PromiseLike<{ data: Row[]; error: null; count: number }> {
    private filters: Array<(r: Row) => boolean> = [];
    private patch: Row | null = null;
    private remove = false;
    constructor(private table: string) {}
    /** `revista_magazines.x` reads the item's magazine, like the inner join does. */
    private value(r: Row, col: string): unknown {
      if (!col.startsWith('revista_magazines.')) return r[col] ?? null;
      const mag = store.tables.revista_magazines!.find((m) => m.id === r.magazine_id);
      return mag?.[col.split('.')[1]!] ?? null;
    }
    select(): this { return this; }
    contains(): this { return this; }
    eq(col: string, v: unknown): this { this.filters.push((r) => this.value(r, col) === v); return this; }
    is(col: string, v: unknown): this { return this.eq(col, v); }
    not(col: string, _op: string, v: unknown): this { this.filters.push((r) => this.value(r, col) !== v); return this; }
    in(col: string, vs: unknown[]): this { this.filters.push((r) => vs.includes(this.value(r, col))); return this; }
    update(patch: Row): this { this.patch = patch; return this; }
    delete(): this { this.remove = true; return this; }
    private run(): Row[] {
      const hit = (store.tables[this.table] ??= []).filter((r) => this.filters.every((f) => f(r)));
      if (this.patch) hit.forEach((r) => Object.assign(r, this.patch));
      if (this.remove) {
        store.tables[this.table] = store.tables[this.table]!.filter((r) => !hit.includes(r));
        // The review items go with their magazine (ON DELETE CASCADE).
        if (this.table === 'revista_magazines') {
          const gone = new Set(hit.map((m) => m.id));
          store.tables.revista_review_items = store.tables.revista_review_items!.filter((i) => !gone.has(i.magazine_id));
        }
      }
      return hit;
    }
    async single(): Promise<{ data: Row | null; error: null }> { return { data: this.run()[0] ?? null, error: null }; }
    async maybeSingle(): Promise<{ data: Row | null; error: null }> { return this.single(); }
    then<A, B>(
      ok?: ((v: { data: Row[]; error: null; count: number }) => A | PromiseLike<A>) | null,
      bad?: ((e: unknown) => B | PromiseLike<B>) | null,
    ): PromiseLike<A | B> {
      return Promise.resolve().then(() => { const data = this.run(); return { data, error: null as null, count: data.length }; }).then(ok, bad);
    }
  }
  return { db: { from: (t: string) => new Query(t) } };
});
vi.mock('../shared/logger.js', () => ({ logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} } }));
vi.mock('../instore/resolve.js', () => ({}));
vi.mock('../shared/catalog.js', () => ({}));
vi.mock('./storage.js', () => ({ deleteMagazineImages: async () => 0 }));

const { pauseSupersededSeriesMappings, deactivateMagazine, deleteMagazine } = await import('./approve.js');

const approved = (magazine: string, mapping: string): Row => ({
  id: `${magazine}-${mapping}`, magazine_id: magazine, status: 'approved', resulting_supermarket_product_id: mapping,
});
const mapping = (id: string, over: Row = {}): Row => ({ id, supermarket_id: 'vital', is_active: true, keep_history: false, ...over });
const flags = (id: string): Row => {
  const { is_active, keep_history, pause_reason } = store.tables.supermarket_products!.find((m) => m.id === id)!;
  return { is_active, keep_history, pause_reason: pause_reason ?? null };
};

beforeEach(() => {
  store.tables = {
    revista_magazines: [
      { id: 'old', supermarket_id: 'vital', series_key: 'folder', superseded_by: 'new', carry_active: true },
      { id: 'new', supermarket_id: 'vital', series_key: 'folder', superseded_by: null, carry_active: true },
    ],
    supermarket_products: [mapping('ended'), mapping('renewed')],
    revista_review_items: [approved('old', 'ended'), approved('old', 'renewed'), approved('new', 'renewed')],
    price_snapshots: [],
  };
});

describe('keep_history of a paused flyer mapping', () => {
  it('a product missing from the new issue is paused and keeps its history', async () => {
    expect(await pauseSupersededSeriesMappings('vital', 'new')).toBe(1);
    expect(flags('ended')).toEqual({ is_active: false, keep_history: true, pause_reason: 'operativa' });
    expect(flags('renewed')).toEqual({ is_active: true, keep_history: false, pause_reason: null });
  });

  it('switching off the only magazine of a product hides its history', async () => {
    store.tables.revista_review_items!.push(approved('new', 'only-new'));
    store.tables.supermarket_products!.push(mapping('only-new'));
    await deactivateMagazine('new');
    expect(flags('only-new')).toEqual({ is_active: false, keep_history: false, pause_reason: 'mapeo_incorrecto' });
    // Also approved on the earlier flyer, which is still switched on.
    expect(flags('renewed')).toEqual({ is_active: false, keep_history: true, pause_reason: 'operativa' });
  });

  it('switching off an ended magazine hides what it had left visible', async () => {
    await pauseSupersededSeriesMappings('vital', 'new');
    await deactivateMagazine('old');
    expect(flags('ended')).toEqual({ is_active: false, keep_history: false, pause_reason: 'mapeo_incorrecto' });
  });

  it('never brings back a mapping paused by hand', async () => {
    store.tables.supermarket_products = [mapping('renewed', { is_active: false })];
    await deactivateMagazine('new');
    expect(flags('renewed')).toEqual({ is_active: false, keep_history: false, pause_reason: null });
  });

  it('keeps the reason of a mapping paused by hand as out of the listing', async () => {
    store.tables.revista_review_items!.push(approved('new', 'only-new'));
    store.tables.supermarket_products!.push(mapping('only-new', { is_active: false, pause_reason: 'fuera_de_catalogo' }));
    await deactivateMagazine('new');
    expect(flags('only-new')).toEqual({ is_active: false, keep_history: false, pause_reason: 'fuera_de_catalogo' });
  });

  it('relabels a mapping paused by hand as operativa when its only magazine is switched off', async () => {
    store.tables.revista_review_items!.push(approved('new', 'only-new'));
    store.tables.supermarket_products!.push(mapping('only-new', { is_active: false, pause_reason: 'operativa' }));
    await deactivateMagazine('new');
    expect(flags('only-new')).toEqual({ is_active: false, keep_history: false, pause_reason: 'mapeo_incorrecto' });
  });

  it('deleting the magazine hides the history of its products', async () => {
    await pauseSupersededSeriesMappings('vital', 'new');
    await deleteMagazine('old');
    expect(flags('ended')).toEqual({ is_active: false, keep_history: false, pause_reason: 'mapeo_incorrecto' });
  });
});
