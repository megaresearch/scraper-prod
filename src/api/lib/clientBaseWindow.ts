/**
 * Pure date helpers for the client pricing feed.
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
