/**
 * GET /v1/price-history against a simulated database (no Supabase): the
 * route reads client_base one bounded day at a time, joins the raw_data marks,
 * and marks Poett aerosol in Maxi Carrefour on 30/10. The thresholds come from
 * monitor_settings, as the monitoring's.
 */

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface Call {
  table: string;
  select?: string;
  filters: Array<[op: string, column: string, value: unknown]>;
  limit?: number;
  range?: [number, number];
}

const fake = vi.hoisted(() => {
  const calls: Call[] = [];
  const tables: Record<string, Record<string, unknown>[]> = {
    supermarkets: [],
    products: [],
    client_base: [],
    price_snapshots: [],
    monitor_settings: [],
  };

  function run(call: Call): { data: Record<string, unknown>[]; error: null } {
    let rows = [...(tables[call.table] ?? [])];
    for (const [op, column, value] of call.filters) {
      if (op === 'or') continue; // the fixture holds only rows that have marks
      const col = call.table === 'price_snapshots' && column === 'scraped_at' ? 'scraped_at' : column;
      rows = rows.filter((r) => {
        const v = r[col];
        if (op === 'eq') return String(v) === String(value);
        if (op === 'gt') return Number(v) > Number(value);
        if (op === 'gte') return String(v) >= String(value);
        if (op === 'lt') return String(v) < String(value);
        return true;
      });
    }
    if (call.table === 'client_base') rows.sort((a, b) => Number(a.ID) - Number(b.ID));
    if (call.range) rows = rows.slice(call.range[0], call.range[1] + 1);
    if (call.limit !== undefined) rows = rows.slice(0, call.limit);
    return { data: rows, error: null };
  }

  function from(table: string) {
    const call: Call = { table, filters: [] };
    calls.push(call);
    const q = {
      select(cols: string) {
        call.select = cols;
        return q;
      },
      eq: (c: string, v: unknown) => (call.filters.push(['eq', c, v]), q),
      gt: (c: string, v: unknown) => (call.filters.push(['gt', c, v]), q),
      gte: (c: string, v: unknown) => (call.filters.push(['gte', c, v]), q),
      lt: (c: string, v: unknown) => (call.filters.push(['lt', c, v]), q),
      or: (expr: string) => (call.filters.push(['or', '', expr]), q),
      order: () => q,
      limit(n: number) {
        call.limit = n;
        return q;
      },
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

vi.mock('../../shared/db.js', () => ({
  db: fake.db,
  PG_PAGE_SIZE: 1000,
  PG_IN_CHUNK_SIZE: 200,
  async fetchAllPages<T>(runPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>) {
    const out: T[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await runPage(from, from + 999);
      if (error) throw error;
      out.push(...(data ?? []));
      if ((data ?? []).length < 1000) return out;
    }
  },
}));

const { priceHistoryRouter } = await import('./priceHistory.js');
const { errorHandler } = await import('../middleware/errorHandler.js');
const { clearPriceHistoryCache } = await import('../lib/priceHistory.js');

const POETT = '7790000000017';
const LAVANDINA = '7790000000024';

function seed(): void {
  fake.tables.supermarkets = [
    { id: 'maxi-carrefour', name: 'Carrefour Maxi Pedido', cadena_display_name: 'MAXI CARREFOUR', canal: 'MAY NACIONAL' },
    { id: 'coto', name: 'Coto Digital', cadena_display_name: 'COTO', canal: 'SPM NACIONAL' },
  ];
  fake.tables.products = [
    { id: 'p-poett', ean: POETT, name: 'Desodorante de ambiente en aerosol 360 ml', brand: 'POETT', category: 'AERO' },
    { id: 'p-lav', ean: LAVANDINA, name: 'Lavandina 1 L', brand: 'AYUDÍN', category: 'LAVANDINAS' },
  ];
  const view: Record<string, unknown>[] = [];
  const marks: Record<string, unknown>[] = [];
  let id = 100;
  for (const day of ['2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31']) {
    const offerDay = day >= '2026-10-30';
    id += 1;
    view.push({
      ID: id,
      Fecha_Relevamiento: day,
      Fecha_Creacion: `${day}T09:03:22.000Z`,
      Zona: 'CAPITAL Y GBA',
      Canal: 'MAY NACIONAL',
      Cadena: 'MAXI CARREFOUR',
      Categoria: 'AERO',
      Marca: 'POETT',
      EAN: POETT,
      Estado: 'Disponible',
      // The local copy has decision 3 applied: the regular of 29/10 carries on.
      Precio_Regular: 3229,
      Precio_c_Oferta_1: offerDay ? 2199 : null,
      Precio_c_Oferta_2: null,
      Promocion_1: offerDay ? 'Folleto Maxi' : null,
      Promocion_2: null,
      Precio_MasBajo: offerDay ? 2199 : 3229,
      URL: 'https://example.com/poett',
    });
    if (offerDay) {
      marks.push({
        id,
        scraped_at: `${day}T09:03:22.000Z`,
        source: null,
        regular_from_history: { regular: 3229, scraped_at: '2026-10-29T09:03:20.376+00:00', reason: 'offer_badge' },
        regular_missing: null,
      });
    }
    id += 1;
    view.push({
      ID: id,
      Fecha_Relevamiento: day,
      Fecha_Creacion: `${day}T09:10:00.000Z`,
      Zona: 'CAPITAL Y GBA',
      Canal: 'SPM NACIONAL',
      Cadena: 'COTO',
      Categoria: 'LAVANDINAS',
      Marca: 'AYUDÍN',
      EAN: LAVANDINA,
      Estado: 'Disponible',
      Precio_Regular: 1000,
      Precio_c_Oferta_1: null,
      Precio_c_Oferta_2: null,
      Promocion_1: null,
      Promocion_2: null,
      Precio_MasBajo: 1000,
      URL: null,
    });
  }
  fake.tables.client_base = view;
  fake.tables.price_snapshots = marks;
  fake.tables.monitor_settings = [
    {
      key: 'prices',
      value: { jumpPct: 20, dropPct: 10, peerDeviationPct: 50, minPeers: 2 },
      updated_at: '2026-12-15T12:00:00+00:00',
      updated_by: null,
    },
  ];
}

/** Reads of the window's data; the thresholds are read on every request. */
function dataReads(): number {
  return fake.calls.filter((c) => c.table !== 'monitor_settings').length;
}

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use('/v1/price-history', priceHistoryRouter);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/price-history`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seed();
  fake.calls.length = 0;
  clearPriceHistoryCache();
});

async function get(query: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${query}`);
  return { status: res.status, body: await res.json() };
}

describe('GET /v1/price-history', () => {
  it('marks Poett aerosol in Maxi Carrefour on 30/10 with the regular of days back', async () => {
    const { status, body } = await get('?to=2026-10-31&days=2');
    expect(status).toBe(200);
    expect(body.meta.window).toEqual({ from: '2026-10-30', to: '2026-10-31', days: 2 });
    expect(body.pagination).toMatchObject({ page: 1, total: 2 });

    const poett = body.data[0];
    expect(poett).toMatchObject({
      key: `maxi-carrefour|${POETT}|CAPITAL Y GBA`,
      zone: 'CAPITAL Y GBA',
      cadena: 'MAXI CARREFOUR',
      product_id: 'p-poett',
      sources: ['web'],
    });
    expect(poett.points.map((p: { date: string }) => p.date)).toEqual(['2026-10-30', '2026-10-31']);
    expect(poett.points[0]).toMatchObject({ regular: 3229, offer: 2199, regular_from_history: true });
    expect(poett.flags[0]).toMatchObject({
      rule: 'regular_inferred',
      date: '2026-10-30',
      value: 3229,
      reference: 2199,
      reference_date: '2026-10-29',
    });
    expect(poett.flags[0].message).toContain('29/10');

    expect(body.data[1]).toMatchObject({ key: `coto|${LAVANDINA}|CAPITAL Y GBA`, flags: [] });
    expect(body.meta.summary).toMatchObject({ series: 2, flagged_series: 1 });
    expect(body.meta.summary.by_rule.regular_inferred).toBe(1);
    expect(body.meta.rules.options).toMatchObject({ jumpPct: 20, dropPct: 10 });
    expect(body.meta.facets.supermarkets.map((s: { id: string }) => s.id)).toEqual(['coto', 'maxi-carrefour']);
  });

  it('reads the client view one bounded day at a time, with the context days before the window', async () => {
    await get('?to=2026-10-31&days=2');
    const viewCalls = fake.calls.filter((c) => c.table === 'client_base');
    const days = viewCalls.map((c) => c.filters.find(([op, col]) => op === 'eq' && col === 'Fecha_Relevamiento')?.[2]);
    // 2 days shown + 3 context days, oldest first.
    expect(days).toEqual(['2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31']);
    for (const c of viewCalls) {
      expect(c.filters).toContainEqual(['gte', 'Fecha_Creacion', expect.any(String)]);
      expect(c.filters).toContainEqual(['lt', 'Fecha_Creacion', expect.any(String)]);
      expect(c.limit).toBe(1000);
    }
    const marksCalls = fake.calls.filter((c) => c.table === 'price_snapshots');
    expect(marksCalls).toHaveLength(5);
    for (const c of marksCalls) {
      expect(c.select).toContain('raw_data->regular_from_history');
      expect(c.filters.some(([op]) => op === 'or')).toBe(true);
    }
  });

  it('filters by chain, source and flags without reading again', async () => {
    await get('?to=2026-10-31&days=2');
    const reads = dataReads();

    const flagged = await get('?to=2026-10-31&days=2&flagged=true');
    expect(flagged.body.data.map((s: { supermarket_id: string }) => s.supermarket_id)).toEqual(['maxi-carrefour']);

    const coto = await get('?to=2026-10-31&days=2&supermarket=coto');
    expect(coto.body.data.map((s: { ean: string }) => s.ean)).toEqual([LAVANDINA]);

    const flyer = await get('?to=2026-10-31&days=2&source=revista');
    expect(flyer.body.data).toEqual([]);
    expect(flyer.body.meta.summary.series).toBe(0);

    const poett = await get('?to=2026-10-31&days=2&product_id=p-poett&supermarket=maxi-carrefour');
    expect(poett.body.data.map((s: { key: string }) => s.key)).toEqual([`maxi-carrefour|${POETT}|CAPITAL Y GBA`]);

    const byRule = await get('?to=2026-10-31&days=2&rule=regular_inferred&category=aero');
    expect(byRule.body.data).toHaveLength(1);

    expect(dataReads()).toBe(reads); // served from the cached window
  });

  it('marks with the thresholds of monitor_settings, and a change applies on the next request', async () => {
    // Lavandina in Coto goes from 1000 to 1250 on 31/10: a 25 % jump.
    const last = fake.tables.client_base!.find((r) => r.EAN === LAVANDINA && r.Fecha_Relevamiento === '2026-10-31')!;
    last.Precio_Regular = 1250;
    last.Precio_MasBajo = 1250;
    const jumps = (body: { data: Array<{ ean: string; flags: Array<{ rule: string; date: string }> }> }) =>
      body.data.find((s) => s.ean === LAVANDINA)!.flags.filter((f) => f.rule === 'regular_jump');

    const seeded = await get('?to=2026-10-31&days=2');
    expect(seeded.body.meta.rules.options).toEqual({ jumpPct: 20, dropPct: 10, peerDeviationPct: 50, minPeers: 2 });
    expect(jumps(seeded.body)).toMatchObject([{ date: '2026-10-31' }]);

    // Changed from the panel: the cached window is not reused for other thresholds.
    fake.tables.monitor_settings![0]!.value = { jumpPct: 30, dropPct: 10, peerDeviationPct: 50, minPeers: 2 };
    const reads = dataReads();
    const raised = await get('?to=2026-10-31&days=2');
    expect(raised.body.meta.rules.options.jumpPct).toBe(30);
    expect(jumps(raised.body)).toEqual([]);
    expect(dataReads()).toBeGreaterThan(reads);
  });

  it('uses the code defaults when the row is missing or invalid', async () => {
    fake.tables.monitor_settings = [];
    const missing = await get('?to=2026-10-31&days=2');
    expect(missing.status).toBe(200);
    expect(missing.body.meta.rules.options).toEqual({ jumpPct: 20, dropPct: 10, peerDeviationPct: 50, minPeers: 2 });

    fake.tables.monitor_settings = [{ key: 'prices', value: { jumpPct: -3 }, updated_at: null, updated_by: 'x' }];
    const invalid = await get('?to=2026-10-31&days=2');
    expect(invalid.body.meta.rules.options.jumpPct).toBe(20);
  });

  it('rejects windows longer than 90 days and unknown rules', async () => {
    expect((await get('?days=91')).status).toBe(400);
    expect((await get('?days=0')).status).toBe(400);
    const bad = await get('?rule=nope');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_REQUEST');
    expect(fake.calls).toHaveLength(0);
  });
});
