/**
 * Price history assembly (no DB). Invented products, plus the Poett aerosol
 * case of the December 2026 report.
 */

import { describe, expect, it } from 'vitest';
import { PriceHistoryAccumulator, queryPriceHistory, type PriceHistoryFilters } from './priceHistoryCompute.js';

const supermarkets = [
  { id: 'maxi-carrefour', name: 'Carrefour Maxi Pedido', cadena_display_name: 'MAXI CARREFOUR', canal: 'MAY NACIONAL' },
  { id: 'maxiconsumo', name: 'Maxiconsumo', cadena_display_name: 'MAXI CONSUMO', canal: 'MAY NACIONAL' },
  { id: 'coto', name: 'Coto Digital', cadena_display_name: 'COTO', canal: 'SPM NACIONAL' },
];
const products = [
  { id: 'p-poett', ean: '7790000000017', name: 'Desodorante de ambiente en aerosol 360 ml', brand: 'POETT', category: 'AERO' },
  { id: 'p-lav', ean: '7790000000024', name: 'Lavandina 1 L', brand: 'AYUDÍN', category: 'LAVANDINAS' },
];

let nextId = 1000;
function row(over: Record<string, unknown>): Record<string, unknown> {
  nextId += 1;
  return {
    ID: nextId,
    Fecha_Relevamiento: '2026-10-29',
    Zona: 'CAPITAL Y GBA',
    Canal: 'MAY NACIONAL',
    Cadena: 'MAXI CARREFOUR',
    Categoria: 'AERO',
    Marca: 'POETT',
    EAN: '7790000000017',
    Estado: 'Disponible',
    Precio_Regular: 3229,
    Precio_c_Oferta_1: null,
    Precio_c_Oferta_2: null,
    Promocion_1: null,
    Promocion_2: null,
    Precio_MasBajo: 3229,
    URL: 'https://example.com/poett',
    ...over,
  };
}

const page: PriceHistoryFilters = { page: 1, limit: 50 };

function poettIndex(corrected: boolean) {
  const acc = new PriceHistoryAccumulator({ supermarkets, products });
  for (const d of ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29']) {
    acc.add(row({ Fecha_Relevamiento: d }), undefined);
  }
  for (const d of ['2026-10-30', '2026-10-31']) {
    if (corrected) {
      const r = row({
        Fecha_Relevamiento: d,
        Precio_c_Oferta_1: 2199,
        Precio_MasBajo: 2199,
        Promocion_1: 'Folleto Maxi',
      });
      acc.add(r, {
        source: null,
        regular_from_history: { regular: 3229, scraped_at: '2026-10-29T09:03:20.376+00:00', reason: 'offer_badge' },
        regular_missing: null,
      });
    } else {
      acc.add(row({ Fecha_Relevamiento: d, Precio_Regular: 2199, Precio_MasBajo: 2199, Promocion_1: 'Folleto Maxi' }), undefined);
    }
  }
  return acc.build({ from: '2026-10-28', to: '2026-10-31' });
}

describe('PriceHistoryAccumulator', () => {
  it('builds one series per chain and EAN, keeping only the window', () => {
    const index = poettIndex(false);
    expect(index.series).toHaveLength(1);
    const s = index.series[0]!;
    expect(s).toMatchObject({
      key: 'maxi-carrefour|7790000000017|CAPITAL Y GBA',
      zone: 'CAPITAL Y GBA',
      supermarket_id: 'maxi-carrefour',
      cadena: 'MAXI CARREFOUR',
      canal: 'MAY NACIONAL',
      product_id: 'p-poett',
      product_name: 'Desodorante de ambiente en aerosol 360 ml',
      category: 'AERO',
      sources: ['web'],
    });
    expect(s.points.map((p) => p.date)).toEqual(['2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31']);
  });

  it('Poett as published: 30/10 is marked as a jump and a drop without offer', () => {
    const s = poettIndex(false).series[0]!;
    expect(s.flags.map((f) => `${f.date} ${f.rule}`)).toEqual([
      '2026-10-30 regular_jump',
      '2026-10-30 regular_drop_without_offer',
    ]);
    expect(s.flags[0]).toMatchObject({ value: 2199, reference: 3229, change_pct: -31.9, reference_date: '2026-10-29' });
    expect(s.flags[0]!.message).toContain('$3.229');
    expect(s.last_flag_date).toBe('2026-10-30');
  });

  it('Poett corrected: 30/10 is marked as a regular of days back', () => {
    const s = poettIndex(true).series[0]!;
    expect(s.flags.map((f) => `${f.date} ${f.rule}`)).toEqual([
      '2026-10-30 regular_inferred',
      '2026-10-31 regular_inferred',
    ]);
    const p30 = s.points.find((p) => p.date === '2026-10-30')!;
    expect(p30).toMatchObject({ regular: 3229, offer: 2199, regular_from_history: true, source: 'web', rows: 1 });
  });

  it('a jump on the first day shown uses the context days before the window', () => {
    const acc = new PriceHistoryAccumulator({ supermarkets, products });
    acc.add(row({ Fecha_Relevamiento: '2026-10-27', Precio_Regular: 1000, Precio_MasBajo: 1000 }), undefined);
    acc.add(row({ Fecha_Relevamiento: '2026-10-28', Precio_Regular: 1500, Precio_MasBajo: 1500 }), undefined);
    const s = acc.build({ from: '2026-10-28', to: '2026-10-28' }).series[0]!;
    expect(s.points).toHaveLength(1);
    expect(s.flags.map((f) => f.rule)).toEqual(['regular_jump']);
  });

  it('with several rows on a day, the in-store one wins (decision 4), else the latest', () => {
    const acc = new PriceHistoryAccumulator({ supermarkets, products });
    const base = { Cadena: 'MAXI CONSUMO', EAN: '7790000000024', Categoria: 'LAVANDINAS', Marca: 'AYUDÍN' };
    acc.add(row({ ...base, ID: 10, Precio_Regular: 1700, Precio_MasBajo: 1700 }), undefined);
    acc.add(row({ ...base, ID: 5, Precio_Regular: 1610, Precio_MasBajo: 1610, URL: null }), { source: 'instore' });
    acc.add(row({ ...base, ID: 11, Fecha_Relevamiento: '2026-10-30', Precio_Regular: 1700 }), undefined);
    acc.add(row({ ...base, ID: 9, Fecha_Relevamiento: '2026-10-30', Precio_Regular: 1690 }), undefined);
    const s = acc.build({ from: '2026-10-29', to: '2026-10-30' }).series[0]!;
    expect(s.points).toMatchObject([
      { date: '2026-10-29', regular: 1610, source: 'instore', rows: 2 },
      { date: '2026-10-30', regular: 1700, source: 'web', rows: 2 },
    ]);
    expect(s.sources).toEqual(['instore', 'web']);
  });

  it('a visit in another zone is its own series, so the visit day is not a jump', () => {
    const acc = new PriceHistoryAccumulator({ supermarkets, products });
    const base = { Cadena: 'MAXI CONSUMO', EAN: '7790000000024', Categoria: 'LAVANDINAS', Marca: 'AYUDÍN' };
    acc.add(row({ ...base, Fecha_Relevamiento: '2026-11-15', Precio_Regular: 4100 }), undefined);
    acc.add(row({ ...base, Fecha_Relevamiento: '2026-11-16', Zona: 'MORENO', Precio_Regular: 5980 }), { source: 'instore' });
    acc.add(row({ ...base, Fecha_Relevamiento: '2026-11-17', Precio_Regular: 4100 }), undefined);
    const series = acc.build({ from: '2026-11-15', to: '2026-11-17' }).series;
    expect(series.map((s) => [s.key, s.zone, s.points.length, s.flags.length])).toEqual([
      ['maxiconsumo|7790000000024|CAPITAL Y GBA', 'CAPITAL Y GBA', 2, 0],
      ['maxiconsumo|7790000000024|MORENO', 'MORENO', 1, 0],
    ]);
  });
});

describe('queryPriceHistory', () => {
  function mixedIndex() {
    const acc = new PriceHistoryAccumulator({ supermarkets, products });
    for (const d of ['2026-10-29', '2026-10-30']) {
      // Poett in Maxi Carrefour jumps on 30/10.
      acc.add(row({ Fecha_Relevamiento: d, Precio_Regular: d === '2026-10-30' ? 2199 : 3229 }), undefined);
      // Lavandina in Coto, flat, from the web.
      acc.add(
        row({
          Fecha_Relevamiento: d,
          Cadena: 'COTO',
          Canal: 'SPM NACIONAL',
          EAN: '7790000000024',
          Categoria: 'LAVANDINAS',
          Marca: 'AYUDÍN',
          Precio_Regular: 1000,
          Precio_MasBajo: 1000,
        }),
        undefined,
      );
      // Lavandina in Maxiconsumo, flat, read in the store.
      acc.add(
        row({
          Fecha_Relevamiento: d,
          Cadena: 'MAXI CONSUMO',
          EAN: '7790000000024',
          Categoria: 'LAVANDINAS',
          Marca: 'AYUDÍN',
          Precio_Regular: 900,
          Precio_MasBajo: 900,
        }),
        { source: 'instore' },
      );
    }
    return acc.build({ from: '2026-10-29', to: '2026-10-30' });
  }

  it('puts flagged series first and summarizes the rules', () => {
    const res = queryPriceHistory(mixedIndex(), page);
    expect(res.data.map((s) => s.key)).toEqual([
      'maxi-carrefour|7790000000017|CAPITAL Y GBA',
      'coto|7790000000024|CAPITAL Y GBA',
      'maxiconsumo|7790000000024|CAPITAL Y GBA',
    ]);
    expect(res.summary).toMatchObject({ series: 3, flagged_series: 1 });
    expect(res.summary.by_rule.regular_jump).toBe(1);
    expect(res.summary.by_rule.far_from_peers).toBe(0);
    expect(res.window).toEqual({ from: '2026-10-29', to: '2026-10-30', days: 2 });
    expect(res.rules.options.jumpPct).toBe(20);
    expect(res.rules.labels.regular_jump).toBe('Salto del regular');
    expect(res.facets.supermarkets.map((s) => s.id)).toEqual(['coto', 'maxi-carrefour', 'maxiconsumo']);
    expect(res.facets.categories).toEqual([
      { name: 'AERO', series: 1 },
      { name: 'LAVANDINAS', series: 2 },
    ]);
  });

  it('filters by chain, category, source, product and flags', () => {
    const index = mixedIndex();
    const keys = (f: Partial<PriceHistoryFilters>) =>
      queryPriceHistory(index, { ...page, ...f }).data.map((s) => s.key.split('|').slice(0, 2).join('|'));
    expect(keys({ supermarkets: ['COTO'] })).toEqual(['coto|7790000000024']);
    expect(keys({ category: 'lavandinas' })).toEqual(['coto|7790000000024', 'maxiconsumo|7790000000024']);
    expect(keys({ source: 'instore' })).toEqual(['maxiconsumo|7790000000024']);
    expect(keys({ search: 'ayudin' })).toHaveLength(2);
    expect(keys({ search: 'poett 360' })).toEqual(['maxi-carrefour|7790000000017']);
    expect(keys({ search: 'poett lavandina' })).toEqual([]);
    expect(keys({ ean: '7790000000017' })).toEqual(['maxi-carrefour|7790000000017']);
    expect(keys({ productId: 'p-lav', supermarkets: ['coto'] })).toEqual(['coto|7790000000024']);
    expect(keys({ flagged: true })).toEqual(['maxi-carrefour|7790000000017']);
    expect(keys({ rule: 'regular_drop_without_offer' })).toEqual(['maxi-carrefour|7790000000017']);
    expect(keys({ rule: 'far_from_peers' })).toEqual([]);
  });

  it('pages', () => {
    const res = queryPriceHistory(mixedIndex(), { page: 2, limit: 2 });
    expect(res.data).toHaveLength(1);
    expect(res.pagination).toEqual({ page: 2, limit: 2, total: 3, totalPages: 2 });
  });
});
