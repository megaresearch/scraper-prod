/**
 * ensureSupermarketProduct against a faked Supabase client: what it writes to
 * `products` and `supermarket_products` for a URL.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProductInfo, SupermarketAdapter } from '../adapters/types.js';
import type { TaxonomyEntry } from '../shared/taxonomy.js';
import { ensureSupermarketProduct } from './index.js';

/** One call to the fake client, as the code under test built it. */
interface Query {
  table: string;
  op: 'select' | 'insert' | 'update' | 'upsert' | 'delete';
  payload?: unknown;
  filters: Array<[string, string, unknown]>;
}
type Answer = { data: unknown; error: unknown };

const fake = vi.hoisted(() => ({
  queries: [] as Query[],
  answer: (_q: Query): Answer => ({ data: null, error: null }),
}));

vi.mock('../shared/db.js', () => {
  function builder(table: string): Record<string, unknown> {
    const q: Query = { table, op: 'select', filters: [] };
    const run = (): Promise<Answer> => {
      fake.queries.push(q);
      return Promise.resolve(fake.answer(q));
    };
    const b: Record<string, unknown> = {};
    for (const op of ['insert', 'update', 'upsert', 'delete'] as const) {
      b[op] = (payload?: unknown) => {
        q.op = op;
        q.payload = payload;
        return b;
      };
    }
    b.select = () => b;
    for (const f of ['eq', 'neq', 'is', 'in', 'not', 'like', 'order', 'limit', 'range']) {
      b[f] = (column: string, ...rest: unknown[]) => {
        q.filters.push([f, column, rest.length > 1 ? rest : rest[0]]);
        return b;
      };
    }
    b.maybeSingle = run;
    b.single = run;
    b.then = (resolve: (a: Answer) => unknown, reject?: (e: unknown) => unknown) => run().then(resolve, reject);
    return b;
  }
  return { db: { from: (table: string) => builder(table) } };
});

const probeInfo = vi.hoisted(() => ({ value: {} as ProductInfo }));
const catalogEntry = vi.hoisted(() => ({ value: undefined as TaxonomyEntry | undefined }));

vi.mock('../adapters/registry.js', () => {
  const adapter: SupermarketAdapter = {
    id: 'coto',
    name: 'Coto',
    canonicalizeUrl: (url) => url,
    resolveExternalId: async (url) => `ext-${url.split('/').pop()}`,
    probe: async () => probeInfo.value,
    scrape: async () => {
      throw new Error('not used');
    },
  };
  return { getAdapter: () => adapter };
});

vi.mock('../shared/catalog.js', () => ({
  lookupCatalog: async () => catalogEntry.value,
}));

vi.mock('../worker/processJob.js', () => ({ processJob: vi.fn() }));

const SUPERMARKET_ROW = {
  id: 'coto',
  name: 'Coto',
  base_url: null,
  rate_limit_ms: 0,
  concurrency: 1,
  config: {},
  is_active: true,
};

/** Default answers: the supermarket exists, nothing else does, inserts get ids. */
function defaultAnswer(q: Query): Answer {
  if (q.table === 'supermarkets') return { data: SUPERMARKET_ROW, error: null };
  if (q.op === 'insert' && q.table === 'products') return { data: { id: 'p-new' }, error: null };
  if (q.op === 'insert' && q.table === 'supermarket_products') return { data: { id: 'sp-new' }, error: null };
  return { data: null, error: null };
}

const writes = (table: string, op: Query['op']): Query[] =>
  fake.queries.filter((q) => q.table === table && q.op === op);

beforeEach(() => {
  fake.queries.length = 0;
  fake.answer = defaultAnswer;
  probeInfo.value = {};
  catalogEntry.value = undefined;
});

describe('ensureSupermarketProduct: brand and category', () => {
  it('spells a new product brand and category as the listing does', async () => {
    probeInfo.value = { name: 'Lavandina Ayudin 1 L', brand: 'Ayudin', category: 'Lavandinas', ean: '7790000000031' };
    await ensureSupermarketProduct('coto', 'https://www.cotodigital.com.ar/p/1');

    const [insert] = writes('products', 'insert');
    expect(insert?.payload).toMatchObject({
      name: 'Lavandina Ayudin 1 L',
      brand: 'AYUDÍN',
      category: 'LAVANDINAS',
      manufacturer: 'GRUPO AYUDIN',
    });
  });

  it('upper-cases a brand outside the listing', async () => {
    probeInfo.value = { name: 'Limpiador', brand: ' Marca  Nueva ', category: 'Limpieza > Pisos' };
    await ensureSupermarketProduct('coto', 'https://www.cotodigital.com.ar/p/2');

    expect(writes('products', 'insert')[0]?.payload).toMatchObject({
      brand: 'MARCA NUEVA',
      category: 'LIMPIEZA > PISOS',
    });
  });

  it('normalizes the catalog labels it copies onto an existing master', async () => {
    probeInfo.value = { ean: '7790000000048' };
    catalogEntry.value = {
      ean: '7790000000048',
      category: 'lavandinas',
      subcategory: 'Reg',
      brand: 'ayudin',
      manufacturer: 'GRUPO AYUDIN',
      format: '1L',
      variety: '',
      descriptionForms: 'LAVANDINA AYUDÍN 1L',
    };
    fake.answer = (q) =>
      q.table === 'products' && q.op === 'select' ? { data: { id: 'p-1' }, error: null } : defaultAnswer(q);
    await ensureSupermarketProduct('coto', 'https://www.cotodigital.com.ar/p/3');

    expect(writes('products', 'update')[0]?.payload).toMatchObject({
      brand: 'AYUDÍN',
      category: 'LAVANDINAS',
      subcategory: 'Reg',
    });
  });
});
