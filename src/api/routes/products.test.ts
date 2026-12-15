/**
 * POST /v1/products and /bulk-import answer with the existing mapping when
 * the product is already mapped at the chain under another URL.
 */

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IngestResult } from '../../ingest/index.js';
import { errorHandler } from '../middleware/errorHandler.js';
import { productsRouter } from './products.js';

const ingest = vi.hoisted(() => ({ result: null as unknown }));

vi.mock('../../shared/db.js', () => ({ db: {} }));
vi.mock('../../shared/catalog.js', () => ({ getCatalogEans: async () => new Map() }));
vi.mock('../../ingest/index.js', () => ({ ingestUrl: async () => ingest.result }));
vi.mock('../../ingest/catalogWarning.js', () => ({ catalogWarningFor: async () => null }));

const NEW_URL = 'https://www.cotodigital.com.ar/p/9';
const EXISTING_URL = 'https://www.cotodigital.com.ar/p/1';

const DUPLICATE: IngestResult = {
  url: NEW_URL,
  canonicalUrl: EXISTING_URL,
  supermarketId: 'coto',
  supermarketProductId: 'sp-web',
  externalId: 'ext-1',
  alreadyExisted: true,
  scrape: null,
  mappingWarning: {
    code: 'duplicate_web_mapping',
    message: `This product already has an active web mapping at coto (${EXISTING_URL}); no second mapping was created.`,
    existing: { supermarketProductId: 'sp-web', externalId: 'ext-1', externalUrl: EXISTING_URL },
    attempted: { externalId: 'ext-9', externalUrl: NEW_URL },
  },
};

const EXPECTED_WARNING = {
  code: 'duplicate_web_mapping',
  message: DUPLICATE.mappingWarning!.message,
  existing: { supermarket_product_id: 'sp-web', external_id: 'ext-1', external_url: EXISTING_URL },
  attempted: { external_id: 'ext-9', external_url: NEW_URL },
};

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/v1/products', productsRouter);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  ingest.result = DUPLICATE;
});

async function post(path: string, body: unknown): Promise<{ status: number; json: { data: Record<string, unknown> } }> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as { data: Record<string, unknown> } };
}

describe('POST /v1/products with a product already mapped at the chain', () => {
  it('answers 200 with the existing mapping and the warning', async () => {
    const { status, json } = await post('/v1/products', { url: NEW_URL });
    expect(status).toBe(200);
    expect(json.data).toMatchObject({
      url: NEW_URL,
      supermarket_product_id: 'sp-web',
      already_existed: true,
      mapping_warning: EXPECTED_WARNING,
    });
  });

  it('answers mapping_warning null otherwise', async () => {
    ingest.result = { ...DUPLICATE, alreadyExisted: false, supermarketProductId: 'sp-new', mappingWarning: undefined };
    const { status, json } = await post('/v1/products', { url: NEW_URL });
    expect(status).toBe(201);
    expect(json.data.mapping_warning).toBeNull();
  });
});

describe('POST /v1/products/bulk-import with a product already mapped at the chain', () => {
  it('counts it as skipped and returns the warning in its result', async () => {
    const { status, json } = await post('/v1/products/bulk-import', { urls: [NEW_URL] });
    expect(status).toBe(200);
    expect(json.data.summary).toEqual({ total: 1, imported: 0, skipped: 1, failed: 0 });
    expect((json.data.results as Array<Record<string, unknown>>)[0]?.mapping_warning).toEqual(EXPECTED_WARNING);
  });
});
