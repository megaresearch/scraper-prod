import { describe, expect, it } from 'vitest';
import { toPriceData } from '../api/lib/clientPricing.js';
import {
  buildFila,
  clientRowValues,
  FILA_KEYS,
  filaHash,
  SERVED_KEYS,
  servedRow,
} from './clientPricingRows.js';
import { buildAyudinPriceRefBySource, idxVsCompetenciaBySource } from './priceIndicators.js';

// AERO_DESINF_332_A (Ayudín) and AERO_DESINF_332_A1 (competitor).
const AYUDIN = '7793253005061';
const COMPETIDOR = '7791290795785';

function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ID: 1,
    Fecha_Creacion: '2026-12-01T09:00:00+00:00',
    Fecha_Actualizacion: '2026-12-01T09:00:00+00:00',
    Fecha_Relevamiento: '2026-12-01',
    Canal: 'MAYORISTA',
    Cadena: 'MAXI CONSUMO',
    EAN: AYUDIN,
    Precio_Regular: '100',
    Fuente: 'Web',
    ...over,
  };
}

describe('key order', () => {
  it('serves the view columns in the order the API has always used, then Fuente and fl_borrado', () => {
    const current = Object.keys(toPriceData(row()));
    expect(SERVED_KEYS.slice(0, current.length)).toEqual(current);
    expect(SERVED_KEYS.slice(current.length)).toEqual(['Fuente', 'fl_borrado']);
  });

  it('keeps in fila every served value but the id, the dates and the flag', () => {
    expect(FILA_KEYS).toEqual(SERVED_KEYS.slice(3, -1));
    expect(Object.keys(buildFila(row(), ''))).toEqual([...FILA_KEYS]);
  });

  it('builds the same values as the current API for the shared columns', () => {
    const served = toPriceData(row(), new Map());
    const values = clientRowValues(row(), served.IDX_VS_COMPETENCIA);
    for (const [k, v] of Object.entries(values)) expect(served[k as keyof typeof served]).toBe(v);
  });
});

describe('filaHash', () => {
  it('depends on the values, not on the key order of the object', () => {
    const fila = buildFila(row(), '');
    const shuffled = Object.fromEntries(Object.entries(fila).reverse());
    expect(filaHash(shuffled)).toBe(filaHash(fila));
  });

  it('changes when a single value changes, Fuente included', () => {
    const base = filaHash(buildFila(row(), ''));
    expect(filaHash(buildFila(row({ Precio_Regular: '101' }), ''))).not.toBe(base);
    expect(filaHash(buildFila(row({ Fuente: 'Local' }), ''))).not.toBe(base);
    expect(filaHash(buildFila(row(), '5%'))).not.toBe(base);
  });

  it('does not see the id or the dates of the snapshot', () => {
    const base = filaHash(buildFila(row(), ''));
    expect(filaHash(buildFila(row({ ID: 2, Fecha_Creacion: 'x', Fecha_Actualizacion: 'y' }), ''))).toBe(base);
  });
});

describe('servedRow', () => {
  it('returns the stored row with every key in order and every value a string', () => {
    const fila = buildFila(row(), '');
    const out = servedRow({
      pricing_id: 42,
      fecha_creacion: '2026-12-01T09:00:00+00:00',
      fecha_modificacion: '2026-12-30T12:00:00+00:00',
      fl_borrado: 1,
      fila,
    });
    expect(Object.keys(out)).toEqual([...SERVED_KEYS]);
    expect(out.Pricing_Id).toBe('42');
    expect(out.Fecha_Modificacion).toBe('2026-12-30T12:00:00+00:00');
    expect(out.fl_borrado).toBe('1');
    expect(out.Fuente).toBe('Web');
    expect(Object.values(out).every((v) => typeof v === 'string')).toBe(true);
  });

  it('fills a key missing from an older fila with an empty string', () => {
    const out = servedRow({ pricing_id: '7', fecha_creacion: 'a', fecha_modificacion: 'b', fl_borrado: '0', fila: {} });
    expect(out.Precio_Regular).toBe('');
    expect(out.Fuente).toBe('');
  });
});

describe('IDX_VS_COMPETENCIA by source', () => {
  const day = [
    row({ ID: 10, EAN: AYUDIN, Fuente: 'Local', Precio_Regular: '100' }),
    row({ ID: 11, EAN: AYUDIN, Fuente: 'Folleto', Precio_Regular: '80' }),
  ];
  const ref = buildAyudinPriceRefBySource(day);

  it('compares a competitor with the Ayudín row of its own source', () => {
    const folleto = row({ ID: 20, EAN: COMPETIDOR, Fuente: 'Folleto', Precio_Regular: '88' });
    expect(idxVsCompetenciaBySource(folleto, ref)).toBe('10%');
    const local = row({ ID: 21, EAN: COMPETIDOR, Fuente: 'Local', Precio_Regular: '88' });
    expect(idxVsCompetenciaBySource(local, ref)).toBe('-12%');
  });

  it('falls back to local, then web, then flyer when its source has no Ayudín row', () => {
    const web = row({ ID: 22, EAN: COMPETIDOR, Fuente: 'Web', Precio_Regular: '88' });
    expect(idxVsCompetenciaBySource(web, ref)).toBe('-12%');
    const onlyFolleto = buildAyudinPriceRefBySource([day[1]!]);
    expect(idxVsCompetenciaBySource(web, onlyFolleto)).toBe('10%');
  });

  it('is empty for an Ayudín row and when no source has a reference', () => {
    expect(idxVsCompetenciaBySource(day[0]!, ref)).toBe('');
    const otherChain = row({ ID: 23, EAN: COMPETIDOR, Cadena: 'VITAL', Fuente: 'Local', Precio_Regular: '88' });
    expect(idxVsCompetenciaBySource(otherChain, ref)).toBe('');
  });
});
