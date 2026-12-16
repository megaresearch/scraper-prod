/**
 * Pure pieces of scripts/fix-error-states.ts: which stored rows got a status
 * the error behind them doesn't support, and the script's arguments.
 */
import { errorKind, isContentError } from '../../src/shared/errors.js';
import type { UtcDay } from '../../src/shared/runFamily.js';

export type FixAction = 'a' | 'b' | 'c' | 'd' | 'e';
export const FIX_ACTIONS: readonly FixAction[] = ['a', 'b', 'c', 'd', 'e'];

/**
 * Where a marker written on another day than its run's belongs: the timestamp
 * the flag endpoint now gives a late mark (the last instant of the run's day),
 * or null when it already sits in that day.
 */
export function redatedMarkerAt(scrapedAt: string, runDay: UtcDay): string | null {
  // Same clamp as markerTimestamp in src/shared/runFamily.ts, which this file
  // can't import at runtime (it loads the database client).
  const ms = Date.parse(scrapedAt);
  const start = Date.parse(runDay.start);
  const end = Date.parse(runDay.end);
  if (ms >= start && ms < end) return null;
  return ms < start ? runDay.start : new Date(end - 1).toISOString();
}

/**
 * Network failures and blocks: the load never reached the product page. An
 * operator's "No encontrado" over one of these says nothing about the
 * product. `selector_failed` is not here: on Super Mami that error is a
 * product that is really gone (an empty page), so those flags stay.
 */
export const NETWORK_OR_BLOCK_ERROR_TYPES = [
  'network_error',
  'network_timeout',
  'rate_limited',
  'auth_required',
  'site_server_error',
] as const;

const NETWORK_OR_BLOCK: ReadonlySet<string> = new Set(NETWORK_OR_BLOCK_ERROR_TYPES);

export function isNetworkOrBlock(type: string | null | undefined): boolean {
  return type != null && NETWORK_OR_BLOCK.has(type);
}

/** Client-visible statuses a publish marker could get from a mapping lifecycle or a 404. */
export const PUBLISH_MARKER_STATUSES = ['out_of_stock', 'not_found', 'delisted'] as const;

export interface MarkerRow {
  status: string;
  source: string | null;
}

/**
 * (b) A marker written at publish that shows the client a status over a load
 * failure (or no error type): before the fix the mapping's lifecycle won over
 * any error, so a block came out as "Sin stock".
 */
export function isFalsePublishMarker(row: MarkerRow, errorType: string | null | undefined): boolean {
  return (
    row.source === 'publish_reconcile' &&
    (PUBLISH_MARKER_STATUSES as readonly string[]).includes(row.status) &&
    errorKind(errorType) === 'load'
  );
}

/**
 * An error that means the page was read and said something: a content error,
 * or selector_failed (on Super Mami, a product really gone).
 */
export function pageWasRead(type: string | null | undefined): boolean {
  return isContentError(type) || type === 'selector_failed';
}

/**
 * (c) An operator's "No encontrado" that rests only on network failures or
 * blocks: its original error (the product's last failed attempt before the
 * flag, in the run or a recovery of the day) is one of them, and no attempt
 * of the day before the flag read the page. A same-day recovery that got a
 * 404, or Super Mami's empty page, backs the flag: it stays.
 */
export function isFlagOverNetworkFailure(
  row: MarkerRow,
  originalError: string | null | undefined,
  dayErrors: Iterable<string | null>,
): boolean {
  if (row.source !== 'operator_flag' || row.status !== 'not_found') return false;
  if (!isNetworkOrBlock(originalError)) return false;
  for (const type of dayErrors) if (pageWasRead(type)) return false;
  return true;
}

/** `--acciones=a,c` → {a, c}; none → all four. */
export function parseActions(arg: string | undefined): Set<FixAction> {
  if (arg === undefined || arg.trim() === '') return new Set(FIX_ACTIONS);
  const out = new Set<FixAction>();
  for (const part of arg.split(',').map((p) => p.trim().toLowerCase()).filter(Boolean)) {
    if (!(FIX_ACTIONS as readonly string[]).includes(part)) {
      throw new Error(`Acción desconocida: "${part}" (son a, b, c, d y e)`);
    }
    out.add(part as FixAction);
  }
  return out;
}

export interface DayBounds {
  /** Inclusive, ISO (UTC midnight). */
  from?: string;
  /** Exclusive, ISO (UTC midnight of the day after `hasta`). */
  to?: string;
}

function dayStart(value: string, flag: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`${flag} va como AAAA-MM-DD`);
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
    throw new Error(`${flag}: fecha inválida (${value})`);
  }
  return ms;
}

/** `--desde` / `--hasta` (UTC days, both inclusive) as a half-open range. */
export function parseDayBounds(desde: string | undefined, hasta: string | undefined): DayBounds {
  const out: DayBounds = {};
  if (desde) out.from = new Date(dayStart(desde, '--desde')).toISOString();
  if (hasta) out.to = new Date(dayStart(hasta, '--hasta') + 24 * 60 * 60 * 1000).toISOString();
  if (out.from && out.to && out.from >= out.to) throw new Error('--desde va antes de --hasta');
  return out;
}

export function isWithinBounds(iso: string, bounds: DayBounds): boolean {
  const ms = Date.parse(iso);
  if (bounds.from && ms < Date.parse(bounds.from)) return false;
  if (bounds.to && ms >= Date.parse(bounds.to)) return false;
  return true;
}

/** Counts per key, biggest first, as a plain object for printing. */
export function countBy<T>(items: Iterable<T>, key: (item: T) => string): Record<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}
