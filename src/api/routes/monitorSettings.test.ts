/**
 * GET/PUT /v1/monitor/settings over real HTTP, with the API key checks of
 * src/api/app.ts (requireApiKey + enforceScopes) and a simulated database:
 * the panel reads and changes the price thresholds, the client's key cannot
 * do either, and a missing or invalid row shows the code defaults.
 */

import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface KeyRow {
  id: string;
  name: string;
  is_active: boolean;
  scopes: string[] | null;
}

const fake = vi.hoisted(() => {
  const keys = new Map<string, KeyRow>();
  const settings: Array<Record<string, unknown>> = [];
  const upserts: Array<Record<string, unknown>> = [];
  const state = { failRead: false };

  function apiKeys() {
    let hash: string | undefined;
    const q = {
      select: () => q,
      update: () => q,
      eq: (column: string, value: string) => {
        if (column === 'key_hash') hash = value;
        return q;
      },
      maybeSingle: async () => ({ data: hash ? (keys.get(hash) ?? null) : null, error: null }),
      then: (resolve: (r: { error: null }) => void) => resolve({ error: null }),
    };
    return q;
  }

  function monitorSettings() {
    let pending: Record<string, unknown> | null = null;
    const q = {
      select: () => q,
      upsert(row: Record<string, unknown>) {
        pending = row;
        return q;
      },
      async single() {
        const row = pending!;
        upserts.push(row);
        const i = settings.findIndex((s) => s.key === row.key);
        if (i >= 0) settings[i] = { ...row };
        else settings.push({ ...row });
        return { data: { ...row }, error: null };
      },
      then<T>(resolve: (v: { data: unknown; error: unknown }) => T, reject?: (e: unknown) => T) {
        const result = state.failRead
          ? { data: null, error: { message: 'relation "monitor_settings" does not exist', code: '42P01' } }
          : { data: settings.map((s) => ({ ...s })), error: null };
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return q;
  }

  const db = {
    from(table: string) {
      if (table === 'api_keys') return apiKeys();
      if (table === 'monitor_settings') return monitorSettings();
      throw new Error(`unexpected table ${table}`);
    },
  };
  return { keys, settings, upserts, state, db };
});

vi.mock('../../shared/db.js', () => ({
  db: fake.db,
  PG_PAGE_SIZE: 1000,
  PG_IN_CHUNK_SIZE: 200,
  fetchAllPages: async () => [],
  fetchInChunks: async () => [],
}));

const { monitorRouter } = await import('./monitor.js');
const { requireApiKey, enforceScopes } = await import('../middleware/auth.js');
const { errorHandler } = await import('../middleware/errorHandler.js');
const { MONITOR_RULES_VERSION } = await import('../../monitor/rules.js');

function addKey(plaintext: string, scopes: string[] | null): void {
  const hash = createHash('sha256').update(plaintext).digest('hex');
  fake.keys.set(hash, { id: plaintext, name: plaintext, is_active: true, scopes });
}

addKey('panel-key', null);
addKey('client-key', ['client-pricing']);
addKey('instore-key', ['in-store']);
addKey('promos-key', ['promos']);

const SEED = {
  key: 'prices',
  value: { jumpPct: 20, dropPct: 10, peerDeviationPct: 50, minPeers: 2 },
  updated_at: '2026-12-15T12:00:00+00:00',
  updated_by: null,
};

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/v1', requireApiKey, enforceScopes);
  app.use('/v1/monitor', monitorRouter);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/monitor/settings`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  fake.settings.length = 0;
  fake.settings.push(structuredClone(SEED));
  fake.upserts.length = 0;
  fake.state.failRead = false;
});

async function call(
  method: 'GET' | 'PUT',
  path: string,
  key: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'X-API-Key': key, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() };
}

const VALID = { jumpPct: 25, dropPct: 12.5, peerDeviationPct: 40, minPeers: 3 };

describe('GET /v1/monitor/settings', () => {
  it('shows the seeded price thresholds, their defaults and ranges', async () => {
    const { status, body } = await call('GET', '', 'panel-key');
    expect(status).toBe(200);
    expect(body.data.rules_version).toBe(MONITOR_RULES_VERSION);
    expect(body.data.settings.prices).toEqual({
      key: 'prices',
      value: SEED.value,
      defaults: SEED.value,
      source: 'db',
      problem: null,
      updated_at: SEED.updated_at,
      updated_by: null,
      limits: {
        jumpPct: { min: 0, max: 100, integer: false, min_exclusive: true },
        dropPct: { min: 0, max: 100, integer: false, min_exclusive: true },
        peerDeviationPct: { min: 0, max: 100, integer: false, min_exclusive: true },
        minPeers: { min: 1, max: 10, integer: true, min_exclusive: false },
      },
    });
  });

  it('shows the code defaults, and why, without a row', async () => {
    fake.settings.length = 0;
    const { status, body } = await call('GET', '', 'panel-key');
    expect(status).toBe(200);
    expect(body.data.settings.prices).toMatchObject({
      value: SEED.value,
      source: 'default',
      problem: { code: 'missing' },
      updated_at: null,
      updated_by: null,
    });
    expect(body.data.rules_version).toBe(MONITOR_RULES_VERSION);
  });

  it('shows the code defaults with an invalid row', async () => {
    fake.settings[0]!.value = { jumpPct: 0, dropPct: 10, peerDeviationPct: 50, minPeers: 2 };
    const { body } = await call('GET', '', 'panel-key');
    expect(body.data.settings.prices).toMatchObject({ value: SEED.value, source: 'default', problem: { code: 'invalid' } });
    expect(body.data.settings.prices.problem.detail).toContain('jumpPct');
  });

  it('shows the code defaults when the table cannot be read (migration not applied)', async () => {
    fake.state.failRead = true;
    const { status, body } = await call('GET', '', 'panel-key');
    expect(status).toBe(200);
    expect(body.data.settings.prices).toMatchObject({ value: SEED.value, source: 'default', problem: { code: 'unreadable' } });
  });
});

describe('PUT /v1/monitor/settings/:key', () => {
  it('saves the price thresholds with the key name and the time', async () => {
    const before = Date.now();
    const { status, body } = await call('PUT', '/prices', 'panel-key', VALID);
    expect(status).toBe(200);
    expect(fake.upserts).toHaveLength(1);
    expect(fake.upserts[0]).toMatchObject({ key: 'prices', value: VALID, updated_by: 'panel-key' });
    expect(Date.parse(String(fake.upserts[0]!.updated_at))).toBeGreaterThanOrEqual(before - 1000);

    expect(body.data.settings.prices).toMatchObject({ value: VALID, source: 'db', updated_by: 'panel-key' });
    expect(body.data.rules_version).not.toBe(MONITOR_RULES_VERSION);

    // What the next pass and the next GET read.
    const again = await call('GET', '', 'panel-key');
    expect(again.body.data.settings.prices.value).toEqual(VALID);
    expect(again.body.data.rules_version).toBe(body.data.rules_version);
  });

  it('goes back to the seed version when the defaults are saved again', async () => {
    await call('PUT', '/prices', 'panel-key', VALID);
    const { body } = await call('PUT', '/prices', 'panel-key', SEED.value);
    expect(body.data.rules_version).toBe(MONITOR_RULES_VERSION);
  });

  it('creates the row when it is missing', async () => {
    fake.settings.length = 0;
    const { status, body } = await call('PUT', '/prices', 'panel-key', VALID);
    expect(status).toBe(200);
    expect(body.data.settings.prices).toMatchObject({ value: VALID, source: 'db' });
  });

  it.each([
    ['a zero percentage', { ...VALID, jumpPct: 0 }, 'jumpPct'],
    ['a percentage over 100', { ...VALID, peerDeviationPct: 100.5 }, 'peerDeviationPct'],
    ['a negative drop', { ...VALID, dropPct: -1 }, 'dropPct'],
    ['fractional chains', { ...VALID, minPeers: 2.5 }, 'minPeers'],
    ['more than ten chains', { ...VALID, minPeers: 11 }, 'minPeers'],
    ['a number as text', { ...VALID, jumpPct: '25' }, 'jumpPct'],
    ['a missing field', { jumpPct: 25, dropPct: 10, peerDeviationPct: 50 }, 'minPeers'],
  ])('rejects %s with 400 and saves nothing', async (_label, payload, field) => {
    const { status, body } = await call('PUT', '/prices', 'panel-key', payload);
    expect(status).toBe(400);
    expect(body.error.code).toBe('INVALID_REQUEST');
    expect(body.error.details.map((d: { path: string }) => d.path)).toContain(field);
    expect(fake.upserts).toHaveLength(0);
  });

  it('rejects unknown fields and a body that is not an object', async () => {
    expect((await call('PUT', '/prices', 'panel-key', { ...VALID, jumpPtc: 30 })).status).toBe(400);
    expect((await call('PUT', '/prices', 'panel-key', [VALID])).status).toBe(400);
    expect(fake.upserts).toHaveLength(0);
  });

  it('answers 404 for a family that is not editable', async () => {
    const { status, body } = await call('PUT', '/missing', 'panel-key', { windowDays: 7 });
    expect(status).toBe(404);
    expect(body.error.code).toBe('NOT_FOUND');
    expect(fake.upserts).toHaveLength(0);
  });
});

describe('who may read and change them', () => {
  it("rejects the client's key: neither read nor write", async () => {
    expect((await call('GET', '', 'client-key')).status).toBe(403);
    expect((await call('PUT', '/prices', 'client-key', VALID)).status).toBe(403);
    expect(fake.upserts).toHaveLength(0);
  });

  it('rejects the other scoped keys', async () => {
    for (const key of ['instore-key', 'promos-key']) {
      expect((await call('GET', '', key)).status, key).toBe(403);
      expect((await call('PUT', '/prices', key, VALID)).status, key).toBe(403);
    }
    expect(fake.upserts).toHaveLength(0);
  });

  it('rejects a request without a valid key', async () => {
    expect((await call('GET', '', 'nope')).status).toBe(401);
    expect((await call('PUT', '/prices', 'nope', VALID)).status).toBe(401);
  });

  it('rejects scoped keys on its own, should a scope ever reach /v1/monitor', async () => {
    const app = express();
    app.use(express.json());
    app.use('/v1', requireApiKey); // no enforceScopes
    app.use('/v1/monitor', monitorRouter);
    app.use(errorHandler);
    const bare = app.listen(0);
    await new Promise<void>((resolve) => bare.once('listening', () => resolve()));
    try {
      const url = `http://127.0.0.1:${(bare.address() as AddressInfo).port}/v1/monitor/settings`;
      const get = await fetch(url, { headers: { 'X-API-Key': 'client-key' } });
      expect(get.status).toBe(403);
      expect((await get.json()).error.message).toContain('full-access');
      const put = await fetch(`${url}/prices`, {
        method: 'PUT',
        headers: { 'X-API-Key': 'client-key', 'Content-Type': 'application/json' },
        body: JSON.stringify(VALID),
      });
      expect(put.status).toBe(403);
      expect(fake.upserts).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => bare.close(() => resolve()));
    }
  });
});
