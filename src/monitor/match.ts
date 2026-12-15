/**
 * Text helpers for the monitoring rules: spelling variants of a label, and a
 * chain's product name checked against the listado's brand and format.
 *
 * PURE module.
 */

/** Lowercase, without accents, single spaces. "AYUDÍN  Gel" → "ayudin gel". */
export function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Letters and digits only: "Mr. Músculo" → "mrmusculo". */
export function compactKey(value: string): string {
  return normalizeText(value).replace(/[^a-z0-9]/g, '');
}

/**
 * Keys a brand can appear as in a name. "ARO - M&K" is listed as two names;
 * each one is enough.
 */
export function brandKeys(brand: string): string[] {
  const parts = brand.split(/\s+-\s+|\//);
  const keys = parts.map(compactKey).filter((k) => k.length >= 2);
  return keys.length > 0 ? keys : [compactKey(brand)].filter(Boolean);
}

/** True when the name carries the brand (spaces, case, accents and punctuation ignored). */
export function nameHasBrand(name: string, brand: string): boolean {
  const nameKey = compactKey(name);
  return brandKeys(brand).some((key) => nameKey.includes(key));
}

export type SizeUnit = 'ml' | 'g';

export interface Size {
  value: number;
  /** Null when the listado writes a bare number ("900"): millilitres or grams. */
  unit: SizeUnit | null;
}

const FORMAT_RE = /^(?:dp|gat|bot|pote|cann|refill)?\s*(\d+(?:[.,]\d+)?)\s*(l|lt|lts|ml|cc|g|gr|kg)?$/;

function toNumber(raw: string): number {
  return Number(raw.replace(',', '.'));
}

function scaled(value: number, unit: string | undefined): Size {
  switch (unit) {
    case 'l':
    case 'lt':
    case 'lts':
    case 'ltr':
    case 'litro':
    case 'litros':
      return { value: value * 1000, unit: 'ml' };
    case 'ml':
    case 'cc':
    case 'cm3':
      return { value, unit: 'ml' };
    case 'kg':
    case 'kgs':
    case 'kilo':
    case 'kilos':
      return { value: value * 1000, unit: 'g' };
    case 'g':
    case 'gr':
    case 'grs':
    case 'gramos':
      return { value, unit: 'g' };
    default:
      return { value, unit: null };
  }
}

/**
 * The size in a listado format: "1L" → 1000 ml, "27.5G" → 27.5 g, "DP450" →
 * 450, "GAT500" → 500. Null for formats that are not a size ("X20", "VERDE",
 * "FP36").
 */
export function parseFormatSize(format: string | null | undefined): Size | null {
  if (!format) return null;
  const m = normalizeText(format).match(FORMAT_RE);
  if (!m) return null;
  const value = toNumber(m[1]!);
  if (!(value > 0)) return null;
  return scaled(value, m[2]);
}

const NAME_SIZE_RE =
  /(\d+(?:[.,]\d+)?)\s*(ml|cc|cm3|ltr|lts|lt|litros|litro|l|gramos|grs|gr|g|kgs|kg|kilos|kilo)(?![a-z])/g;

/** Every size written in a product name: "Lavandina 1,5 L" → [1500 ml]. */
export function parseNameSizes(name: string): Size[] {
  const out: Size[] = [];
  for (const m of normalizeText(name).matchAll(NAME_SIZE_RE)) {
    const value = toNumber(m[1]!);
    if (value > 0) out.push(scaled(value, m[2]));
  }
  return out;
}

/**
 * Whether the name's sizes include the listado's: true, false, or null when
 * the name has no size of a comparable unit (nothing to judge).
 */
export function sizeMatches(
  listado: Size,
  nameSizes: Size[],
  tolerancePct: number,
): boolean | null {
  const comparable = nameSizes.filter(
    (s) => listado.unit === null || s.unit === null || s.unit === listado.unit,
  );
  if (comparable.length === 0) return null;
  return comparable.some((s) => Math.abs(s.value - listado.value) / listado.value <= tolerancePct / 100);
}

/** "1000 ml" → "1 L", "27.5 g" → "27.5 g", a bare 900 → "900". */
export function formatSize(size: Size): string {
  const round = (n: number) => String(Math.round(n * 100) / 100);
  if (size.unit === 'ml' && size.value >= 1000) return `${round(size.value / 1000)} L`;
  if (size.unit === 'g' && size.value >= 1000) return `${round(size.value / 1000)} kg`;
  return size.unit ? `${round(size.value)} ${size.unit}` : round(size.value);
}
