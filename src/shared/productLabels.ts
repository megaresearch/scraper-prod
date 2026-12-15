/**
 * Brand and category spelling, as the client's base listing writes them.
 *
 * Sites, operators and spreadsheets write the same label several ways
 * ("Ayudin", "AYUDÍN", "Ayudín"), and the client sees each spelling as a
 * different brand. Every path that creates or updates a product (or a manually
 * added catalog EAN) passes its row through {@link normalizeProductLabels}:
 *
 *   - a value that matches one of the listing (src/shared/taxonomy.ts) when
 *     case, accents and extra spaces are ignored becomes the listing's spelling;
 *   - any other value keeps its letters and accents, upper-cased, trimmed and
 *     single-spaced, which is how the listing writes its own.
 *
 * If the listing ever spells one label two ways (it wrote "DIA" five times and
 * "DÍA" once until list 4 of the December 2026 report settled on DIA), the
 * most frequent spelling wins, and the first one listed on a tie.
 *
 * Pure: no DB. Runtime catalog extras are inputs here, not references.
 */

import { TAXONOMY_BY_EAN } from './taxonomy.js';

type LabelField = 'brand' | 'category';

/** The key two spellings of one label share: upper case, no accents (ñ → N), single spaces. */
function foldKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

/** The listing's format for a label it doesn't have: upper case, trimmed, single spaces. */
function formatLabel(value: string): string {
  return value.normalize('NFC').replace(/\s+/g, ' ').trim().toUpperCase();
}

/** For each folded key, the listing's spelling (most frequent; first listed on a tie). */
function listingSpellings(field: LabelField): Map<string, string> {
  const counts = new Map<string, Map<string, number>>();
  for (const entry of TAXONOMY_BY_EAN.values()) {
    const spelling = entry[field].trim();
    if (!spelling) continue;
    const key = foldKey(spelling);
    const byKey = counts.get(key) ?? new Map<string, number>();
    byKey.set(spelling, (byKey.get(spelling) ?? 0) + 1);
    counts.set(key, byKey);
  }
  const out = new Map<string, string>();
  for (const [key, bySpelling] of counts) {
    let best = '';
    let bestCount = 0;
    for (const [spelling, count] of bySpelling) {
      if (count > bestCount) {
        best = spelling;
        bestCount = count;
      }
    }
    out.set(key, best);
  }
  return out;
}

const SPELLINGS: Record<LabelField, Map<string, string>> = {
  brand: listingSpellings('brand'),
  category: listingSpellings('category'),
};

function normalizeLabel(field: LabelField, value: string): string | null {
  const formatted = formatLabel(value);
  if (!formatted) return null;
  return SPELLINGS[field].get(foldKey(formatted)) ?? formatted;
}

/**
 * Return `row` with `brand` and `category` spelled as the listing does (see
 * the module comment). Other fields, absent keys and nulls are left as they
 * are; a blank label becomes null.
 */
export function normalizeProductLabels<T extends object>(row: T): T {
  const out = { ...row } as Record<string, unknown>;
  for (const field of ['brand', 'category'] as const) {
    const value = out[field];
    if (typeof value === 'string') out[field] = normalizeLabel(field, value);
  }
  return out as T;
}
