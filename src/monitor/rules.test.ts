import { describe, expect, it } from 'vitest';
import type { TaxonomyEntry } from '../shared/taxonomy.js';
import type { PromoObservation } from '../shared/promoHealth.js';
import {
  evaluateRules,
  findingKey,
  MONITOR_RULES,
  MONITOR_RULES_VERSION,
  seriesRule,
  type MonitorRule,
} from './rules.js';
import { MONITOR_THRESHOLDS } from './thresholds.js';
import type { ClientRow, MappingInfo, MonitorInput, MonitorPhase, RawRow } from './types.js';
import { nameHasBrand, parseFormatSize, parseNameSizes, sizeMatches } from './match.js';

// Invented data shaped like the client's cases. EANs and ids are made up.
const DAY = '2026-11-20';
const EAN_POETT = '7700000000011';
const EAN_MORTIMER = '7700000000028';
const EAN_ODEX = '7700000000035';
const EAN_AYUDIN = '7700000000042';
const EAN_AYUDIN_GEL = '7700000000059';
const EAN_OUTSIDE = '7700000000066';

function entry(ean: string, brand: string, format: string, category = 'LIQUIDOS'): TaxonomyEntry {
  return {
    ean,
    category,
    subcategory: category,
    brand,
    manufacturer: 'FABRICANTE',
    format,
    variety: '',
    descriptionForms: `${category} ${brand} ${format}`,
  };
}

const CATALOG = new Map<string, TaxonomyEntry>([
  [EAN_POETT, entry(EAN_POETT, 'POETT', '27.5G', 'CANASTAS')],
  [EAN_MORTIMER, entry(EAN_MORTIMER, 'MORTIMER', 'CUADRICULADA', 'UTEN DE LIMP')],
  [EAN_ODEX, entry(EAN_ODEX, 'ODEX', '1L', 'LAVANDINAS')],
  [EAN_AYUDIN, entry(EAN_AYUDIN, 'AYUDÍN', '1L', 'LAVANDINAS')],
  [EAN_AYUDIN_GEL, entry(EAN_AYUDIN_GEL, 'AYUDÍN', '700', 'LAVANDINAS')],
]);

let nextId = 1000;

function row(over: Partial<ClientRow> & Pick<ClientRow, 'supermarketId' | 'ean'>): ClientRow {
  return {
    id: nextId++,
    day: DAY,
    canal: 'SPM NACIONAL',
    zone: 'CAPITAL Y GBA',
    fuente: 'Web',
    productId: `prod-${over.ean}`,
    brand: CATALOG.get(over.ean)?.brand ?? null,
    category: CATALOG.get(over.ean)?.category ?? null,
    format: CATALOG.get(over.ean)?.format ?? null,
    siteName: null,
    status: 'ok',
    regular: 1000,
    offer1: null,
    offer2: null,
    lowest: 1000,
    promo1: null,
    promo2: null,
    ...over,
  };
}

function raw(over: Partial<RawRow> & Pick<RawRow, 'supermarketId' | 'ean'>): RawRow {
  return {
    id: nextId++,
    supermarketProductId: `map-${over.supermarketId}-${over.ean}`,
    productId: `prod-${over.ean}`,
    productName: null,
    externalId: '123',
    mappingActive: true,
    runId: 'run-1',
    status: 'ok',
    price: 1000,
    source: null,
    suspect: null,
    unparsedOffer: null,
    ...over,
  };
}

function input(over: Partial<MonitorInput> = {}): MonitorInput {
  return {
    day: DAY,
    rows: [],
    history: [],
    raw: [],
    chains: [
      { id: 'carrefour', name: 'Carrefour Argentina', label: 'CARREFOUR', canal: 'SPM NACIONAL', isActive: true },
      { id: 'maxiconsumo', name: 'Maxiconsumo', label: 'MAXI CONSUMO', canal: 'MAY NACIONAL', isActive: true },
      { id: 'coto', name: 'Coto Digital', label: 'COTO', canal: 'SPM NACIONAL', isActive: true },
      { id: 'la-reina', name: 'La Reina Online', label: 'LA REINA', canal: 'SPM REGIONAL', isActive: true },
    ],
    catalog: CATALOG,
    mappings: [],
    jobOutcomes: new Map(),
    promoObservations: null,
    dailyRuns: null,
    promoProviders: null,
    ...over,
  };
}

function run(rule: string, data: MonitorInput, phase: MonitorPhase = 'run') {
  const result = evaluateRules(data, { phase, only: new Set([rule]) });
  expect(result.errors).toEqual([]);
  return result;
}

function daysBefore(n: number): string {
  const d = new Date(`${DAY}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

describe('match helpers', () => {
  it('reads listado formats and name sizes in the same units', () => {
    expect(parseFormatSize('1L')).toEqual({ value: 1000, unit: 'ml' });
    expect(parseFormatSize('DP450')).toEqual({ value: 450, unit: null });
    expect(parseFormatSize('27.5G')).toEqual({ value: 27.5, unit: 'g' });
    expect(parseFormatSize('X20')).toBeNull();
    expect(parseFormatSize('NARANJA')).toBeNull();
    expect(parseNameSizes('Lavandina 1,5 L x 2 un')).toEqual([{ value: 1500, unit: 'ml' }]);
    expect(parseNameSizes('Repuesto 220 cc.')).toEqual([{ value: 220, unit: 'ml' }]);
    expect(parseNameSizes('Limpiador 1.8 lts')).toEqual([{ value: 1800, unit: 'ml' }]);
    expect(parseNameSizes('3 lavandinas')).toEqual([]);
    // A dot before three digits in ml or g is a thousands separator.
    expect(parseNameSizes('LAVANDINA GEL 1.500ml.')).toEqual([{ value: 1500, unit: 'ml' }]);
    expect(parseNameSizes('Limpiador 1.800 cc')).toEqual([{ value: 1800, unit: 'ml' }]);
  });

  it('compares sizes with a tolerance and brands without accents or spaces', () => {
    expect(sizeMatches({ value: 1000, unit: 'ml' }, [{ value: 1000, unit: 'ml' }], 3)).toBe(true);
    expect(sizeMatches({ value: 1000, unit: 'ml' }, [{ value: 900, unit: 'ml' }], 3)).toBe(false);
    expect(sizeMatches({ value: 1000, unit: 'ml' }, [{ value: 500, unit: 'g' }], 3)).toBeNull();
    expect(nameHasBrand('LAVANDINA AYUDIN 1LT', 'AYUDÍN')).toBe(true);
    expect(nameHasBrand('Limpiador Mr. Músculo', 'MR MUSCULO')).toBe(true);
    expect(nameHasBrand('Esponja Aro', 'ARO - M&K')).toBe(true);
    expect(nameHasBrand('Aromatizador Harpers lavanda', 'ODEX')).toBe(false);
  });

  it('forgives one typo in a long brand, and reads a brand of several words by its first', () => {
    expect(nameHasBrand('Esponja Moritmer Cuidadosa', 'MORTIMER')).toBe(true);
    expect(nameHasBrand('LIMPIADOR AYUIN ANTIHONGOS', 'AYUDÍN')).toBe(true);
    expect(nameHasBrand('Destapacañerías Líquido 1 Lts Plomero', 'PLOMERO LIQUIDO')).toBe(true);
    expect(nameHasBrand('Lavandina Odin 1 L', 'ODEX')).toBe(false);
  });

  it('never fails a bare listado number: it can be cc, grams or units', () => {
    expect(sizeMatches({ value: 360, unit: null }, [{ value: 260, unit: 'g' }], 3)).toBeNull();
    expect(sizeMatches({ value: 450, unit: null }, [{ value: 450, unit: 'ml' }], 3)).toBe(true);
  });
});

describe('Tarjeta o fidelidad en Promoción_1', () => {
  it('marks Poett Brisa Polar in Carrefour with the card deal in Promoción_1', () => {
    const data = input({
      rows: [
        row({ supermarketId: 'carrefour', ean: EAN_POETT, promo1: 'Tarjeta Carrefour 15%', regular: 3239, lowest: 3239 }),
        row({
          supermarketId: 'coto',
          ean: EAN_POETT,
          promo1: 'PROMO-2do al 70% Max 8 unidades',
          promo2: 'Tarjeta Coto 10%',
          offer1: 2105.35,
        }),
      ],
    });
    const { findings } = run('card_in_promo1', data);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      ruleId: 'card_in_promo1',
      supermarketId: 'carrefour',
      productId: `prod-${EAN_POETT}`,
      ean: EAN_POETT,
      values: { promotion_1: 'Tarjeta Carrefour 15%', kind: 'tarjeta' },
    });
    expect(findings[0]!.reason).toContain('Tarjeta Carrefour 15%');
  });

  it('marks a loyalty deal in Promoción_1, and leaves a secondary in Promoción_2 alone', () => {
    const miCrf = 'PROMO-2do al 50% Mi Crf Max 8 unidades Combinable CIF-Reg-2-50-Gigante10 al 17.12';
    const data = input({
      rows: [
        row({ supermarketId: 'carrefour', ean: EAN_POETT, promo1: miCrf, offer1: 2429.25 }),
        // The new slots: no product deal, so Promoción_1 empty and the secondary in Promoción_2.
        row({ supermarketId: 'carrefour', ean: EAN_AYUDIN, promo1: null, promo2: miCrf }),
        row({ supermarketId: 'coto', ean: EAN_AYUDIN, promo1: null, promo2: 'Tarjeta Coto 10%' }),
        // "Exclusivo online" is a sales channel: a product deal.
        row({
          supermarketId: 'carrefour',
          ean: EAN_MORTIMER,
          promo1: 'PROMO-Exclusivo online 2do al 50% Iguales-Reg-2-50-J&J1/9 al 7/9',
        }),
      ],
    });
    const { findings } = run('card_in_promo1', data);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      supermarketId: 'carrefour',
      ean: EAN_POETT,
      values: { promotion_1: miCrf, kind: 'fidelidad' },
    });
    expect(findings[0]!.reason).toContain('promoción de fidelidad');
  });
});

describe('Promoción sin precio', () => {
  it('marks a promotion in either slot without its Precio_c/Oferta', () => {
    const data = input({
      rows: [
        row({ supermarketId: 'carrefour', ean: EAN_POETT, promo1: '2do al 70% Max 8 unidades' }),
        row({ supermarketId: 'coto', ean: EAN_POETT, promo1: '2do al 70%', offer1: 650 }),
        row({ supermarketId: 'coto', ean: EAN_AYUDIN, promo2: 'Tarjeta Coto 20%' }),
        row({ supermarketId: 'maxiconsumo', ean: EAN_AYUDIN, promo1: 'Precio mayorista desde 3 u.', offer1: 900 }),
        row({ supermarketId: 'carrefour', ean: EAN_AYUDIN, promo2: 'Tarjeta Carrefour 15%', offer2: 850 }),
        // Without stock there is no price to give.
        row({ supermarketId: 'carrefour', ean: EAN_MORTIMER, status: 'out_of_stock', promo1: 'Promoción' }),
      ],
    });
    const { findings } = run('promo_without_price', data);
    expect(findings.map((f) => `${f.supermarketId}|${f.ean}`).sort()).toEqual(
      [`carrefour|${EAN_POETT}`, `coto|${EAN_AYUDIN}`].sort(),
    );
    const coto = findings.find((f) => f.supermarketId === 'coto')!;
    expect(coto.values).toMatchObject({ slots: [2], promotion_2: 'Tarjeta Coto 20%' });
  });
});

describe('Dos filas', () => {
  it('marks Mortimer in Maxiconsumo with two rows on the same day and zone', () => {
    const data = input({
      rows: [
        row({ supermarketId: 'maxiconsumo', ean: EAN_MORTIMER, regular: 1399.9, siteName: 'ESPONJA MORTIMER CUADRICULADA' }),
        row({ supermarketId: 'maxiconsumo', ean: EAN_MORTIMER, regular: 1169.9, siteName: 'ESPONJA MORTIMER CUADRICULADA ANTIBACTERIAL' }),
        // The in-store row of the visit is another zone: not a repeat.
        row({ supermarketId: 'maxiconsumo', ean: EAN_MORTIMER, zone: 'MORENO', fuente: 'Local', regular: 1724.89 }),
        row({ supermarketId: 'coto', ean: EAN_MORTIMER }),
      ],
    });
    const { findings } = run('duplicate_rows', data);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ supermarketId: 'maxiconsumo', ean: EAN_MORTIMER });
    expect(findings[0]!.reason).toMatch(/^2 filas el mismo día en CAPITAL Y GBA \(Web\)/);
  });

  it('counts the repeats within each source: a web, a flyer and an in-store row of a day are one row each', () => {
    const data = input({
      rows: [
        row({ supermarketId: 'maxiconsumo', ean: EAN_MORTIMER, fuente: 'Web', regular: 1399.9 }),
        row({ supermarketId: 'maxiconsumo', ean: EAN_MORTIMER, fuente: 'Local', regular: 1724.89 }),
        row({ supermarketId: 'maxiconsumo', ean: EAN_MORTIMER, fuente: 'Folleto', regular: 1299.9 }),
      ],
    });
    expect(run('duplicate_rows', data).findings).toEqual([]);
  });

  it('marks two in-store rows of the same day and zone, next to the web one', () => {
    const data = input({
      rows: [
        row({ supermarketId: 'maxiconsumo', ean: EAN_MORTIMER, fuente: 'Web', regular: 1399.9 }),
        row({ supermarketId: 'maxiconsumo', ean: EAN_MORTIMER, fuente: 'Local', regular: 1724.89 }),
        row({ supermarketId: 'maxiconsumo', ean: EAN_MORTIMER, fuente: 'Local', regular: 1650 }),
      ],
    });
    const { findings } = run('duplicate_rows', data);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.reason).toMatch(/^2 filas el mismo día en CAPITAL Y GBA \(Local\)/);
    expect(findings[0]!.values.zones).toMatchObject([{ fuente: 'Local' }]);
  });
});

describe('Dos mapeos', () => {
  const mapping = (id: string, externalId: string, createdAt = '2026-08-01T00:00:00Z'): MappingInfo => ({
    id,
    supermarketId: 'maxiconsumo',
    productId: `prod-${EAN_MORTIMER}`,
    externalId,
    externalUrl: `https://example.test/${externalId}`,
    createdAt,
  });

  it('marks two active web mappings of Mortimer in Maxiconsumo, not the in-store one', () => {
    const data = input({
      rows: [row({ supermarketId: 'maxiconsumo', ean: EAN_MORTIMER })],
      mappings: [mapping('m1', '1032'), mapping('m2', '15875'), mapping('m3', 'instore-abc')],
    });
    const { findings } = run('duplicate_mappings', data);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ supermarketId: 'maxiconsumo', ean: EAN_MORTIMER });
    expect((findings[0]!.values.mappings as unknown[]).length).toBe(2);
  });

  it('ignores a mapping created after the evaluated day, and skips without mappings', () => {
    const later = input({ mappings: [mapping('m1', '1032'), mapping('m2', '15875', '2026-12-01T10:00:00Z')] });
    expect(run('duplicate_mappings', later).findings).toEqual([]);
    const result = run('duplicate_mappings', input({ mappings: null }));
    expect(result.skipped).toContain('duplicate_mappings');
  });
});

describe('Nombre que no coincide', () => {
  it('marks Odex in Maxiconsumo carrying the name of a Harpers refill', () => {
    const data = input({
      rows: [
        row({
          supermarketId: 'maxiconsumo',
          ean: EAN_ODEX,
          zone: 'POSADAS',
          siteName: 'Aromatizador Harpers lavanda repuesto 220 cc.',
        }),
      ],
    });
    const { findings } = run('name_mismatch', data);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.values).toMatchObject({ brand_missing: true, size_mismatch: true, name_sizes: ['220 ml'] });
    expect(findings[0]!.reason).toContain('no dice la marca ODEX');
    expect(findings[0]!.reason).toContain('el listado 1 L');
  });

  it('accepts the same product written in other ways, and flags a wrong size alone', () => {
    const data = input({
      rows: [
        row({ supermarketId: 'coto', ean: EAN_ODEX, siteName: 'Lavandina Odex 1 L' }),
        row({ supermarketId: 'maxiconsumo', ean: EAN_AYUDIN, siteName: 'LAVANDINA AYUDIN 1LT' }),
        row({ supermarketId: 'carrefour', ean: EAN_AYUDIN, siteName: 'Lavandina Ayudín Original 2 L' }),
        row({ supermarketId: 'carrefour', ean: EAN_AYUDIN_GEL, siteName: 'Lavandina en gel Ayudín 700 ml' }),
        row({ supermarketId: 'coto', ean: EAN_MORTIMER, siteName: 'Esponja Mortimer cuadriculada x 1 un' }),
      ],
    });
    const { findings } = run('name_mismatch', data);
    expect(findings.map((f) => `${f.supermarketId}|${f.ean}`)).toEqual([`carrefour|${EAN_AYUDIN}`]);
    expect(findings[0]!.values.brand_missing).toBeUndefined();
  });

  it('leaves alone what most chains write the same way: the listado is the odd one', () => {
    const data = input({
      rows: [
        // Every chain sells the basket as 35 g; the listado says 27.5 g.
        row({ supermarketId: 'coto', ean: EAN_POETT, siteName: 'Canasta inodoro Poett 35 g' }),
        row({ supermarketId: 'carrefour', ean: EAN_POETT, siteName: 'Canasta Poett x 35 grs' }),
        row({ supermarketId: 'maxiconsumo', ean: EAN_POETT, siteName: 'Canasta Poett 35g' }),
        // Odex is "Odex 1 L" in two chains: Maxiconsumo's refill is the odd one.
        row({ supermarketId: 'coto', ean: EAN_ODEX, siteName: 'Lavandina Odex 1 L' }),
        row({ supermarketId: 'carrefour', ean: EAN_ODEX, siteName: 'Lavandina ODEX x 1 lt' }),
        row({ supermarketId: 'maxiconsumo', ean: EAN_ODEX, siteName: 'Aromatizador Harpers repuesto 220 cc.' }),
      ],
    });
    const { findings } = run('name_mismatch', data);
    expect(findings.map((f) => `${f.supermarketId}|${f.ean}`)).toEqual([`maxiconsumo|${EAN_ODEX}`]);
  });

  it('does not judge the brand of a flyer name, which often lacks it', () => {
    const data = input({
      rows: [
        row({ supermarketId: 'coto', ean: EAN_ODEX, siteName: 'Lavandina Odex 1 L' }),
        row({
          supermarketId: 'maxiconsumo',
          ean: EAN_ODEX,
          siteName: 'Común, caja 15 bot. 1 lt.',
          raw: { supermarketProductId: 'm', runId: null, source: 'revista', regularFromHistory: null, regularMissing: false },
        }),
      ],
    });
    expect(run('name_mismatch', data).findings).toEqual([]);
  });
});

describe('Etiquetas', () => {
  it('marks a brand written as "Ayudin" while the listado writes "AYUDÍN"', () => {
    const data = input({
      rows: [
        row({ supermarketId: 'coto', ean: EAN_AYUDIN, brand: 'AYUDÍN' }),
        row({ supermarketId: 'coto', ean: EAN_AYUDIN_GEL, brand: 'Ayudin' }),
        row({ supermarketId: 'carrefour', ean: EAN_AYUDIN_GEL, brand: 'Ayudin' }),
      ],
    });
    const { findings } = run('labels', data);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ supermarketId: null, ean: EAN_AYUDIN_GEL });
    expect(findings[0]!.values.brand_variant).toMatchObject({ value: 'Ayudin', canonical: 'AYUDÍN', variants: { 'AYUDÍN': 1, Ayudin: 1 } });
  });

  it('marks empty labels, and a variant both spellings share when the listado has none', () => {
    const data = input({
      rows: [
        row({ supermarketId: 'coto', ean: EAN_OUTSIDE, brand: null, category: null }),
        row({ supermarketId: 'coto', ean: '7700000000073', brand: 'DIA', category: 'LAVANDINAS' }),
        row({ supermarketId: 'coto', ean: '7700000000080', brand: 'DIA', category: 'LAVANDINAS' }),
        row({ supermarketId: 'coto', ean: '7700000000097', brand: 'DÍA', category: 'LAVANDINAS' }),
      ],
    });
    const { findings } = run('labels', data);
    const byEan = new Map(findings.map((f) => [f.ean, f]));
    expect(byEan.get(EAN_OUTSIDE)!.reason).toBe('Marca vacía; Categoría vacía.');
    expect(byEan.get('7700000000097')!.values.brand_variant).toMatchObject({ value: 'DÍA', canonical: 'DIA' });
    expect(findings).toHaveLength(2);
  });
});

describe('Fuera del listado', () => {
  it('marks a priced product whose EAN is not in the listado', () => {
    const data = input({
      raw: [
        raw({ supermarketId: 'coto', ean: EAN_OUTSIDE, productName: 'Quitamanchas 650 ml' }),
        raw({ supermarketId: 'coto', ean: EAN_AYUDIN }),
        raw({ supermarketId: 'carrefour', ean: EAN_OUTSIDE, mappingActive: false }),
        raw({ supermarketId: 'maxiconsumo', ean: EAN_OUTSIDE, status: 'out_of_stock', price: null }),
      ],
    });
    const { findings } = run('off_catalog', data);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ supermarketId: 'coto', ean: EAN_OUTSIDE, subjectLabel: 'Quitamanchas 650 ml' });
  });
});

describe('Faltante', () => {
  const history = (chain: string, eans: string[], days = 7): ClientRow[] =>
    Array.from({ length: days }, (_, i) => daysBefore(i + 1)).flatMap((day) =>
      eans.map((ean) => row({ supermarketId: chain, ean, day })),
    );

  it('marks a listado EAN that came every day and today has no price, with the reason', () => {
    const data = input({
      history: history('coto', [EAN_AYUDIN, EAN_AYUDIN_GEL, EAN_POETT, EAN_ODEX]),
      rows: [
        row({ supermarketId: 'coto', ean: EAN_AYUDIN }),
        row({ supermarketId: 'coto', ean: EAN_POETT, status: 'out_of_stock', regular: null, lowest: null }),
      ],
      mappings: [
        { id: 'map-gel', supermarketId: 'coto', productId: `prod-${EAN_AYUDIN_GEL}`, externalId: '1', externalUrl: null, createdAt: '2026-08-01' },
      ],
      jobOutcomes: new Map([['map-gel', { status: 'failed', errorType: 'selector_failed' }]]),
    });
    const { findings } = run('missing', data);
    const byEan = new Map(findings.map((f) => [f.ean, f]));
    expect(findings).toHaveLength(3);
    expect(byEan.get(EAN_AYUDIN_GEL)!.values).toMatchObject({ cause: 'falla', error_types: ['selector_failed'] });
    expect(byEan.get(EAN_AYUDIN_GEL)!.reason).toBe(
      'Venía con precio los últimos 7 días y hoy no: falló la captura (selector_failed).',
    );
    expect(byEan.get(EAN_POETT)!.values.cause).toBe('sin_stock');
    expect(byEan.get(EAN_ODEX)!.values.cause).toBe('sin_mapeo');
  });

  it('ignores products that did not come every day, and chains with few days', () => {
    const gappy = history('coto', [EAN_AYUDIN, EAN_ODEX]).filter(
      (r) => !(r.ean === EAN_ODEX && r.day === daysBefore(3)),
    );
    const data = input({
      history: [...gappy, ...history('carrefour', [EAN_AYUDIN], 3)],
      rows: [row({ supermarketId: 'coto', ean: EAN_AYUDIN })],
    });
    expect(run('missing', data).findings).toEqual([]);
  });

  it('folds a chain that lost most of its products into one finding', () => {
    const eans = Array.from({ length: 12 }, (_, i) => `77000001${String(i).padStart(5, '0')}`);
    const catalog = new Map(CATALOG);
    for (const ean of eans) catalog.set(ean, entry(ean, 'AYUDÍN', '1L'));
    const data = input({ catalog, history: history('coto', eans), rows: [], mappings: null });
    const { findings } = run('missing', data);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ supermarketId: 'coto', subjectKey: 'chain', values: { missing: 12, expected: 12 } });
  });
});

describe('Regular de días atrás o vacío', () => {
  it('marks rows whose regular came from history or is missing', () => {
    const facts = (over: Partial<NonNullable<ClientRow['raw']>>) => ({
      supermarketProductId: 'map',
      runId: null,
      source: 'revista',
      regularFromHistory: null,
      regularMissing: false,
      ...over,
    });
    const data = input({
      rows: [
        row({
          supermarketId: 'carrefour',
          ean: EAN_AYUDIN,
          regular: 3229,
          offer1: 2199,
          raw: facts({
            source: null,
            regularFromHistory: { regular: 3229, scraped_at: '2026-10-29T09:10:00Z', reason: 'offer_badge' },
          }),
        }),
        row({ supermarketId: 'coto', ean: EAN_AYUDIN, regular: null, offer1: 1389, raw: facts({ regularMissing: true }) }),
        row({ supermarketId: 'coto', ean: EAN_POETT, raw: facts({}) }),
      ],
    });
    const { findings } = run('regular_from_history', data);
    expect(findings).toHaveLength(2);
    expect(findings[0]!.reason).toContain('el regular del 29/10');
    expect(findings[1]!.values.kind).toBe('missing');
  });
});

describe('Ofertas en La Reina o La Genovesa', () => {
  it('marks a La Reina price whose page shows an offer the adapter does not read', () => {
    const data = input({
      raw: [
        raw({
          supermarketId: 'la-reina',
          ean: EAN_AYUDIN,
          unparsedOffer: { kind: 'la-reina-oferta-det', detail: 'Oferta 2x1' },
        }),
        raw({ supermarketId: 'la-reina', ean: EAN_POETT }),
      ],
    });
    const { findings } = run('unparsed_offer', data);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ supermarketId: 'la-reina', ean: EAN_AYUDIN, values: { kind: 'la-reina-oferta-det' } });
  });
});

describe('Precios basura', () => {
  const suspect = { original: 158, baseline: 2400, ratio: 0.066, source: 'cross-store' };
  const rows = (chain: string, total: number, suspects: number): RawRow[] =>
    Array.from({ length: total }, (_, i) =>
      raw({
        supermarketId: chain,
        ean: `7700000${String(i).padStart(6, '0')}`,
        status: i < suspects ? 'out_of_stock' : 'ok',
        suspect: i < suspects ? suspect : null,
      }),
    );

  it('marks a chain with many prices rewritten by the anomaly cleanup', () => {
    const data = input({ raw: [...rows('coto', 40, 6), ...rows('carrefour', 40, 2)] });
    const { findings } = run('price_garbage', data);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ supermarketId: 'coto', subjectKey: 'chain', values: { suppressed: 6, scraped: 40 } });
  });
});

describe('Promociones que desaparecen', () => {
  it('uses the promo-health calculation of Publicación', () => {
    const obs = (day: string, i: number, promoted: boolean): PromoObservation => ({
      supermarketProductId: `map-${i}`,
      supermarketId: 'carrefour',
      supermarketName: 'Carrefour Argentina',
      scrapedAt: `${day}T09:30:00.000Z`,
      price: 1000,
      listPrice: promoted ? 1200 : null,
      promotions: [],
    });
    const history: PromoObservation[] = [];
    for (let d = 1; d <= 5; d++) for (let i = 0; i < 20; i++) history.push(obs(daysBefore(d), i, i < 8));
    const today = Array.from({ length: 20 }, (_, i) => obs(DAY, i, false));
    const { findings } = run('promos_disappeared', input({ promoObservations: { today, history } }));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ supermarketId: 'carrefour', values: { reason: 'none_today', share_baseline_pct: 40 } });
  });
});

describe('Promociones bancarias en cero', () => {
  it('marks a provider left without active promotions', () => {
    const data = input({
      promoProviders: [
        { id: 'banco-a', name: 'Banco A', lastRunAt: '2026-11-16T08:00:00Z', totalPromotions: 3000, activePromotions: 0 },
        { id: 'banco-b', name: 'Banco B', lastRunAt: '2026-11-16T08:00:00Z', totalPromotions: 400, activePromotions: 170 },
        { id: 'banco-c', name: 'Banco C', lastRunAt: null, totalPromotions: 0, activePromotions: 0 },
      ],
    });
    const { findings } = run('bank_promos_zero', data);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ supermarketId: null, subjectKey: 'provider:banco-a' });
  });
});

describe('Día sin cerrar o sin publicar', () => {
  const runInfo = (status: string, reviewStatus: string, isRecovery = false) => ({
    id: `run-${status}-${reviewStatus}`,
    startedAt: `${DAY}T09:00:00Z`,
    status,
    reviewStatus,
    isRecovery,
  });

  it('runs only in the summary pass', () => {
    const data = input({ dailyRuns: [runInfo('running', 'pending_review')] });
    expect(run('day_not_closed', data, 'run').skipped).toContain('day_not_closed');
    expect(run('day_not_closed', data, 'summary').findings[0]!.values.state).toBe('running');
  });

  it('tells an unpublished run from a missing one, and stays quiet once published', () => {
    const unpublished = run('day_not_closed', input({ dailyRuns: [runInfo('completed', 'pending_review')] }), 'summary');
    expect(unpublished.findings[0]!.values.state).toBe('unpublished');
    expect(run('day_not_closed', input({ dailyRuns: [] }), 'summary').findings[0]!.values.state).toBe('missing');
    const published = input({ dailyRuns: [runInfo('completed', 'published'), runInfo('completed', 'pending_review', true)] });
    expect(run('day_not_closed', published, 'summary').findings).toEqual([]);
  });
});

describe('Reglas de precios (las de la historia de precios)', () => {
  const facts = (over: Partial<NonNullable<ClientRow['raw']>> = {}) => ({
    supermarketProductId: 'map',
    runId: null,
    source: null,
    regularFromHistory: null,
    regularMissing: false,
    ...over,
  });

  it('Regular que baja sin oferta: the aerosol shown only at the offer price, as it was published', () => {
    const data = input({
      history: [row({ supermarketId: 'carrefour', ean: EAN_POETT, day: daysBefore(1), regular: 3229, lowest: 3229 })],
      rows: [
        row({ supermarketId: 'carrefour', ean: EAN_POETT, regular: 2199, lowest: 2199, promo1: 'Folleto Maxi', raw: facts() }),
      ],
    });
    const { findings } = run('regular_drop_without_offer', data);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.reason).toContain('sin precio tachado, oferta ni promoción');
    expect(findings[0]!.values).toMatchObject({ value: 2199, reference: 3229, reference_date: daysBefore(1) });
  });

  it('Regular que baja sin oferta: not once the regular is carried from history, nor with a struck price', () => {
    const corrected = input({
      history: [row({ supermarketId: 'carrefour', ean: EAN_POETT, day: daysBefore(1), regular: 3229, lowest: 3229 })],
      rows: [
        row({
          supermarketId: 'carrefour',
          ean: EAN_POETT,
          regular: 3229,
          offer1: 2199,
          lowest: 2199,
          raw: facts({ regularFromHistory: { regular: 3229, scraped_at: `${daysBefore(1)}T09:00:00Z`, reason: 'offer_badge' } }),
        }),
        row({ supermarketId: 'coto', ean: EAN_POETT, regular: 700, offer1: 600, lowest: 600, raw: facts() }),
      ],
    });
    corrected.history.push(row({ supermarketId: 'coto', ean: EAN_POETT, day: daysBefore(1), regular: 1000 }));
    expect(run('regular_drop_without_offer', corrected).findings).toEqual([]);
    expect(run('regular_jump', corrected).findings.map((f) => f.supermarketId)).toEqual(['coto']);
  });

  it('Salto del regular: more than 20 % against the last day with a regular, in the same zone', () => {
    const data = input({
      history: [
        row({ supermarketId: 'carrefour', ean: EAN_AYUDIN, day: daysBefore(3), regular: 1000 }),
        row({ supermarketId: 'carrefour', ean: EAN_AYUDIN, day: daysBefore(2), regular: null, status: 'out_of_stock' }),
        // An in-store visit in another zone is another price, not a jump.
        row({ supermarketId: 'carrefour', ean: EAN_AYUDIN, day: daysBefore(1), regular: 2000, zone: 'CORDOBA' }),
        row({ supermarketId: 'coto', ean: EAN_AYUDIN, day: daysBefore(1), regular: 1000 }),
      ],
      rows: [
        row({ supermarketId: 'carrefour', ean: EAN_AYUDIN, regular: 1300, raw: facts() }),
        row({ supermarketId: 'coto', ean: EAN_AYUDIN, regular: 1150, raw: facts() }),
      ],
    });
    const { findings } = run('regular_jump', data);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ supermarketId: 'carrefour', ean: EAN_AYUDIN });
    expect(findings[0]!.values).toMatchObject({ value: 1300, reference: 1000, reference_date: daysBefore(3), direction: 'up' });
  });

  it('Oferta y regular invertidos: an offer equal to the regular or above it', () => {
    const data = input({
      rows: [
        row({ supermarketId: 'carrefour', ean: EAN_AYUDIN, regular: 1000, offer1: 1000, raw: facts() }),
        row({ supermarketId: 'coto', ean: EAN_AYUDIN, regular: 1000, offer1: 900, raw: facts() }),
      ],
    });
    const { findings } = run('offer_not_below_regular', data);
    expect(findings.map((f) => f.supermarketId)).toEqual(['carrefour']);
    expect(findings[0]!.values).toMatchObject({ column: 'Precio_c_Oferta_1' });
  });

  it('Lejos de las otras cadenas: against the median of the same channel, with at least two chains', () => {
    const data = input({
      rows: [
        row({ supermarketId: 'carrefour', ean: EAN_AYUDIN, regular: 3000, raw: facts() }),
        row({ supermarketId: 'coto', ean: EAN_AYUDIN, regular: 1000, raw: facts() }),
        row({ supermarketId: 'la-reina', ean: EAN_AYUDIN, regular: 1100, raw: facts() }),
        row({ supermarketId: 'jumbo', ean: EAN_AYUDIN, regular: 1050, raw: facts() }),
        // A wholesaler is another channel: it does not vote.
        row({ supermarketId: 'maxiconsumo', ean: EAN_AYUDIN, canal: 'MAY NACIONAL', regular: 3000, raw: facts() }),
        // Only one other supermarket sells this one: nothing to compare.
        row({ supermarketId: 'carrefour', ean: EAN_POETT, regular: 3000, raw: facts() }),
        row({ supermarketId: 'coto', ean: EAN_POETT, regular: 1000, raw: facts() }),
      ],
    });
    const { findings } = run('far_from_peers', data);
    expect(findings.map((f) => `${f.supermarketId}|${f.ean}`)).toEqual([`carrefour|${EAN_AYUDIN}`]);
    expect(findings[0]!.values).toMatchObject({ value: 3000, reference: 1050, peers: 3 });
  });
});

describe('seriesRule (how the price rules plug in)', () => {
  it('hands each product its previous days in the chain, and the other chains of the day', () => {
    const seen: Array<{ days: string[]; peers: string[] }> = [];
    const jump: MonitorRule = seriesRule(
      {
        id: 'test_jump',
        title: 'Salto de prueba',
        group: 'precios',
        description: 'Prueba',
        request: null,
        notify: 'summary',
        severity: 'info',
        alertType: 'data_quality',
        phases: ['run'],
      },
      (series, ctx) => {
        seen.push({ days: series.map((p) => p.day), peers: ctx.peers.map((r) => r.supermarketId) });
        const [prev, today] = series.slice(-2);
        if (!prev || !today || prev.row.regular == null || today.row.regular == null) return null;
        const change = today.row.regular / prev.row.regular - 1;
        return Math.abs(change) > 0.2 ? { reason: 'salto', values: { change } } : null;
      },
    );
    const data = input({
      history: [
        row({ supermarketId: 'carrefour', ean: EAN_AYUDIN, day: daysBefore(2), regular: 1000 }),
        row({ supermarketId: 'carrefour', ean: EAN_AYUDIN, day: daysBefore(1), regular: 1000 }),
      ],
      rows: [
        row({ supermarketId: 'carrefour', ean: EAN_AYUDIN, regular: 1500 }),
        row({ supermarketId: 'coto', ean: EAN_AYUDIN, regular: 1100 }),
      ],
    });
    const result = evaluateRules(data, { phase: 'run', rules: [jump] });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ ruleId: 'test_jump', supermarketId: 'carrefour', ean: EAN_AYUDIN });
    expect(seen[0]).toEqual({ days: [daysBefore(2), daysBefore(1), DAY], peers: ['coto'] });
  });
});

describe('evaluateRules', () => {
  it('keeps going when a rule throws, and reports it as skipped', () => {
    const broken: MonitorRule = {
      meta: { ...MONITOR_RULES[0]!.meta, id: 'broken', phases: ['run'] },
      evaluate: () => {
        throw new Error('boom');
      },
    };
    const result = evaluateRules(input({ rows: [row({ supermarketId: 'carrefour', ean: EAN_POETT, promo1: 'Tarjeta Carrefour 15%' })] }), {
      phase: 'run',
      rules: [broken, ...MONITOR_RULES],
    });
    expect(result.errors).toEqual([{ ruleId: 'broken', message: 'boom' }]);
    expect(result.skipped).toContain('broken');
    expect(result.evaluated).toContain('card_in_promo1');
    expect(result.findings.some((f) => f.ruleId === 'card_in_promo1')).toBe(true);
  });

  it('versions the rules with their thresholds', () => {
    expect(evaluateRules(input(), { phase: 'run' }).version).toBe(MONITOR_RULES_VERSION);
    const tuned = { ...MONITOR_THRESHOLDS, priceGarbage: { minRows: 50, minShare: 0.5 } };
    expect(evaluateRules(input(), { phase: 'run', thresholds: tuned }).version).not.toBe(MONITOR_RULES_VERSION);
    expect(MONITOR_RULES_VERSION).toMatch(/^4\.[0-9a-f]{8}$/);
  });

  it('keys a finding by rule, chain and subject', () => {
    expect(findingKey({ ruleId: 'labels', supermarketId: null, subjectKey: 'p1' })).toBe('labels||p1');
    const ids = MONITOR_RULES.map((r) => r.meta.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
