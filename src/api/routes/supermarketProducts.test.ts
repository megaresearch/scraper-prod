/**
 * PATCH /v1/supermarket-products/:id answers 409, not 500, when the
 * one-active-web-mapping index (migration 042) refuses the change: resuming a
 * web mapping, or binding it to a product that already has one at the chain.
 * It also writes the pause reason (migration 051), and DELETE refuses a
 * mapping whose rows the client already holds.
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
  current: { is_active: true, pause_reason: null as string | null },
  updates: [] as Array<Record<string, unknown>>,
  deleted: 0,
  served: 0,
}));

vi.mock('../../shared/db.js', () => {
  const read = {
    select: () => read,
    eq: () => read,
    maybeSingle: async () => ({ data: { ...MAPPING, ...state.current }, error: null }),
    single: async () => ({ data: { ...MAPPING, is_active: true }, error: null }),
    then: (resolve: (v: unknown) => unknown) => resolve({ data: [], count: 0, error: null }),
  };
  return {
    db: {
      from: () => ({
        ...read,
        update: (columns: Record<string, unknown>) => {
          state.updates.push(columns);
          return { eq: async () => ({ error: state.updateError }) };
        },
        delete: () => ({
          eq: async () => {
            state.deleted += 1;
            return { error: null };
          },
        }),
      }),
    },
  };
});
vi.mock('../../shared/clientPricingStore.js', () => ({
  servedRowsOfMappings: async () => state.served,
}));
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
  state.current = { is_active: true, pause_reason: null };
  state.updates = [];
  state.deleted = 0;
  state.served = 0;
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

describe('PATCH /v1/supermarket-products/:id and the pause reason', () => {
  it('pauses as operativa when no reason is given, without touching keep_history', async () => {
    const { status } = await patch({ is_active: false });
    expect(status).toBe(200);
    expect(state.updates).toEqual([{ is_active: false, pause_reason: 'operativa' }]);
  });

  it('pauses with a reason that takes the rows away, and clears keep_history', async () => {
    const { status } = await patch({ is_active: false, pause_reason: 'mapeo_incorrecto' });
    expect(status).toBe(200);
    expect(state.updates).toEqual([
      { is_active: false, pause_reason: 'mapeo_incorrecto', keep_history: false },
    ]);
  });

  it('clears the reason when resuming', async () => {
    state.current = { is_active: false, pause_reason: 'fuera_de_catalogo' };
    const { status } = await patch({ is_active: true });
    expect(status).toBe(200);
    expect(state.updates).toEqual([{ is_active: true, pause_reason: null }]);
  });

  it('changes the reason of a paused mapping', async () => {
    state.current = { is_active: false, pause_reason: 'operativa' };
    const { status } = await patch({ pause_reason: 'fuera_de_catalogo' });
    expect(status).toBe(200);
    expect(state.updates).toEqual([
      { is_active: false, pause_reason: 'fuera_de_catalogo', keep_history: false },
    ]);
  });

  it('keeps the reason of an already paused mapping when none is given', async () => {
    state.current = { is_active: false, pause_reason: 'mapeo_incorrecto' };
    await patch({ is_active: false });
    expect(state.updates).toEqual([
      { is_active: false, pause_reason: 'mapeo_incorrecto', keep_history: false },
    ]);
  });

  it('leaves an unclassified paused mapping unclassified when no reason is given', async () => {
    state.current = { is_active: false, pause_reason: null };
    await patch({ is_active: false });
    expect(state.updates).toEqual([{ is_active: false }]);
  });

  it('answers 409 to a reason alone on an active mapping', async () => {
    const { status, json } = await patch({ pause_reason: 'operativa' });
    expect(status).toBe(409);
    expect(JSON.stringify(json)).toContain('mapping_active');
    expect(state.updates).toEqual([]);
  });

  it('answers 400 to resuming with a reason, or to an unknown reason', async () => {
    expect((await patch({ is_active: true, pause_reason: 'operativa' })).status).toBe(400);
    expect((await patch({ is_active: false, pause_reason: 'otra' })).status).toBe(400);
    expect(state.updates).toEqual([]);
  });
});

describe('DELETE /v1/supermarket-products/:id and the rows the client holds', () => {
  async function del(): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(`${base}/v1/supermarket-products/${MAPPING.id}`, { method: 'DELETE' });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  it('answers 409 and deletes nothing once the client has rows of it', async () => {
    state.served = 12;
    const { status, json } = await del();
    expect(status).toBe(409);
    expect(JSON.stringify(json)).toContain('published_history');
    expect(state.deleted).toBe(0);
  });

  it('deletes a mapping the client never received', async () => {
    const { status } = await del();
    expect(status).toBe(200);
    expect(state.deleted).toBe(1);
  });
});
