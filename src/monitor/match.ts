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

/** Edit distance of at most one, counting a swap of two neighbours as one ("moritmer"). */
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  return long.slice(i + 1) === short.slice(i);
}

function words(value: string): string[] {
  return normalizeText(value).split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * True when the name carries the brand: spaces, case, accents and
 * punctuation ignored. A brand of several words is found by its first one
 * ("PLOMERO LIQUIDO" in "Destapacañerías Plomero 1 L"), and a word of five
 * letters or more with one typo still counts ("Moritmer", "Ayuin"): the rule
 * looks for another product's name, not for spelling.
 */
export function nameHasBrand(name: string, brand: string): boolean {
  const nameKey = compactKey(name);
  const nameWords = words(name);
  return brand
    .split(/\s+-\s+|\//)
    .some((part) => {
      const key = compactKey(part);
      if (key.length >= 2 && nameKey.includes(key)) return true;
      const main = words(part).find((w) => w.length >= 3);
      if (!main) return false;
      return nameWords.some((w) => w === main || (main.length >= 5 && withinOneEdit(w, main)));
    });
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

const SMALL_UNITS = new Set(['ml', 'cc', 'cm3', 'gramos', 'grs', 'gr', 'g']);

/**
 * Every size written in a product name: "Lavandina 1,5 L" → [1500 ml]. A dot
 * before three digits in millilitres or grams is a thousands separator, as
 * chains write it: "1.500ml" → 1500 ml.
 */
export function parseNameSizes(name: string): Size[] {
  const out: Size[] = [];
  for (const m of normalizeText(name).matchAll(NAME_SIZE_RE)) {
    const unit = m[2]!;
    const text = SMALL_UNITS.has(unit) && /^\d{1,3}\.\d{3}$/.test(m[1]!) ? m[1]!.replace('.', '') : m[1]!;
    const value = toNumber(text);
    if (value > 0) out.push(scaled(value, unit));
  }
  return out;
}

/**
 * Whether the name's sizes include the listado's: true, false, or null when
 * there is nothing to judge (no size of a comparable unit in the name).
 *
 * A bare listado number ("DP450", "360") can be cc, grams or units: an
 * aerosol of 360 cc is sold as 260 g, and "DP65" wipes are 65 units. It only
 * ever matches, never fails.
 */
export function sizeMatches(
  listado: Size,
  nameSizes: Size[],
  tolerancePct: number,
): boolean | null {
  const close = (s: Size) => Math.abs(s.value - listado.value) / listado.value <= tolerancePct / 100;
  if (listado.unit === null) return nameSizes.some(close) ? true : null;
  const comparable = nameSizes.filter((s) => s.unit === listado.unit);
  if (comparable.length === 0) return null;
  return comparable.some(close);
}

/** "1000 ml" → "1 L", "27.5 g" → "27.5 g", a bare 900 → "900". */
export function formatSize(size: Size): string {
  const round = (n: number) => String(Math.round(n * 100) / 100);
  if (size.unit === 'ml' && size.value >= 1000) return `${round(size.value / 1000)} L`;
  if (size.unit === 'g' && size.value >= 1000) return `${round(size.value / 1000)} kg`;
  return size.unit ? `${round(size.value)} ${size.unit}` : round(size.value);
}
