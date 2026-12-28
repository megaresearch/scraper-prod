import { describe, expect, it } from 'vitest';
import {
  cadenaLabel,
  cadenasForSupermarketFilter,
  clientBaseMonthWindows,
  clientBaseScrapedAtBounds,
  instorePreviewRowId,
  supermarketFilterValues,
  utcCalendarDate,
  type ChainLabelSource,
} from './clientBaseWindow.js';

describe('clientBaseMonthWindows', () => {
  it('splits a span on month boundaries without overlap or gaps', () => {
    expect(clientBaseMonthWindows('2026-07-31', '2026-12-10')).toEqual([
      { from: '2026-07-31', to: '2026-07-31' },
      { from: '2026-08-01', to: '2026-08-31' },
      { from: '2026-09-01', to: '2026-09-30' },
      { from: '2026-10-01', to: '2026-10-31' },
      { from: '2026-11-01', to: '2026-11-30' },
      { from: '2026-12-01', to: '2026-12-10' },
    ]);
  });

  it('keeps a single month as one window', () => {
    expect(clientBaseMonthWindows('2026-12-05', '2026-12-08')).toEqual([
      { from: '2026-12-05', to: '2026-12-08' },
    ]);
  });

  it('returns nothing when the end is before the floor', () => {
    expect(clientBaseMonthWindows('2026-12-10', '2026-12-01')).toEqual([]);
  });
});

describe('clientBaseScrapedAtBounds', () => {
  it('pads one day before from and two days after to, matching price-history', () => {
    expect(clientBaseScrapedAtBounds('2026-12-28', '2026-12-28')).toEqual({
      gte: '2026-12-27T00:00:00Z',
      lt: '2026-12-30T00:00:00Z',
    });
  });

  it('covers a multi-day window with the same pad', () => {
    expect(clientBaseScrapedAtBounds('2026-07-31', '2026-08-02')).toEqual({
      gte: '2026-07-30T00:00:00Z',
      lt: '2026-08-04T00:00:00Z',
    });
  });
});

describe('utcCalendarDate', () => {
  it('uses the UTC calendar day, matching scraped_at::date on a UTC database', () => {
    expect(utcCalendarDate('2026-12-08T09:00:10.852+00:00')).toBe('2026-12-08');
    expect(utcCalendarDate('2026-12-09T02:30:00.000Z')).toBe('2026-12-09');
  });
});

describe('cadenaLabel', () => {
  it('prefers the display name and otherwise uppercases the chain name', () => {
    expect(cadenaLabel('Coto', 'COTO')).toBe('COTO');
    expect(cadenaLabel('Coto', null)).toBe('COTO');
  });
});

describe('supermarket filter', () => {
  const chains: ChainLabelSource[] = [
    { id: 'maxi-carrefour', name: 'Carrefour Maxi Pedido', cadena_display_name: 'MAXI CARREFOUR' },
    { id: 'la-anonima', name: 'La Anónima', cadena_display_name: 'LA ANONIMA' },
    { id: 'coto', name: 'Coto Digital', cadena_display_name: 'COTO' },
    { id: 'mami', name: 'Mami', cadena_display_name: null },
  ];
  const labels = (raw: string) => cadenasForSupermarketFilter(supermarketFilterValues(raw), chains);

  it('splits the comma list, trimming and dropping blanks', () => {
    expect(supermarketFilterValues(' coto , ,maxi-carrefour,')).toEqual(['coto', 'maxi-carrefour']);
    expect(supermarketFilterValues(' , ')).toEqual([]);
    expect(supermarketFilterValues(undefined)).toEqual([]);
  });

  it('turns a chain id into the Cadena label the view shows', () => {
    expect(labels('maxi-carrefour')).toContain('MAXI CARREFOUR');
    expect(labels('la-anonima')).toContain('LA ANONIMA');
    // No display name: the view uppercases the name.
    expect(labels('mami')).toEqual(['MAMI']);
  });

  it('keeps a Cadena label as before', () => {
    expect(labels('MAXI CARREFOUR')).toEqual(['MAXI CARREFOUR']);
    expect(labels('COTO')).toEqual(['COTO']);
  });

  it('mixes ids and labels in one list', () => {
    const out = labels('maxi-carrefour,LA ANONIMA,coto');
    expect(out).toEqual(expect.arrayContaining(['MAXI CARREFOUR', 'LA ANONIMA', 'COTO']));
  });

  it('ignores case in ids and labels', () => {
    expect(labels('Maxi-Carrefour')).toContain('MAXI CARREFOUR');
    expect(labels('maxi carrefour')).toEqual(['MAXI CARREFOUR']);
    expect(labels('La Anonima')).toEqual(['LA ANONIMA']);
  });

  it('keeps an unknown value as an uppercased label that matches no chain', () => {
    expect(labels('no-such-chain')).toEqual(['NO-SUCH-CHAIN']);
    const known = new Set(chains.map((c) => cadenaLabel(c.name, c.cadena_display_name)));
    expect(labels('maxi-carrefour,no-such-chain').filter((l) => known.has(l))).toEqual(['MAXI CARREFOUR']);
  });

  it('matches a label shown in mixed case, which the uppercase-only filter missed', () => {
    const mixed: ChainLabelSource[] = [{ id: 'tienda', name: 'Tienda', cadena_display_name: 'Tienda Sur' }];
    expect(cadenasForSupermarketFilter(['TIENDA SUR'], mixed)).toContain('Tienda Sur');
    expect(cadenasForSupermarketFilter(['tienda'], mixed)).toContain('Tienda Sur');
  });
});

describe('instorePreviewRowId', () => {
  it('is stable and fits in a signed 60-bit integer', () => {
    const id = instorePreviewRowId('6f4b1c2a-7d3e-4f10-9a2b-1c3d5e7f90ab');
    expect(id).toBe(instorePreviewRowId('6f4b1c2a-7d3e-4f10-9a2b-1c3d5e7f90ab'));
    expect(id >= -(1n << 59n) && id < 1n << 59n).toBe(true);
  });
});
