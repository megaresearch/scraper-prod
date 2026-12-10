import { describe, expect, it } from 'vitest';
import {
  cadenaLabel,
  clientBaseMonthWindows,
  instorePreviewRowId,
  utcCalendarDate,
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

describe('instorePreviewRowId', () => {
  it('is stable and fits in a signed 60-bit integer', () => {
    const id = instorePreviewRowId('6f4b1c2a-7d3e-4f10-9a2b-1c3d5e7f90ab');
    expect(id).toBe(instorePreviewRowId('6f4b1c2a-7d3e-4f10-9a2b-1c3d5e7f90ab'));
    expect(id >= -(1n << 59n) && id < 1n << 59n).toBe(true);
  });
});
