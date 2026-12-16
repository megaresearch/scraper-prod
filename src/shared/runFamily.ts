/**
 * A day's run and its recoveries, at any depth.
 *
 * A recovery run carries `metadata.source_run_id`: the run it retried. An
 * operator can retry a recovery too ("Reintentar" on a recovery, or a second
 * retry of the day), so recoveries form a tree under the day's run:
 *
 *   daily run (root) ─┬─ recovery A ── recovery of A ── …
 *                     └─ recovery B
 *
 * Publication, the review's gaps and the run stats treat the whole tree as
 * one day. The root is the run with no `source_run_id`.
 *
 * Days are UTC calendar days: the client view groups rows by
 * `scraped_at::date` with the database in UTC (migration 043), and the
 * phantom markers use the same day.
 */

import { db } from './db.js';

/** Guard against a corrupt chain (a cycle, or a runaway depth). */
const MAX_CHAIN_DEPTH = 20;

export interface RunLink {
  id: string;
  started_at: string;
  /** Execution status: 'running' / 'completed' / 'failed'. */
  status: string;
  review_status: string;
  metadata: Record<string, unknown> | null;
}

export interface UtcDay {
  /** YYYY-MM-DD */
  date: string;
  /** Inclusive start, ISO. */
  start: string;
  /** Exclusive end (next day's start), ISO. */
  end: string;
}

export interface RunFamily {
  root: RunLink;
  /** Every recovery under the root, at any depth, oldest first. */
  recoveries: RunLink[];
  /** Root first, then the recoveries. */
  runIds: string[];
  /** The root's UTC day: the day the whole family publishes. */
  day: UtcDay;
}

const RUN_LINK_COLUMNS = 'id, started_at, status, review_status, metadata';

/** The run a recovery retried, or null for a root run. */
export function sourceRunIdOf(metadata: Record<string, unknown> | null | undefined): string | null {
  const value = metadata?.source_run_id;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** The UTC calendar day of a timestamp. */
export function utcDayOf(iso: string): UtcDay {
  const date = new Date(iso).toISOString().slice(0, 10);
  const start = `${date}T00:00:00.000Z`;
  const end = new Date(Date.parse(start) + 24 * 60 * 60 * 1000).toISOString();
  return { date, start, end };
}

export function isWithinDay(iso: string, day: UtcDay): boolean {
  const ms = Date.parse(iso);
  return ms >= Date.parse(day.start) && ms < Date.parse(day.end);
}

/**
 * When a marker for a run of `day` is stamped. The client view puts a row on
 * the day of its `scraped_at`, so a marker written later (a Saturday flagged
 * on Monday) is stamped at the last millisecond of its run's day instead of
 * now: it lands on the day it describes, and still sorts after that day's
 * scraped rows (an operator flag over a price must come after it, migration
 * 043). Markers written the same day keep the real time.
 */
export function markerTimestamp(day: UtcDay, now: Date = new Date()): string {
  const ms = now.getTime();
  if (ms < Date.parse(day.start)) return day.start;
  if (ms < Date.parse(day.end)) return now.toISOString();
  return new Date(Date.parse(day.end) - 1).toISOString();
}

async function loadRunLink(runId: string): Promise<RunLink | null> {
  const { data, error } = await db
    .from('scrape_runs')
    .select(RUN_LINK_COLUMNS)
    .eq('id', runId)
    .maybeSingle();
  if (error) throw error;
  return (data as RunLink | null) ?? null;
}

/**
 * Walk `source_run_id` up to the root. A parent that no longer exists, or a
 * cycle, stops the walk at the last run found. Null if `runId` doesn't exist.
 */
export async function resolveRootRun(runId: string): Promise<RunLink | null> {
  let current = await loadRunLink(runId);
  if (!current) return null;
  const seen = new Set([current.id]);
  for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth++) {
    const parentId = sourceRunIdOf(current.metadata);
    if (!parentId || seen.has(parentId)) return current;
    const parent = await loadRunLink(parentId);
    if (!parent) return current;
    seen.add(parent.id);
    current = parent;
  }
  return current;
}

/** Every recovery under `rootId`, at any depth, oldest first. */
export async function loadRecoveryDescendants(rootId: string): Promise<RunLink[]> {
  const seen = new Set([rootId]);
  const out: RunLink[] = [];
  let frontier = [rootId];
  for (let depth = 0; depth < MAX_CHAIN_DEPTH && frontier.length > 0; depth++) {
    const { data, error } = await db
      .from('scrape_runs')
      .select(RUN_LINK_COLUMNS)
      .in('metadata->>source_run_id', frontier);
    if (error) throw error;
    const next: string[] = [];
    for (const row of (data ?? []) as RunLink[]) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      out.push(row);
      next.push(row.id);
    }
    frontier = next;
  }
  return out.sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
}

/** The family of any of its runs: its root, every recovery and the root's day. */
export async function loadRunFamily(runId: string): Promise<RunFamily | null> {
  const root = await resolveRootRun(runId);
  if (!root) return null;
  const recoveries = await loadRecoveryDescendants(root.id);
  return {
    root,
    recoveries,
    runIds: [root.id, ...recoveries.map((r) => r.id)],
    day: utcDayOf(root.started_at),
  };
}
