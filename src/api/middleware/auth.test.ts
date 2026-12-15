/**
 * Key scopes over real HTTP: requireApiKey + enforceScopes + errorHandler, with
 * the api_keys table faked and stub handlers behind the same mount points as
 * src/api/app.ts.
 */

import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { Router } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { enforceScopes, requireApiKey, SCOPE_PREFIXES } from './auth.js';
import { errorHandler } from './errorHandler.js';

interface KeyRow {
  id: string;
  name: string;
  is_active: boolean;
  scopes: string[] | null;
}

const keysByHash = vi.hoisted(() => new Map<string, KeyRow>());

vi.mock('../../shared/db.js', () => ({
  db: {
    // Just enough of the query builder for the key lookup and the
    // fire-and-forget last_used_at update.
    from: () => {
      let keyHash: string | undefined;
      const builder = {
        select: () => builder,
        update: () => builder,
        eq: (column: string, value: string) => {
          if (column === 'key_hash') keyHash = value;
          return builder;
        },
        maybeSingle: async () => ({
          data: keyHash ? (keysByHash.get(keyHash) ?? null) : null,
          error: null,
        }),
        then: (resolve: (r: { error: null }) => void) => resolve({ error: null }),
      };
      return builder;
    },
  },
}));

function addKey(plaintext: string, scopes: string[] | null): void {
  const hash = createHash('sha256').update(plaintext).digest('hex');
  keysByHash.set(hash, { id: plaintext, name: plaintext, is_active: true, scopes });
}

addKey('client-key', ['client-pricing']);
addKey('instore-key', ['in-store']);
addKey('full-key', null);

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/v1', requireApiKey, enforceScopes);

  const data = Router();
  data.get('/pricing', (_req, res) => void res.json({ route: 'pricing' }));
  data.post('/pricing', (_req, res) => void res.json({ route: 'pricing-post' }));
  data.get('/export', (_req, res) => void res.json({ route: 'export' }));
  data.get('/catalog', (_req, res) => void res.json({ route: 'catalog' }));
  app.use('/v1/data', data);

  app.get('/v1/products', (_req, res) => void res.json({ route: 'products' }));
  app.get('/v1/in-store/supermarkets', (_req, res) => void res.json({ route: 'in-store' }));
  app.use(errorHandler);

  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function call(key: string, method: string, path: string): Promise<number> {
  const res = await fetch(`${base}${path}`, { method, headers: { 'X-API-Key': key } });
  await res.arrayBuffer();
  return res.status;
}

describe('client-pricing scope', () => {
  it('is a scope the create-api-key script accepts', () => {
    expect(Object.keys(SCOPE_PREFIXES)).toContain('client-pricing');
  });

  it('reads GET /v1/data/pricing, with or without a query string', async () => {
    expect(await call('client-key', 'GET', '/v1/data/pricing')).toBe(200);
    expect(
      await call('client-key', 'GET', '/v1/data/pricing?from=2026-12-01&to=2026-12-01&page=2&limit=500'),
    ).toBe(200);
  });

  it('gets 403 on every other /v1/data route', async () => {
    expect(await call('client-key', 'GET', '/v1/data/export')).toBe(403);
    expect(await call('client-key', 'GET', '/v1/data/catalog')).toBe(403);
    expect(await call('client-key', 'GET', '/v1/data/pricing/extra')).toBe(403);
  });

  it('gets 403 on routes outside /v1/data', async () => {
    expect(await call('client-key', 'GET', '/v1/products')).toBe(403);
    expect(await call('client-key', 'GET', '/v1/in-store/supermarkets')).toBe(403);
  });

  it('gets 403 with any other method on /v1/data/pricing', async () => {
    expect(await call('client-key', 'POST', '/v1/data/pricing')).toBe(403);
    expect(await call('client-key', 'DELETE', '/v1/data/pricing')).toBe(403);
  });
});

describe('the other keys keep working as before', () => {
  it('a full-access key reaches every route', async () => {
    expect(await call('full-key', 'GET', '/v1/data/export')).toBe(200);
    expect(await call('full-key', 'POST', '/v1/data/pricing')).toBe(200);
    expect(await call('full-key', 'GET', '/v1/products')).toBe(200);
  });

  it('an in-store key reaches only /v1/in-store', async () => {
    expect(await call('instore-key', 'GET', '/v1/in-store/supermarkets')).toBe(200);
    expect(await call('instore-key', 'GET', '/v1/data/pricing')).toBe(403);
  });

  it('an unknown key is rejected', async () => {
    expect(await call('nope', 'GET', '/v1/data/pricing')).toBe(401);
  });
});
