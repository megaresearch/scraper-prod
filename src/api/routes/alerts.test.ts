/**
 * GET /v1/alerts against a simulated database (no Supabase): the `type`
 * filter, alone, as a comma list and with the other filters.
 */

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface Call {
  table: string;
  filters: Array<[op: string, column: string, value: unknown]>;
  range?: [number, number];
}

const fake = vi.hoisted(() => {
  const calls: Call[] = [];
  const tables: Record<string, Record<string, unknown>[]> = { alerts: [] };

  function run(call: Call): { data: Record<string, unknown>[]; error: null; count: number } {
    let rows = [...(tables[call.table] ?? [])];
    for (const [op, column, value] of call.filters) {
      rows = rows.filter((r) => {
        if (op === 'eq') return String(r[column]) === String(value);
        if (op === 'in') return (value as unknown[]).map(String).includes(String(r[column]));
        return true;
      });
    }
    const count = rows.length;
    if (call.range) rows = rows.slice(call.range[0], call.range[1] + 1);
    return { data: rows, error: null, count };
  }

  function from(table: string) {
    const call: Call = { table, filters: [] };
    calls.push(call);
    const q = {
      select: () => q,
      order: () => q,
      eq: (c: string, v: unknown) => (call.filters.push(['eq', c, v]), q),
      in: (c: string, v: unknown) => (call.filters.push(['in', c, v]), q),
      range(a: number, b: number) {
        call.range = [a, b];
        return q;
      },
      then<T>(resolve: (v: ReturnType<typeof run>) => T, reject?: (e: unknown) => T) {
        return Promise.resolve(run(call)).then(resolve, reject);
      },
    };
    return q;
  }

  return { calls, tables, db: { from } };
});

vi.mock('../../shared/db.js', () => ({ db: fake.db }));

const { alertsRouter } = await import('./alerts.js');
const { errorHandler } = await import('../middleware/errorHandler.js');

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use('/v1/alerts', alertsRouter);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/alerts`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  fake.calls.length = 0;
  fake.tables.alerts = [
    { id: 'a1', type: 'data_quality', severity: 'info', status: 'open', supermarket_id: 'coto' },
    { id: 'a2', type: 'price_anomaly', severity: 'warning', status: 'open', supermarket_id: 'jumbo' },
    { id: 'a3', type: 'supermarket_down', severity: 'critical', status: 'open', supermarket_id: 'vea' },
    { id: 'a4', type: 'data_quality', severity: 'info', status: 'resolved', supermarket_id: 'vea' },
    { id: 'a5', type: 'revista_review', severity: 'info', status: 'open', supermarket_id: null },
  ];
});

async function get(query: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${query}`);
  return { status: res.status, body: await res.json() };
}

const ids = (body: { data: Array<{ id: string }> }) => body.data.map((a) => a.id);

describe('GET /v1/alerts?type=', () => {
  it('keeps one type', async () => {
    const { status, body } = await get('?type=data_quality');
    expect(status).toBe(200);
    expect(ids(body)).toEqual(['a1', 'a4']);
    expect(body.pagination.total).toBe(2);
  });

  it('keeps any type of a comma list, the monitoring preset', async () => {
    const { status, body } = await get('?type=data_quality,%20price_anomaly');
    expect(status).toBe(200);
    expect(ids(body)).toEqual(['a1', 'a2', 'a4']);
    expect(fake.calls[0]?.filters).toContainEqual(['in', 'type', ['data_quality', 'price_anomaly']]);
  });

  it('combines with status and supermarket', async () => {
    const { body } = await get('?type=data_quality,price_anomaly&status=open&supermarket=coto');
    expect(ids(body)).toEqual(['a1']);
  });

  it('lists every type without the filter', async () => {
    const { body } = await get('');
    expect(ids(body)).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']);
    expect(fake.calls[0]?.filters.some(([, column]) => column === 'type')).toBe(false);
  });

  it('rejects a type the backend does not raise, alone or in a list', async () => {
    for (const query of ['?type=bogus', '?type=data_quality,bogus', '?type=,']) {
      const { status, body } = await get(query);
      expect(status, query).toBe(400);
      expect(body.error.code, query).toBe('INVALID_REQUEST');
    }
    expect(fake.calls).toHaveLength(0);
  });
});
