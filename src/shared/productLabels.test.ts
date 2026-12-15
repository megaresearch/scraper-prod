import { describe, expect, it } from 'vitest';
import { normalizeProductLabels } from './productLabels.js';
import { TAXONOMY_BY_EAN } from './taxonomy.js';

const brand = (value: string | null): string | null | undefined =>
  normalizeProductLabels({ brand: value }).brand;
const category = (value: string | null): string | null | undefined =>
  normalizeProductLabels({ category: value }).category;

describe('normalizeProductLabels: brand', () => {
  it('spells a listing brand as the listing does, whatever the case and accents', () => {
    for (const v of ['Ayudin', 'ayudín', 'AYUDIN', 'AYUDÍN', '  Ayudín ', 'Ayudín']) {
      expect(brand(v)).toBe('AYUDÍN');
    }
    expect(brand('la anonima')).toBe('LA ANÓNIMA');
    expect(brand('Chango Mas')).toBe('CHANGO MÁS');
    expect(brand('mr  musculo')).toBe('MR MUSCULO');
  });

  it('takes the most frequent spelling when the listing has two (DIA x2, DÍA x1)', () => {
    for (const v of ['DIA', 'DÍA', 'Día', 'dia']) expect(brand(v)).toBe('DIA');
  });

  it('upper-cases a brand outside the listing, keeping its accents', () => {
    expect(brand('Limpialín')).toBe('LIMPIALÍN');
    expect(brand(' Vanish   Oxi Action ')).toBe('VANISH OXI ACTION');
  });

  it('turns a blank brand into null and leaves null alone', () => {
    expect(brand('   ')).toBeNull();
    expect(brand(null)).toBeNull();
  });
});

describe('normalizeProductLabels: category', () => {
  it('spells a listing category as the listing does', () => {
    expect(category('Lavandinas')).toBe('LAVANDINAS');
    expect(category('destapacañerías')).toBe('DESTAPACAÑERIAS');
    expect(category('Destapacanerias')).toBe('DESTAPACAÑERIAS');
    expect(category('Específicos')).toBe('ESPECIFICOS');
    expect(category('perf p/ tela')).toBe('PERF P/ TELA');
  });

  it('upper-cases a category outside the listing', () => {
    expect(category('Limpieza > Lavandinas')).toBe('LIMPIEZA > LAVANDINAS');
  });

  it('matches categories against categories only', () => {
    expect(category('Ayudin')).toBe('AYUDIN');
  });
});

describe('normalizeProductLabels: the row', () => {
  it('touches only brand and category, and does not mutate its input', () => {
    const row = { name: 'Lavandina Ayudín 1 L', brand: 'ayudin', category: 'lavandinas', subcategory: 'Reg' };
    expect(normalizeProductLabels(row)).toEqual({
      name: 'Lavandina Ayudín 1 L',
      brand: 'AYUDÍN',
      category: 'LAVANDINAS',
      subcategory: 'Reg',
    });
    expect(row.brand).toBe('ayudin');
  });

  it('leaves absent keys absent', () => {
    expect(normalizeProductLabels({ name: 'x' })).toEqual({ name: 'x' });
  });

  it('keeps every listing value as it is, except the less frequent DÍA', () => {
    const changed = new Set<string>();
    for (const e of TAXONOMY_BY_EAN.values()) {
      const out = normalizeProductLabels({ brand: e.brand, category: e.category });
      if (out.brand !== e.brand) changed.add(`brand ${e.brand} -> ${out.brand}`);
      if (out.category !== e.category) changed.add(`category ${e.category} -> ${out.category}`);
    }
    expect([...changed]).toEqual(['brand DÍA -> DIA']);
  });
});
