/**
 * The regular of a flyer price through the approval, the manual add and the
 * review preview, against an in-memory database: decision 3 (the chain's last
 * regular of 30 days, or empty) and the operator's choice (the flyer's price
 * is the regular, or a regular typed by hand), written to the snapshot and
 * its raw_data, and stored on the review item. All data is made up.
 */

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;

const store = vi.hoisted(() => ({
  tables: {} as Record<string, Array<Record<string, unknown>>>,
  calls: [] as string[],
  nextId: 1000,
}));

vi.mock('../shared/db.js', () => {
  type Filter = (r: Row) => boolean;
  class Query implements PromiseLike<{ data: unknown; error: unknown; count?: number }> {
    private filters: Filter[] = [];
    private sorts: Array<{ col: string; asc: boolean }> = [];
    private lim: number | null = null;
    private rng: [number, number] | null = null;
    private op: 'select' | 'insert' | 'update' | 'delete' = 'select';
    private payload: unknown = null;
    constructor(private table: string) {}
    select(): this {
      return this;
    }
    eq(col: string, v: unknown): this {
      this.filters.push((r) => r[col] === v);
      return this;
    }
    neq(col: string, v: unknown): this {
      this.filters.push((r) => r[col] !== v);
      return this;
    }
    is(col: string, v: unknown): this {
      this.filters.push((r) => (r[col] ?? null) === v);
      return this;
    }
    not(col: string, op: string, v: unknown): this {
      if (op !== 'is') throw new Error(`not(${op}) is not in the mock`);
      this.filters.push((r) => (r[col] ?? null) !== v);
      return this;
    }
    in(col: string, vs: unknown[]): this {
      const set = new Set(vs.map(String));
      this.filters.push((r) => set.has(String(r[col])));
      return this;
    }
    gte(col: string, v: string): this {
      this.filters.push((r) => String(r[col]) >= v);
      return this;
    }
    lt(col: string, v: string): this {
      this.filters.push((r) => String(r[col]) < v);
      return this;
    }
    order(col: string, opts?: { ascending?: boolean }): this {
      this.sorts.push({ col, asc: opts?.ascending !== false });
      return this;
    }
    limit(n: number): this {
      this.lim = n;
      return this;
    }
    range(from: number, to: number): this {
      this.rng = [from, to];
      return this;
    }
    insert(rows: Row | Row[]): this {
      this.op = 'insert';
      this.payload = Array.isArray(rows) ? rows : [rows];
      return this;
    }
    update(patch: Row): this {
      this.op = 'update';
      this.payload = patch;
      return this;
    }
    delete(): this {
      this.op = 'delete';
      return this;
    }
    private run(): Row[] {
      const table = (store.tables[this.table] ??= []);
      if (this.op === 'insert') {
        const added = (this.payload as Row[]).map((r) => ({ id: store.nextId++, ...structuredClone(r) }));
        table.push(...added);
        return added;
      }
      const hit = table.filter((r) => this.filters.every((f) => f(r)));
      if (this.op === 'update') {
        for (const r of hit) Object.assign(r, structuredClone(this.payload as Row));
        return hit;
      }
      if (this.op === 'delete') {
        store.tables[this.table] = table.filter((r) => !hit.includes(r));
        return hit;
      }
      let rows = [...hit];
      for (const s of [...this.sorts].reverse()) {
        rows.sort((a, b) => {
          const x = String(a[s.col]);
          const y = String(b[s.col]);
          const c = typeof a[s.col] === 'number' ? (a[s.col] as number) - (b[s.col] as number) : x.localeCompare(y);
          return s.asc ? c : -c;
        });
      }
      if (this.rng) rows = rows.slice(this.rng[0], this.rng[1] + 1);
      if (this.lim != null) rows = rows.slice(0, this.lim);
      return rows.map((r) => structuredClone(r));
    }
    async maybeSingle(): Promise<{ data: Row | null; error: null }> {
      return { data: this.run()[0] ?? null, error: null };
    }
    async single(): Promise<{ data: Row | null; error: unknown }> {
      const rows = this.run();
      return rows[0] ? { data: rows[0], error: null } : { data: null, error: { message: 'no rows' } };
    }
    then<A, B>(
      ok?: ((v: { data: unknown; error: unknown; count?: number }) => A | PromiseLike<A>) | null,
      bad?: ((e: unknown) => B | PromiseLike<B>) | null,
    ): PromiseLike<A | B> {
      return Promise.resolve()
        .then(() => {
          const rows = this.run();
          return { data: rows, error: null, count: rows.length };
        })
        .then(ok, bad);
    }
  }
  const PG_IN_CHUNK_SIZE = 200;
  const PG_PAGE_SIZE = 1000;
  return {
    PG_IN_CHUNK_SIZE,
    PG_PAGE_SIZE,
    db: {
      from: (table: string) => {
        store.calls.push(table);
        return new Query(table);
      },
    },
    async fetchInChunks<T>(ids: string[], run: (c: string[]) => PromiseLike<{ data: T[] | null; error: unknown }>) {
      const out: T[] = [];
      for (let i = 0; i < ids.length; i += PG_IN_CHUNK_SIZE) {
        const { data, error } = await run(ids.slice(i, i + PG_IN_CHUNK_SIZE));
        if (error) throw error;
        out.push(...(data ?? []));
      }
      return out;
    },
    async fetchAllPages<T>(run: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>) {
      const out: T[] = [];
      for (let from = 0; ; from += PG_PAGE_SIZE) {
        const { data, error } = await run(from, from + PG_PAGE_SIZE - 1);
        if (error) throw error;
        out.push(...(data ?? []));
        if ((data ?? []).length < PG_PAGE_SIZE) break;
      }
      return out;
    },
  };
});

vi.mock('../shared/logger.js', () => {
  const quiet = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} };
  return { logger: { ...quiet, child: () => quiet } };
});
vi.mock('../instore/resolve.js', () => ({
  ensureMasterProductForEan: async (ean: string) => (ean === '7790000000024' ? 'prod-2' : 'prod-1'),
}));
vi.mock('../shared/catalog.js', () => ({
  lookupCatalog: async () => ({ descriptionForms: 'LAVANDINA X 1L', brand: 'X' }),
  getCatalogEans: async () => new Map(),
}));
// What the revistas router pulls in besides the approval (Redis, Storage, discovery).
vi.mock('../shared/queue.js', () => ({ getRevistaIngestQueue: () => null }));
vi.mock('./storage.js', () => ({
  listMagazinePageImages: async () => [],
  deleteMagazineImages: async () => 0,
}));
vi.mock('./preview.js', () => ({ previewRevistaChains: async () => ({ chains: [] }) }));

const { approveReviewItem, updateApprovedItem, ItemError } = await import('./approve.js');
const { refreshSameDayFlyerRegulars } = await import('./flyerRefresh.js');
const { loadClientPrices } = await import('./regularPreview.js');
const { revistasRouter } = await import('../api/routes/revistas.js');
const { errorHandler } = await import('../api/middleware/errorHandler.js');

const EAN = '7790000000017';
const EAN_2 = '7790000000024';
const NOW = new Date('2026-11-20T15:00:00.000Z');

function product(id: string, ean: string): Row {
  return {
    id,
    ean,
    category: 'Lavandinas',
    subcategory: 'Regular',
    manufacturer: 'Fabricante',
    brand: 'X',
    format: '1L',
    variety: null,
    description_forms: 'LAVANDINA X 1L',
  };
}

function item(over: Row = {}): Row {
  return {
    id: 'item-1',
    magazine_id: 'mag-1',
    supermarket_id: 'vital',
    status: 'pending',
    proposed_product_id: 'prod-1',
    proposed_ean: EAN,
    method: 'ean',
    extracted: { name: 'Lavandina X 1L', price: 1389, promo_price: null, promo_text: null },
    approved_override: null,
    resulting_supermarket_product_id: null,
    resulting_snapshot_id: null,
    ...over,
  };
}

function inStoreRow(over: Row): Row {
  return {
    supermarket_product_id: 'sp-store',
    scrape_run_id: null,
    status: 'ok',
    list_price: null,
    promotion_1: null,
    offer_price_1: null,
    raw_data: { source: 'instore' },
    ...over,
  };
}

function seed(extra: { snapshots?: Row[]; items?: Row[] } = {}): void {
  store.nextId = 1000;
  store.calls = [];
  store.tables = {
    supermarkets: [{ id: 'vital', name: 'Vital' }],
    revista_magazines: [{ id: 'mag-1', supermarket_id: 'vital', carry_active: true }],
    products: [product('prod-1', EAN), product('prod-2', EAN_2)],
    supermarket_products: [
      { id: 'sp-store', supermarket_id: 'vital', product_id: 'prod-1', external_id: 'store-1', is_active: true },
      { id: 'sp-flyer', supermarket_id: 'vital', product_id: 'prod-1', external_id: 'revista-prod-1', is_active: true },
    ],
    price_snapshots: extra.snapshots ?? [],
    revista_review_items: extra.items ?? [item()],
  };
}

/** The snapshot an approval wrote. */
function written(id: number): Row {
  const row = store.tables.price_snapshots!.find((r) => r.id === id);
  if (!row) throw new Error(`snapshot ${id} not written`);
  return row;
}

function reviewItem(id: unknown = 'item-1'): Row {
  return store.tables.revista_review_items!.find((r) => r.id === id)!;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('approving a flyer price (decision 3)', () => {
  it('a single price is the offer, with the chain regular of five days before', async () => {
    seed({ snapshots: [inStoreRow({ id: 1, scraped_at: '2026-11-15T13:00:00.000Z', price: 1915 })] });
    const res = await approveReviewItem('item-1', {});
    expect(written(res.snapshotId)).toMatchObject({
      price: 1389,
      list_price: 1915,
      offer_price_1: 1389,
      raw_data: {
        source: 'revista',
        regular_from_history: {
          regular: 1915,
          snapshot_id: 1,
          scraped_at: '2026-11-15T13:00:00.000Z',
          reason: 'flyer_single_price',
        },
      },
    });
  });

  it('with no regular in 30 days the regular goes empty and the price is the offer', async () => {
    seed({ snapshots: [inStoreRow({ id: 1, scraped_at: '2026-10-10T13:00:00.000Z', price: 1915 })] });
    const res = await approveReviewItem('item-1', {});
    const snap = written(res.snapshotId);
    expect(snap).toMatchObject({ price: 1389, list_price: null, offer_price_1: 1389 });
    expect(snap.raw_data).toEqual({ source: 'revista', regular_missing: true });
  });
});

describe('approving with the operator choice', () => {
  it('"the flyer price is the regular": regular, no offer, no decision-3 marks', async () => {
    seed({ snapshots: [inStoreRow({ id: 1, scraped_at: '2026-11-15T13:00:00.000Z', price: 1915 })] });
    const res = await approveReviewItem('item-1', { regular: { choice: 'flyer_price' } });
    const snap = written(res.snapshotId);
    expect(snap).toMatchObject({ price: 1389, list_price: null, offer_price_1: null });
    expect(snap.raw_data).toEqual({
      source: 'revista',
      regular_from_review: { regular: 1389, reason: 'flyer_price' },
    });
    expect(reviewItem()).toMatchObject({
      status: 'approved',
      resulting_snapshot_id: res.snapshotId,
      approved_override: { regular: { choice: 'flyer_price' } },
    });
  });

  it('a regular typed by hand goes as the regular, and the flyer price as the offer', async () => {
    seed();
    const res = await approveReviewItem('item-1', { regular: { choice: 'manual', price: 1999 } });
    const snap = written(res.snapshotId);
    expect(snap).toMatchObject({ price: 1389, list_price: 1999, offer_price_1: 1389 });
    expect(snap.raw_data).toEqual({
      source: 'revista',
      regular_from_review: { regular: 1999, reason: 'manual' },
    });
    expect(reviewItem().approved_override).toEqual({ regular: { choice: 'manual', price: 1999 } });
  });

  it('refuses a typed regular not above the flyer price, and writes nothing', async () => {
    seed();
    await expect(approveReviewItem('item-1', { regular: { choice: 'manual', price: 1389 } })).rejects.toBeInstanceOf(
      ItemError,
    );
    expect(store.tables.price_snapshots).toHaveLength(0);
    expect(reviewItem().status).toBe('pending');
  });

  it('a price the operator confirmed as the regular is the regular for a later flyer offer', async () => {
    seed({
      snapshots: [
        {
          id: 1,
          supermarket_product_id: 'sp-flyer',
          scrape_run_id: null,
          scraped_at: '2026-11-12T13:00:00.000Z',
          status: 'ok',
          price: 1389,
          list_price: null,
          offer_price_1: null,
          promotion_1: null,
          raw_data: { source: 'revista', regular_from_review: { regular: 1389, reason: 'flyer_price' } },
        },
      ],
      items: [item({ extracted: { name: 'Lavandina X 1L', price: 1199, promo_price: null, promo_text: null } })],
    });
    const res = await approveReviewItem('item-1', {});
    expect(written(res.snapshotId)).toMatchObject({
      price: 1199,
      list_price: 1389,
      offer_price_1: 1199,
      raw_data: { regular_from_history: { regular: 1389, snapshot_id: 1 } },
    });
  });

  it('an approved item switched to "the flyer price is the regular" rewrites today\'s row in place', async () => {
    seed({ snapshots: [inStoreRow({ id: 1, scraped_at: '2026-11-15T13:00:00.000Z', price: 1915 })] });
    const first = await approveReviewItem('item-1', {});
    expect(written(first.snapshotId).list_price).toBe(1915);

    const second = await updateApprovedItem('item-1', { regular: { choice: 'flyer_price' } });
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(written(first.snapshotId)).toMatchObject({ price: 1389, list_price: null, offer_price_1: null });
    expect(written(first.snapshotId).raw_data).toEqual({
      source: 'revista',
      regular_from_review: { regular: 1389, reason: 'flyer_price' },
    });
    expect(reviewItem().approved_override).toEqual({ regular: { choice: 'flyer_price' } });

    // And back to the rule.
    await updateApprovedItem('item-1', { regular: null });
    expect(written(first.snapshotId)).toMatchObject({ list_price: 1915, offer_price_1: 1389 });
  });
});

describe('Promoción_1 of a flyer offer without a text (F5.2)', () => {
  it('says "Folleto <chain>" when the row goes out with an offer', async () => {
    seed({ snapshots: [inStoreRow({ id: 1, scraped_at: '2026-11-15T13:00:00.000Z', price: 1915 })] });
    const res = await approveReviewItem('item-1', {});
    expect(written(res.snapshotId)).toMatchObject({
      list_price: 1915,
      offer_price_1: 1389,
      promotion_1: 'Folleto Vital',
      promotions: [{ type: 'unknown', description: 'Folleto Vital' }],
    });
  });

  it('keeps the text the flyer printed, and says nothing without an offer', async () => {
    seed({
      snapshots: [inStoreRow({ id: 1, scraped_at: '2026-11-15T13:00:00.000Z', price: 1915 })],
      items: [item({ extracted: { name: 'Lavandina X 1L', price: 1389, promo_price: null, promo_text: '3 unidades' } })],
    });
    const res = await approveReviewItem('item-1', {});
    expect(written(res.snapshotId).promotion_1).toBe('3 unidades');

    await updateApprovedItem('item-1', { promoText: null, regular: { choice: 'flyer_price' } });
    expect(written(res.snapshotId)).toMatchObject({ offer_price_1: null, promotion_1: null, promotions: [] });
  });
});

describe('the store visit of the day, approved after the flyer (F5.1)', () => {
  // The flyer is approved at 12:00 in Buenos Aires with last week's regular;
  // the store visit of that day is approved at 15:00.
  const flyerAt = '2026-11-20T15:00:00.000Z';
  const visitAt = new Date('2026-11-20T18:00:00.000Z');

  async function approvedThisMorning(): Promise<number> {
    seed({ snapshots: [inStoreRow({ id: 1, scraped_at: '2026-11-13T13:00:00.000Z', price: 1915 })] });
    const res = await approveReviewItem('item-1', {});
    expect(written(res.snapshotId)).toMatchObject({ list_price: 1915, scraped_at: flyerAt });
    vi.setSystemTime(visitAt);
    return res.snapshotId;
  }

  it('takes the regular of the visit, and keeps the time of the flyer', async () => {
    const id = await approvedThisMorning();
    store.tables.price_snapshots!.push(inStoreRow({ id: 2, scraped_at: visitAt.toISOString(), price: 2049 }));
    const out = await refreshSameDayFlyerRegulars({ supermarketId: 'vital', productIds: ['prod-1'] });
    expect(out).toEqual({ checked: 1, updated: 1 });
    expect(written(id)).toMatchObject({
      price: 1389,
      list_price: 2049,
      offer_price_1: 1389,
      promotion_1: 'Folleto Vital',
      scraped_at: flyerAt,
      raw_data: { source: 'revista', regular_from_history: { regular: 2049, snapshot_id: 2 } },
    });
  });

  it('a visit not above the flyer price leaves it as the regular, without an offer or label', async () => {
    const id = await approvedThisMorning();
    store.tables.price_snapshots!.push(inStoreRow({ id: 2, scraped_at: visitAt.toISOString(), price: 1300 }));
    await refreshSameDayFlyerRegulars({ supermarketId: 'vital', productIds: ['prod-1'] });
    expect(written(id)).toMatchObject({ list_price: null, offer_price_1: null, promotion_1: null });
    expect(written(id).raw_data).toEqual({ source: 'revista' });
  });

  it('touches nothing of another day, another product or a regular the operator chose', async () => {
    const id = await approvedThisMorning();
    const before = structuredClone(written(id));
    store.tables.price_snapshots!.push(inStoreRow({ id: 2, scraped_at: visitAt.toISOString(), price: 2049 }));
    expect(await refreshSameDayFlyerRegulars({ supermarketId: 'vital', productIds: ['prod-2'] })).toEqual({ checked: 0, updated: 0 });
    expect(
      await refreshSameDayFlyerRegulars({ supermarketId: 'vital', productIds: ['prod-1'], now: new Date('2026-11-21T13:00:00.000Z') }),
    ).toEqual({ checked: 0, updated: 0 });
    expect(written(id)).toEqual(before);

    vi.setSystemTime(new Date(flyerAt));
    await updateApprovedItem('item-1', { regular: { choice: 'flyer_price' } });
    vi.setSystemTime(visitAt);
    const chosen = structuredClone(written(id));
    expect(await refreshSameDayFlyerRegulars({ supermarketId: 'vital', productIds: ['prod-1'] })).toEqual({ checked: 1, updated: 0 });
    expect(written(id)).toEqual(chosen);
  });
});

describe('the review preview (loadClientPrices)', () => {
  const approvedSnapshot: Row = {
    id: 50,
    supermarket_product_id: 'sp-flyer',
    scrape_run_id: null,
    scraped_at: '2026-11-19T13:00:00.000Z',
    status: 'ok',
    price: 2889,
    list_price: 4319,
    offer_price_1: 2889,
    promotion_1: '3 unidades',
    raw_data: {
      source: 'revista',
      regular_from_history: {
        regular: 4319,
        snapshot_id: 2,
        scraped_at: '2026-11-12T13:00:00.000Z',
        reason: 'flyer_single_price',
      },
    },
  };

  function previewItems(): Row[] {
    return [
      item({ id: 'single' }),
      item({ id: 'no-history', proposed_product_id: 'prod-2', proposed_ean: EAN_2 }),
      item({
        id: 'printed',
        extracted: { name: 'Lavandina X 1L', price: 1915, promo_price: 1389, promo_text: 'OFERTA' },
      }),
      item({ id: 'chosen', approved_override: { regular: { choice: 'flyer_price' } } }),
      item({ id: 'approved', status: 'approved', resulting_snapshot_id: 50 }),
      item({ id: 'rejected', status: 'rejected' }),
      item({ id: 'no-match', proposed_product_id: null, proposed_ean: null }),
    ];
  }

  it('says what each item sends the client and where the regular comes from', async () => {
    seed({
      snapshots: [inStoreRow({ id: 1, scraped_at: '2026-11-15T13:00:00.000Z', price: 1915 }), approvedSnapshot],
    });
    const got = await loadClientPrices(previewItems() as never, NOW);

    expect(got.get('single')).toEqual({
      basis: 'approval',
      regular: 1915,
      regular_source: 'history',
      offer: 1389,
      last_regular: { price: 1915, scraped_at: '2026-11-15T13:00:00.000Z', snapshot_id: 1 },
    });
    expect(got.get('no-history')).toEqual({
      basis: 'approval',
      regular: null,
      regular_source: 'missing',
      offer: 1389,
      last_regular: null,
    });
    expect(got.get('printed')).toMatchObject({ regular: 1915, regular_source: 'flyer', offer: 1389 });
    expect(got.get('chosen')).toMatchObject({ regular: 1389, regular_source: 'review_flyer', offer: null });
    expect(got.get('approved')).toEqual({
      basis: 'snapshot',
      regular: 4319,
      regular_source: 'history',
      offer: 2889,
      last_regular: { price: 4319, scraped_at: '2026-11-12T13:00:00.000Z', snapshot_id: 2 },
    });
    expect(got.has('rejected')).toBe(false);
    expect(got.has('no-match')).toBe(false);
  });

  it('reads the history for the whole page at once, not per item', async () => {
    seed({ snapshots: [inStoreRow({ id: 1, scraped_at: '2026-11-15T13:00:00.000Z', price: 1915 }), approvedSnapshot] });
    await loadClientPrices(previewItems() as never, NOW);
    const few = store.calls.length;

    const many = Array.from({ length: 40 }, (_, n) => item({ id: `single-${n}` }));
    seed({ snapshots: [inStoreRow({ id: 1, scraped_at: '2026-11-15T13:00:00.000Z', price: 1915 }), approvedSnapshot] });
    await loadClientPrices([...previewItems(), ...many] as never, NOW);
    expect(store.calls.length).toBe(few);
  });

  it('counts the regular a previous flyer printed, though its mapping is paused, as the approval does', async () => {
    seed({
      snapshots: [
        {
          id: 3,
          supermarket_product_id: 'sp-flyer',
          scrape_run_id: null,
          scraped_at: '2026-11-03T13:00:00.000Z',
          status: 'ok',
          price: 1289,
          list_price: 1715,
          offer_price_1: 1289,
          promotion_1: null,
          raw_data: { source: 'revista' },
        },
      ],
    });
    store.tables.supermarket_products = store.tables.supermarket_products!.filter((m) => m.id === 'sp-flyer');
    store.tables.supermarket_products[0]!.is_active = false;

    const preview = (await loadClientPrices([item()] as never, NOW)).get('item-1');
    expect(preview).toMatchObject({ regular: 1715, regular_source: 'history', offer: 1389 });
    const res = await approveReviewItem('item-1', {});
    expect(written(res.snapshotId)).toMatchObject({ list_price: 1715, offer_price_1: 1389 });
  });

  it('shows the same regular and offer the approval then writes', async () => {
    seed({ snapshots: [inStoreRow({ id: 1, scraped_at: '2026-11-15T13:00:00.000Z', price: 1915 })] });
    const preview = (await loadClientPrices([item()] as never, NOW)).get('item-1');
    const res = await approveReviewItem('item-1', {});
    const after = (await loadClientPrices([reviewItem()] as never, NOW)).get('item-1');
    expect(after).toMatchObject({ basis: 'snapshot', regular: preview?.regular, offer: preview?.offer });
    expect(res.snapshotId).toBe(reviewItem().resulting_snapshot_id);
  });
});

describe('adding a product the AI missed (POST /v1/revistas/:magazineId/items)', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/v1/revistas', revistasRouter);
    app.use(errorHandler);
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/revistas`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const missed = { page_number: 3, ean: EAN, price: 1389 };
  const lastRegular = (): Row => inStoreRow({ id: 1, scraped_at: '2026-11-15T13:00:00.000Z', price: 1915 });

  async function add(body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(`${base}/mag-1/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  async function added(body: unknown): Promise<{ itemId: unknown; snapshotId: number }> {
    const { status, json } = await add(body);
    expect(status).toBe(201);
    const data = json.data as { item_id: unknown; snapshot_id: number };
    return { itemId: data.item_id, snapshotId: data.snapshot_id };
  }

  it('with no choice, decision 3 decides, as on approve', async () => {
    seed({ snapshots: [lastRegular()], items: [] });
    const { itemId, snapshotId } = await added(missed);
    expect(written(snapshotId)).toMatchObject({
      price: 1389,
      list_price: 1915,
      offer_price_1: 1389,
      tier_used: 'manual',
      raw_data: { source: 'revista', regular_from_history: { regular: 1915, snapshot_id: 1 } },
    });
    expect(reviewItem(itemId)).toMatchObject({ status: 'approved', method: 'manual', approved_override: null });
  });

  it('"the flyer price is the regular": marked on the row, stored on the item and shown back in the review', async () => {
    seed({ snapshots: [lastRegular()], items: [] });
    const { itemId, snapshotId } = await added({ ...missed, regular: { choice: 'flyer_price' } });
    const snap = written(snapshotId);
    expect(snap).toMatchObject({ price: 1389, list_price: null, offer_price_1: null });
    expect(snap.raw_data).toEqual({
      source: 'revista',
      regular_from_review: { regular: 1389, reason: 'flyer_price' },
    });
    expect(reviewItem(itemId)).toMatchObject({
      status: 'approved',
      resulting_snapshot_id: snapshotId,
      approved_override: { regular: { choice: 'flyer_price' } },
    });

    const res = await fetch(`${base}/mag-1/items?status=approved`);
    const listed = ((await res.json()) as { data: Row[] }).data.find((i) => i.id === itemId);
    expect(listed).toMatchObject({
      regular_choice: { choice: 'flyer_price' },
      client_prices: { basis: 'snapshot', regular: 1389, regular_source: 'review_flyer', offer: null },
    });
  });

  it('a regular typed by hand goes as the regular, and the flyer price as the offer', async () => {
    seed({ items: [] });
    const { itemId, snapshotId } = await added({ ...missed, regular: { choice: 'manual', price: 1999 } });
    const snap = written(snapshotId);
    expect(snap).toMatchObject({ price: 1389, list_price: 1999, offer_price_1: 1389 });
    expect(snap.raw_data).toEqual({
      source: 'revista',
      regular_from_review: { regular: 1999, reason: 'manual' },
    });
    expect(reviewItem(itemId).approved_override).toEqual({ regular: { choice: 'manual', price: 1999 } });
  });

  it('answers 400 to a typed regular not above the flyer price, and writes nothing', async () => {
    seed({ items: [] });
    const mappings = store.tables.supermarket_products!.length;
    const { status, json } = await add({
      ...missed,
      price: 1915,
      promo_price: 1389,
      regular: { choice: 'manual', price: 1389 },
    });
    expect(status).toBe(400);
    expect(JSON.stringify(json)).toContain('tiene que ser mayor que el precio del folleto (1389)');
    expect(store.tables.price_snapshots).toHaveLength(0);
    expect(store.tables.revista_review_items).toHaveLength(0);
    expect(store.tables.supermarket_products).toHaveLength(mappings);
  });
});
