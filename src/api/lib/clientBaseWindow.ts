/**
 * Pure date and chain-label helpers for the client pricing feed.
 *
 * Kept out of exportClientBase.ts so unit tests don't open a database connection.
 */

import { createHash } from 'node:crypto';

/**
 * Inclusive calendar windows, split on month boundaries, covering `floor`..`until`.
 * Each window is small enough that an exact `client_base` count stays under
 * Postgres' statement timeout. Windows do not overlap.
 */
export function clientBaseMonthWindows(
  floor: string,
  until: string,
): Array<{ from: string; to: string }> {
  if (until < floor) return [];
  const windows: Array<{ from: string; to: string }> = [];
  let cursor = floor;
  while (cursor <= until) {
    const [year, month] = cursor.split('-').map(Number) as [number, number];
    // Day 0 of the next month is the last calendar day of this month (UTC).
    const endOfMonth = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    const to = endOfMonth < until ? endOfMonth : until;
    windows.push({ from: cursor, to });
    cursor = addUtcDays(to, 1);
  }
  return windows;
}

/** Add calendar days to a YYYY-MM-DD date, in UTC. */
export function addUtcDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * `scraped_at` window that covers every `client_base` row of `from`..`to`.
 *
 * `Fecha_Relevamiento` is `scraped_at::date`, which no index can serve, so a
 * day filter alone scans `price_snapshots`. Bounding `Fecha_Creacion`
 * (`= scraped_at`) lets Postgres use `idx_snap_scraped_at`; the exact day
 * stays on `Fecha_Relevamiento`. The ±1 day pad is the same one price-history
 * already uses, and it also covers pending in-store preview rows whose
 * `Fecha_Creacion` is `created_at`.
 */
export function clientBaseScrapedAtBounds(
  from: string,
  to: string,
): { gte: string; lt: string } {
  return {
    gte: `${addUtcDays(from, -1)}T00:00:00Z`,
    lt: `${addUtcDays(to, 2)}T00:00:00Z`,
  };
}

/**
 * YYYY-MM-DD of an instant in UTC.
 * Matches `scraped_at::date` while the database timezone is UTC.
 */
export function utcCalendarDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 10);
}

/** Same label the client_base view exposes as Cadena. */
export function cadenaLabel(name: string, displayName: string | null | undefined): string {
  return displayName ?? name.toUpperCase();
}

/** The `supermarkets` columns the Cadena label comes from. */
export interface ChainLabelSource {
  id: string;
  name: string;
  cadena_display_name: string | null;
}

/** Values of the client's `supermarket` comma list, trimmed, blanks dropped. */
export function supermarketFilterValues(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Cadena labels to filter client_base by, for the values of the client's
 * `supermarket` list.
 *
 * A value may be a chain id (`maxi-carrefour`) or a Cadena label
 * (`MAXI CARREFOUR`), in any case. The id becomes its chain's label, the same
 * one the view shows. The value uppercased always stays in too: that is the
 * whole filter from before ids were accepted, so a label matches exactly as it
 * did, and a value that is neither matches no row (an empty page, not an error).
 */
export function cadenasForSupermarketFilter(
  values: readonly string[],
  chains: readonly ChainLabelSource[],
): string[] {
  const labels = new Set<string>();
  for (const value of values) {
    const wanted = value.toUpperCase();
    labels.add(wanted);
    for (const chain of chains) {
      const label = cadenaLabel(chain.name, chain.cadena_display_name);
      if (chain.id.toUpperCase() === wanted || label.toUpperCase() === wanted) labels.add(label);
    }
  }
  return [...labels];
}

/**
 * Synthetic id the preview view assigns to a pending in-store entry:
 * `('x' || substr(md5(id::text), 1, 15))::bit(60)::bigint`.
 * Signed 60-bit, so the high bit makes the value negative. Used only to order
 * pending rows against snapshots the same way the view's `ORDER BY ID DESC` does.
 */
export function instorePreviewRowId(entryId: string): bigint {
  const hex = createHash('md5').update(entryId).digest('hex').slice(0, 15);
  const raw = BigInt(`0x${hex}`);
  const signBit = 1n << 59n;
  return raw >= signBit ? raw - (1n << 60n) : raw;
}
