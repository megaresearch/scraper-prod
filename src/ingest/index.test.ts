/**
 * ensureSupermarketProduct against a faked Supabase client: what it writes to
 * `products` and `supermarket_products` for a URL.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProductInfo, SupermarketAdapter } from '../adapters/types.js';
import { logger } from '../shared/logger.js';
import type { TaxonomyEntry } from '../shared/taxonomy.js';
import { processJob } from '../worker/processJob.js';
import { detectSupermarket, ensureSupermarketProduct, ingestUrl } from './index.js';
import { isDuplicateWebMappingError } from './webMapping.js';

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

const has = (q: Query, column: string): boolean => q.filters.some(([, c]) => c === column);

/** Default answers: the supermarket exists, nothing else does, inserts get ids. */
function defaultAnswer(q: Query): Answer {
  if (q.table === 'supermarkets') return { data: SUPERMARKET_ROW, error: null };
  if (q.op === 'insert' && q.table === 'products') return { data: { id: 'p-new' }, error: null };
  if (q.op === 'insert' && q.table === 'supermarket_products') return { data: { id: 'sp-new' }, error: null };
  if (q.op === 'select' && q.table === 'supermarket_products' && has(q, 'product_id')) {
    return { data: [], error: null };
  }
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

describe('ensureSupermarketProduct: one active web mapping per product and chain', () => {
  const EAN = '7790000000055';
  const NEW_URL = 'https://www.cotodigital.com.ar/p/9';
  const WEB = { id: 'sp-web', external_id: '00012345-00012345-200', external_url: 'https://www.cotodigital.com.ar/p/1' };

  /** An existing master for EAN, whose mappings at the chain are `mappings`. */
  function existingMasterWith(mappings: unknown[], insertError?: unknown): (q: Query) => Answer {
    let lookups = 0;
    return (q) => {
      if (q.table === 'products' && q.op === 'select') return { data: { id: 'p-1' }, error: null };
      if (q.table === 'supermarket_products' && q.op === 'select' && has(q, 'product_id')) {
        lookups += 1;
        // With an insert error, the first lookup (before inserting) misses:
        // the mapping appeared meanwhile, and the index caught it.
        return { data: insertError && lookups === 1 ? [] : mappings, error: null };
      }
      if (q.table === 'supermarket_products' && q.op === 'insert' && insertError) {
        return { data: null, error: insertError };
      }
      return defaultAnswer(q);
    };
  }

  it('warns and returns the existing web mapping instead of creating a second one', async () => {
    probeInfo.value = { ean: EAN };
    fake.answer = existingMasterWith([WEB]);
    const warn = vi.spyOn(logger, 'warn');

    const r = await ensureSupermarketProduct('coto', NEW_URL);

    expect(writes('supermarket_products', 'insert')).toHaveLength(0);
    expect(r).toMatchObject({
      supermarketProductId: 'sp-web',
      externalId: WEB.external_id,
      externalUrl: WEB.external_url,
      alreadyExisted: true,
    });
    expect(r.mappingWarning).toMatchObject({
      code: 'duplicate_web_mapping',
      existing: { supermarketProductId: 'sp-web', externalId: WEB.external_id, externalUrl: WEB.external_url },
      attempted: { externalId: 'ext-9', externalUrl: NEW_URL },
    });
    const lookup = fake.queries.find((q) => q.table === 'supermarket_products' && has(q, 'product_id'));
    expect(lookup?.filters).toEqual(
      expect.arrayContaining([
        ['eq', 'supermarket_id', 'coto'],
        ['eq', 'product_id', 'p-1'],
        ['eq', 'is_active', true],
      ]),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ supermarketId: 'coto', productId: 'p-1' }),
      expect.stringContaining('already has an active web mapping'),
    );
    warn.mockRestore();
  });

  it('still creates the web mapping next to in-store and flyer mappings', async () => {
    probeInfo.value = { ean: EAN };
    fake.answer = existingMasterWith([
      { id: 'sp-i', external_id: 'instore-7790000000055', external_url: null },
      { id: 'sp-r', external_id: 'revista-p-1', external_url: null },
    ]);

    const r = await ensureSupermarketProduct('coto', NEW_URL);

    expect(writes('supermarket_products', 'insert')).toHaveLength(1);
    expect(r).toMatchObject({ supermarketProductId: 'sp-new', alreadyExisted: false });
    expect(r.mappingWarning).toBeUndefined();
  });

  it('does not look for mappings of a master it just created', async () => {
    probeInfo.value = { ean: EAN };

    const r = await ensureSupermarketProduct('coto', NEW_URL);

    expect(r).toMatchObject({ supermarketProductId: 'sp-new', alreadyExisted: false });
    expect(fake.queries.some((q) => q.table === 'supermarket_products' && has(q, 'product_id'))).toBe(false);
  });

  it('reports a violation of the one-web-mapping index as the same warning', async () => {
    probeInfo.value = { ean: EAN };
    fake.answer = existingMasterWith([WEB], {
      code: '23505',
      message: 'duplicate key value violates unique constraint "supermarket_products_one_web_mapping"',
      details: 'Key (supermarket_id, product_id)=(coto, p-1) already exists.',
    });

    const r = await ensureSupermarketProduct('coto', NEW_URL);

    expect(writes('supermarket_products', 'insert')).toHaveLength(1);
    expect(r).toMatchObject({ supermarketProductId: 'sp-web', alreadyExisted: true });
    expect(r.mappingWarning?.existing.supermarketProductId).toBe('sp-web');
  });

  it('rethrows any other insert error', async () => {
    probeInfo.value = { ean: EAN };
    const other = {
      code: '23505',
      message: 'duplicate key value violates unique constraint "supermarket_products_supermarket_id_external_id_key"',
      details: 'Key (supermarket_id, external_id)=(coto, ext-9) already exists.',
    };
    fake.answer = existingMasterWith([WEB], other);

    await expect(ensureSupermarketProduct('coto', NEW_URL)).rejects.toBe(other);
  });

  it('ingestUrl does not scrape when the product was already mapped', async () => {
    probeInfo.value = { ean: EAN };
    fake.answer = existingMasterWith([WEB]);

    const r = await ingestUrl(NEW_URL, { skipScrapeIfExists: false, runInitialScrape: true });

    expect(processJob).not.toHaveBeenCalled();
    expect(r).toMatchObject({ supermarketProductId: 'sp-web', alreadyExisted: true, scrape: null });
    expect(r.mappingWarning?.code).toBe('duplicate_web_mapping');
  });
});

describe('isDuplicateWebMappingError', () => {
  it('recognizes a unique violation on (supermarket_id, product_id), in either column order', () => {
    expect(
      isDuplicateWebMappingError({ code: '23505', details: 'Key (supermarket_id, product_id)=(a, b) already exists.' }),
    ).toBe(true);
    expect(
      isDuplicateWebMappingError({ code: '23505', details: 'Key (product_id, supermarket_id)=(b, a) already exists.' }),
    ).toBe(true);
  });

  it('ignores the external_id unique key and other errors', () => {
    expect(
      isDuplicateWebMappingError({ code: '23505', details: 'Key (supermarket_id, external_id)=(a, x) already exists.' }),
    ).toBe(false);
    expect(
      isDuplicateWebMappingError({
        code: '23505',
        message: 'duplicate key value violates unique constraint "uq_supermarket_products_one_active_web"',
      }),
    ).toBe(true);
    expect(isDuplicateWebMappingError({ code: '23503', details: 'Key (supermarket_id, product_id)' })).toBe(false);
    expect(isDuplicateWebMappingError(new Error('boom'))).toBe(false);
    expect(isDuplicateWebMappingError(null)).toBe(false);
  });
});

describe('detectSupermarket: Coto', () => {
  it('recognizes the new coto.com.ar store and the old cotodigital one', () => {
    expect(detectSupermarket('https://www.coto.com.ar/sitios/cdigi/productos/x/_/R-00591050-00591050-200')).toBe('coto');
    expect(detectSupermarket('https://coto.com.ar/sitios/cdigi/productos/x/_/R-00591050-00591050-200')).toBe('coto');
    expect(detectSupermarket('https://www.cotodigital.com.ar/sitios/cdigi/productos/x/_/R-00591050-00591050-200')).toBe('coto');
  });
});
