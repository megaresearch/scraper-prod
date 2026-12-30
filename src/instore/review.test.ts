/**
 * approveVisit publishes nothing for a product whose in-store mapping at the
 * chain is paused: with pause_reason operativa (migration 051) its rows stay
 * visible to the client, so a new one would reach it. All data is made up.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  entries: [] as Row[],
  pausedEans: [] as string[],
  materialized: [] as Array<{ ean: string }>,
  upserted: [] as Row[],
}));

vi.mock('../shared/db.js', () => {
  function chain(result: () => unknown, single?: () => unknown): Record<string, unknown> {
    const c: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'order', 'like', 'in', 'update']) c[m] = () => c;
    c.maybeSingle = async () => single?.();
    c.then = (ok: (v: unknown) => unknown) => Promise.resolve(result()).then(ok);
    return c;
  }
  return {
    db: {
      from: (table: string) => {
        if (table === 'instore_visits') {
          return chain(
            () => ({ error: null }),
            () => ({
              data: { id: 'v1', supermarket_id: 'maxiconsumo', status: 'finished', review_status: 'pending', entered_by: 'campo' },
              error: null,
            }),
          );
        }
        if (table === 'instore_price_entries') {
          const c = chain(() => ({ data: state.entries, error: null }));
          c.upsert = async (rows: Row[]) => {
            state.upserted.push(...rows);
            return { error: null };
          };
          return c;
        }
        // supermarket_products: the paused in-store mappings of the chain.
        return chain(() => ({ data: state.pausedEans.map((ean) => ({ id: `sp-${ean}`, products: { ean } })), error: null }));
      },
    },
  };
});
vi.mock('../shared/logger.js', () => ({ logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} } }));
vi.mock('./resolve.js', () => ({ ensureMasterProductForEan: async (ean: string) => `prod-${ean}` }));
vi.mock('./entry.js', () => ({
  InStoreError: class extends Error {},
  wholesalePromoText: () => null,
  materializeInStoreEntries: async (inputs: Array<{ ean: string; productId: string }>) => {
    state.materialized.push(...inputs.map((i) => ({ ean: i.ean })));
    return new Map(inputs.map((i, n) => [i.ean, { productId: i.productId, supermarketProductId: `sp-${i.ean}`, snapshotId: n + 1 }]));
  },
}));

const { approveVisit, PAUSED_MAPPING_NOTE } = await import('./review.js');

const entry = (id: string, ean: string, note: string | null = null): Row => ({
  id, ean, price: 1000, no_price: false, promo_price: null, promo_min_units: null, note, entered_by: 'campo', api_key_id: null,
});

beforeEach(() => {
  state.entries = [entry('e1', '7790000000011'), entry('e2', '7790000000028', 'góndola baja')];
  state.pausedEans = [];
  state.materialized = [];
  state.upserted = [];
});

describe('approveVisit and paused products', () => {
  it('publishes every entry when nothing is paused', async () => {
    const result = await approveVisit('v1', { reviewedBy: 'back' });
    expect(result).toMatchObject({ approved: 2, rejected: 0, snapshots: 2, pausedSkipped: 0 });
    expect(state.materialized.map((m) => m.ean)).toEqual(['7790000000011', '7790000000028']);
  });

  it('rejects the entry of a paused product with a note, and publishes the rest', async () => {
    state.pausedEans = ['7790000000028'];
    const result = await approveVisit('v1', { reviewedBy: 'back' });
    expect(result).toMatchObject({ approved: 1, rejected: 1, snapshots: 1, pausedSkipped: 1 });
    expect(state.materialized.map((m) => m.ean)).toEqual(['7790000000011']);
    const skipped = state.upserted.find((r) => r.id === 'e2')!;
    expect(skipped.review_status).toBe('rejected');
    expect(skipped.resulting_snapshot_id).toBeNull();
    expect(skipped.note).toBe(`góndola baja · ${PAUSED_MAPPING_NOTE}`);
  });
});
