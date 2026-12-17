/**
 * PATCH /v1/supermarket-products/:id answers 409, not 500, when the
 * one-active-web-mapping index (migration 042) refuses the change: resuming a
 * web mapping, or binding it to a product that already has one at the chain.
 */

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../middleware/errorHandler.js';
import { supermarketProductsRouter } from './supermarketProducts.js';

const MAPPING = { id: 'sp-2', supermarket_id: 'coto', product_id: 'prod-1' };
const ACTIVE = {
  supermarketProductId: 'sp-1',
  externalId: 'ext-1',
  externalUrl: 'https://www.cotodigital.com.ar/p/1',
};
const INDEX_VIOLATION = {
  code: '23505',
  message: 'duplicate key value violates unique constraint "uq_supermarket_products_one_active_web"',
  details: 'Key (supermarket_id, product_id)=(coto, prod-1) already exists.',
};

const state = vi.hoisted(() => ({
  updateError: null as unknown,
  bindError: null as unknown,
}));

vi.mock('../../shared/db.js', () => {
  const read = {
    select: () => read,
    eq: () => read,
    maybeSingle: async () => ({ data: MAPPING, error: null }),
    single: async () => ({ data: { ...MAPPING, is_active: true }, error: null }),
  };
  return {
    db: {
      from: () => ({
        ...read,
        update: () => ({ eq: async () => ({ error: state.updateError }) }),
      }),
    },
  };
});
vi.mock('../../ingest/bindEan.js', () => ({
  bindMappingToEan: async () => {
    if (state.bindError) throw state.bindError;
    return { productId: 'prod-1' };
  },
}));
vi.mock('../../ingest/webMapping.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ingest/webMapping.js')>()),
  findActiveWebMapping: async () => ACTIVE,
}));

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/v1/supermarket-products', supermarketProductsRouter);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  state.updateError = null;
  state.bindError = null;
});

async function patch(body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}/v1/supermarket-products/${MAPPING.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe('PATCH /v1/supermarket-products/:id and the one-web-mapping index', () => {
  it('resumes a mapping when nothing else is active', async () => {
    const { status } = await patch({ is_active: true });
    expect(status).toBe(200);
  });

  it('answers 409 with the active mapping when resuming a second one', async () => {
    state.updateError = INDEX_VIOLATION;
    const { status, json } = await patch({ is_active: true });
    expect(status).toBe(409);
    expect(JSON.stringify(json)).toContain(ACTIVE.externalUrl);
    expect(JSON.stringify(json)).toContain('duplicate_web_mapping');
  });

  it('answers 409 when binding to a product already mapped at the chain', async () => {
    state.bindError = INDEX_VIOLATION;
    const { status, json } = await patch({ ean: '7790000000017' });
    expect(status).toBe(409);
    expect(JSON.stringify(json)).toContain('7790000000017');
  });

  it('keeps other database errors as errors', async () => {
    state.updateError = { code: '23503', message: 'foreign key violation' };
    const { status } = await patch({ is_active: true });
    expect(status).toBe(500);
  });
});
