import { describe, expect, it } from 'vitest';
import { changeReason, describeChange, movesMapping, parsePlan } from './mappingPlan.js';

const base = { supermarket_id: 'chain-a', external_id: '1001' };

describe('parsePlan', () => {
  it('keeps the three actions, with ean_actual null for asignar', () => {
    const plan = parsePlan([
      { ...base, ean_actual: '7790000000017', accion: 'remap', ean_nuevo: '7790000000024', motivo: 'lista 1' },
      { ...base, external_id: '1002', ean_actual: null, accion: 'asignar', ean_nuevo: '7790000000031' },
      { ...base, external_id: '1003', accion: 'asignar', ean_nuevo: '7790000000031' },
      { ...base, external_id: '1004', ean_actual: '7790000000017', accion: 'pause' },
    ]);
    expect(plan.map((e) => [e.accion, e.ean_actual, e.ean_nuevo ?? null])).toEqual([
      ['remap', '7790000000017', '7790000000024'],
      ['asignar', null, '7790000000031'],
      ['asignar', null, '7790000000031'],
      ['pause', '7790000000017', null],
    ]);
    expect(plan[0]!.motivo).toBe('lista 1');
  });

  it('refuses asignar on a mapping that already names an EAN', () => {
    expect(() =>
      parsePlan([{ ...base, ean_actual: '7790000000017', accion: 'asignar', ean_nuevo: '7790000000024' }]),
    ).toThrow(/plan entry 1: asignar .* ean_actual must be null/);
  });

  it('asks remap and pause for the EAN the mapping carries today', () => {
    expect(() => parsePlan([{ ...base, accion: 'remap', ean_nuevo: '7790000000024' }])).toThrow(/remap needs ean_actual/);
    expect(() => parsePlan([{ ...base, ean_actual: null, accion: 'pause' }])).toThrow(/pause needs ean_actual/);
  });

  it('asks remap and asignar for the new EAN, and refuses one on pause', () => {
    expect(() => parsePlan([{ ...base, ean_actual: '7790000000017', accion: 'remap' }])).toThrow(/remap needs ean_nuevo/);
    expect(() => parsePlan([{ ...base, accion: 'asignar' }])).toThrow(/asignar needs ean_nuevo/);
    expect(() =>
      parsePlan([{ ...base, ean_actual: '7790000000017', accion: 'pause', ean_nuevo: '7790000000024' }]),
    ).toThrow(/pause takes no ean_nuevo/);
  });

  it('checks the shape: an array, the ids, a known action, EANs of digits', () => {
    expect(() => parsePlan({})).toThrow(/JSON array/);
    expect(() => parsePlan([{ external_id: '1', ean_actual: '7790000000017', accion: 'pause' }])).toThrow(
      /supermarket_id and external_id/,
    );
    expect(() => parsePlan([{ ...base, ean_actual: '7790000000017', accion: 'borrar' }])).toThrow(/accion must be/);
    expect(() => parsePlan([{ ...base, accion: 'asignar', ean_nuevo: '779-000' }])).toThrow(/ean_nuevo must be 8 to 14 digits/);
    expect(() => parsePlan([{ ...base, external_id: 1001, ean_actual: '7790000000017', accion: 'pause' }])).toThrow(
      /external_id must be a string/,
    );
  });

  it('names the failing entry', () => {
    expect(() =>
      parsePlan([
        { ...base, ean_actual: '7790000000017', accion: 'pause' },
        { ...base, accion: 'remap' },
      ]),
    ).toThrow(/^plan entry 2:/);
  });
});

describe('describeChange, movesMapping and changeReason', () => {
  it('tell the three actions apart', () => {
    const [remap, asignar, pause] = parsePlan([
      { ...base, ean_actual: '7790000000017', accion: 'remap', ean_nuevo: '7790000000024' },
      { ...base, accion: 'asignar', ean_nuevo: '7790000000031' },
      { ...base, ean_actual: '7790000000017', accion: 'pause' },
    ]);
    expect([remap, asignar, pause].map((e) => describeChange(e!))).toEqual([
      '7790000000017 -> 7790000000024',
      '(no EAN) -> 7790000000031',
      '7790000000017 pause',
    ]);
    expect([remap, asignar, pause].map((e) => movesMapping(e!))).toEqual([true, true, false]);
    expect([remap, asignar, pause].map((e) => changeReason(e!))).toEqual(['remap_to_ean', 'assign_ean', 'pause']);
  });
});
