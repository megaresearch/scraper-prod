/**
 * Run publication & gap reconciliation.
 *
 * A finished daily run sits in `review_status = 'pending_review'` and is
 * invisible to the client until an operator publishes it. The unit of
 * publication is the DAY: the daily run (the root) plus every recovery under
 * it, at any depth (a recovery of a recovery included; see
 * src/shared/runFamily.ts). Publishing:
 *
 *   1. Computes the day's remaining GAPS: products that failed in the root
 *      run and have no row for that day from any run of the family (no
 *      successful re-run, no operator-entered price or flag).
 *   2. Inserts ONE no-price marker `price_snapshots` row per unresolved gap so
 *      every attempted product has a record for the day (gap-free internally),
 *      stamped on the root's day.
 *   3. Flips the root and every recovery under it to 'published'. Publishing
 *      any run of the family publishes the family, and publishing again later
 *      publishes the recoveries that finished after the day went out.
 *
 * The `client_base` view then serves the day. Internal-only `scrape_failed`
 * markers are filtered out of the client view (they describe our pipeline, not
 * the product), but stay in the DB for audit.
 *
 * This module is pure logic over the DB — it's called by the API routes
 * (publish / review / flag) and is queue-agnostic.
 */

import { db, fetchAllPages, fetchInChunks } from '../shared/db.js';
import { errorKind, isContentError, type ErrorKind } from '../shared/errors.js';
import { loadRunDiagnostics } from '../shared/runDiagnostics.js';
import {
  isWithinDay,
  loadRunFamily,
  markerTimestamp,
  utcDayOf,
  type RunFamily,
  type UtcDay,
} from '../shared/runFamily.js';
import { ApiError } from '../api/lib/apiError.js';
import { revistaRunSummary, type RevistaRunSummary } from '../revistas/summary.js';

// =============================================================================
// Status model
// =============================================================================

/** Client-facing, real-world product situations. */
export type ClientVisibleStatus = 'ok' | 'out_of_stock' | 'not_found' | 'delisted' | 'no_price';
/** Full set of snapshot statuses, incl. the internal-only failure marker. */
export type SnapshotStatus = ClientVisibleStatus | 'scrape_failed';

/** Every value `price_snapshots.status` may hold (CHECK of migration 047). */
export const SNAPSHOT_STATUSES = [
  'ok',
  'out_of_stock',
  'not_found',
  'delisted',
  'no_price',
  'scrape_failed',
] as const satisfies readonly SnapshotStatus[];

/** Statuses an operator can assign by hand via the flag endpoint. */
export const FLAGGABLE_STATUSES = ['out_of_stock', 'not_found', 'delisted'] as const;
export type FlaggableStatus = (typeof FLAGGABLE_STATUSES)[number];

/** Product-level lifecycle states stored on supermarket_products. */
export const LIFECYCLE_STATUSES = ['active', 'out_of_stock', 'delisted'] as const;
export type LifecycleStatus = (typeof LIFECYCLE_STATUSES)[number];

/** `raw_data.source` of the markers written for a run's gaps. */
export const RUN_MARKER_SOURCES = ['operator_flag', 'publish_reconcile'] as const;

/**
 * Decide the marker status for an unresolved gap at publish time.
 *
 * A load failure (network, block or captcha, site error, unreadable page, or
 * no error type: see CONTENT_ERROR_TYPES) says nothing about the product, so
 * it is always an internal 'scrape_failed', hidden from the client, whatever
 * the mapping's lifecycle. With a content error:
 *   - a delisted mapping lifecycle wins (it's a known real state);
 *   - a 404 ('product_not_found') is 'out_of_stock' on an out_of_stock
 *     mapping, else 'not_found';
 *   - a product the chain hides ('region_unavailable', 'price_missing') stays
 *     'scrape_failed' even on an out_of_stock mapping: hiding it is not known
 *     to mean "Sin stock" (isHiddenProductError);
 *   - except a product listed without a price at a chain of
 *     NOT_FOUND_WHEN_PRICE_MISSING, which goes like a 404.
 */
export function markerStatusForGap(
  lifecycle: string | null | undefined,
  errorType: string | null | undefined,
  supermarketId?: string | null,
): SnapshotStatus {
  if (!isContentError(errorType)) return 'scrape_failed';
  if (lifecycle === 'delisted') return 'delisted';
  const notFound =
    errorType === 'product_not_found' ||
    (errorType === 'price_missing' && supermarketId != null && NOT_FOUND_WHEN_PRICE_MISSING.has(supermarketId));
  if (notFound) return lifecycle === 'out_of_stock' ? 'out_of_stock' : 'not_found';
  return 'scrape_failed';
}

/**
 * Chains where a product listed without a usable price is published as "No
 * encontrado", not left without a row: the team decided it for La Genovesa
 * (answer 3.1 to the database review of 18/12, on 21/12/2026). Its pages show
 * the stock only in the cart, so a page without a price is the closest it
 * gets to saying the product is not there. The other chains keep the rule of
 * 16/12 (HIDDEN_PRODUCT_ERROR_TYPES).
 */
export const NOT_FOUND_WHEN_PRICE_MISSING: ReadonlySet<string> = new Set(['la-genovesa']);

// =============================================================================
// Failed attempts and resolved gaps (pure)
// =============================================================================

/** The job_executions columns the gap logic reads. */
export interface FailedAttempt {
  supermarket_product_id: string;
  scrape_run_id: string | null;
  status: string;
  attempt: number;
  error_type: string | null;
  error_message: string | null;
  started_at: string;
}

/**
 * A failed attempt: the final 'failed' one, or a 'retrying' one that already
 * recorded its error (a 'retrying' row without an error is still running).
 */
export function isFailedAttempt(row: Pick<FailedAttempt, 'status' | 'error_type'>): boolean {
  return row.status === 'failed' || (row.status === 'retrying' && row.error_type != null);
}

function isLaterFailure(candidate: FailedAttempt, current: FailedAttempt, day?: UtcDay): boolean {
  if (day) {
    const candidateIn = isWithinDay(candidate.started_at, day);
    const currentIn = isWithinDay(current.started_at, day);
    if (candidateIn !== currentIn) return candidateIn;
  }
  const a = Date.parse(candidate.started_at);
  const b = Date.parse(current.started_at);
  if (a !== b) return a > b;
  return candidate.attempt > current.attempt;
}

/**
 * The last failed attempt of each product across a set of runs. With a day,
 * attempts of that day win over attempts of other days (a recovery launched
 * days later says nothing about the day under review).
 */
export function latestFailureByProduct(
  rows: FailedAttempt[],
  day?: UtcDay,
): Map<string, FailedAttempt> {
  const out = new Map<string, FailedAttempt>();
  for (const row of rows) {
    if (!isFailedAttempt(row)) continue;
    const current = out.get(row.supermarket_product_id);
    if (!current || isLaterFailure(row, current, day)) out.set(row.supermarket_product_id, row);
  }
  return out;
}

/** An error message cut to one short line, for a marker's raw_data. */
export function shortErrorMessage(message: string | null | undefined, max = 200): string | null {
  const line = (message ?? '').replace(/\s+/g, ' ').trim();
  if (line.length === 0) return null;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A snapshot of the family, as the gap check reads it. */
export interface FamilySnapshot {
  supermarket_product_id: string;
  scraped_at: string;
  source: string | null;
}

/**
 * Mappings whose gap a snapshot of the family resolves.
 *
 * A scraped (or typed) row only counts on the day it describes: a recovery
 * launched days later writes its rows on its own day, so the client still
 * has nothing on the gap's day. A run marker (operator flag or publish
 * reconcile) always counts: it is the decision about that run's gap. Older
 * markers were stamped on the day they were written; new ones land on their
 * run's day (markerTimestamp).
 */
export function resolvedMappings(snapshots: FamilySnapshot[], day: UtcDay): Set<string> {
  const markerSources: ReadonlySet<string> = new Set(RUN_MARKER_SOURCES);
  const out = new Set<string>();
  for (const s of snapshots) {
    if ((s.source != null && markerSources.has(s.source)) || isWithinDay(s.scraped_at, day)) {
      out.add(s.supermarket_product_id);
    }
  }
  return out;
}

// =============================================================================
// Gap / review computation
// =============================================================================

export interface RunGap {
  supermarket_product_id: string;
  supermarket_id: string;
  ean: string | null;
  name: string | null;
  external_url: string | null;
  /** The product's last failed attempt of the day, in the run or a recovery. */
  error_type: string | null;
  error_message: string | null;
  /** `content`: the page says something about the product. `load`: it doesn't. */
  error_kind: ErrorKind;
  lifecycle_status: LifecycleStatus;
  /** What status the marker would get if published as-is. */
  resolved_status: SnapshotStatus;
}

export interface RunReview {
  /** Always the day's run (the root), even when asked for a recovery. */
  run: {
    id: string;
    status: string;
    review_status: string;
    started_at: string;
    finished_at: string | null;
    total_jobs: number;
    published_at: string | null;
  };
  /** The UTC day the run publishes (YYYY-MM-DD). */
  day: string;
  coverage: {
    expected: number;
    succeeded: number;
    resolved_by_fix: number;
    gaps: number;
    coveragePct: number;
  };
  bySupermarket: Array<{
    supermarket_id: string;
    total: number;
    succeeded: number;
    failed: number;
    gaps: number;
  }>;
  gaps: RunGap[];
  /** Every recovery under the run, at any depth, oldest first. */
  recovery_run_ids: string[];
  /**
   * Magazine-sourced chains for this day. They're not part of the run's
   * coverage/gaps (no jobs, run-less snapshots), so this is a separate
   * informational panel: what's pending review + what magazine prices landed
   * today. Never blocks publishing.
   */
  revistas: RevistaRunSummary;
}

interface GapMappingDetail {
  id: string;
  supermarket_id: string;
  external_url: string | null;
  lifecycle_status: LifecycleStatus;
  products?: { name: string | null; ean: string | null } | Array<{ name: string | null; ean: string | null }> | null;
}

function firstJoined<T>(value: T | T[] | null | undefined): T | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

const ATTEMPT_COLUMNS =
  'supermarket_product_id, scrape_run_id, status, attempt, error_type, error_message, started_at';

/** Every snapshot of the family: its mapping, its time and its source. */
async function loadFamilySnapshots(runIds: string[]): Promise<FamilySnapshot[]> {
  if (runIds.length === 0) return [];
  return fetchAllPages<FamilySnapshot>((from, to) =>
    db
      .from('price_snapshots')
      .select('supermarket_product_id, scraped_at, source:raw_data->>source')
      .in('scrape_run_id', runIds)
      .order('id', { ascending: true })
      .range(from, to),
  );
}

/** The failed (or failing) attempts of a few runs: the recoveries are small. */
async function loadFailedAttempts(runIds: string[]): Promise<FailedAttempt[]> {
  if (runIds.length === 0) return [];
  return fetchAllPages<FailedAttempt>((from, to) =>
    db
      .from('job_executions')
      .select(ATTEMPT_COLUMNS)
      .in('scrape_run_id', runIds)
      .in('status', ['failed', 'retrying'])
      .order('id', { ascending: true })
      .range(from, to),
  );
}

/**
 * The last failed attempt of each of `mappingIds` across the family (the
 * day's run and its recoveries), read from job_executions. What the flag
 * endpoint stores on its markers, and the same error the review shows.
 */
export async function loadLatestFailures(
  family: RunFamily,
  mappingIds: string[],
): Promise<Map<string, FailedAttempt>> {
  return latestFailureByProduct(await loadFamilyFailedAttempts(family, mappingIds), family.day);
}

/** Every failed attempt of `mappingIds` in the family's runs. */
export async function loadFamilyFailedAttempts(
  family: RunFamily,
  mappingIds: string[],
): Promise<FailedAttempt[]> {
  const rows: FailedAttempt[] = [];
  const CHUNK = 100;
  for (let i = 0; i < mappingIds.length; i += CHUNK) {
    const chunk = mappingIds.slice(i, i + CHUNK);
    rows.push(
      ...(await fetchAllPages<FailedAttempt>((from, to) =>
        db
          .from('job_executions')
          .select(ATTEMPT_COLUMNS)
          .in('scrape_run_id', family.runIds)
          .in('supermarket_product_id', chunk)
          .in('status', ['failed', 'retrying'])
          .order('id', { ascending: true })
          .range(from, to),
      )),
    );
  }
  return rows;
}

async function loadGapMappingDetails(
  mappingIds: string[],
): Promise<Map<string, GapMappingDetail>> {
  if (mappingIds.length === 0) return new Map();
  const rows = await fetchInChunks<GapMappingDetail>(mappingIds, (chunk) =>
    db
      .from('supermarket_products')
      .select('id, supermarket_id, external_url, lifecycle_status, products:product_id ( name, ean )')
      .in('id', chunk),
  );
  return new Map(rows.map((m) => [m.id, m]));
}

/**
 * Build the review summary for a day: coverage numbers + the unresolved gap
 * list the operator must act on before publishing. Given a recovery, it
 * reviews the day the recovery belongs to. Throws NOT_FOUND if the run does
 * not exist.
 */
export async function computeRunReview(runId: string): Promise<RunReview> {
  const family = await loadRunFamily(runId);
  if (!family) throw ApiError.notFound('Run');
  const diagnostics = await loadRunDiagnostics(family.root.id);
  if (!diagnostics) throw ApiError.notFound('Run');

  const { run, executions, finalOutcomes, progress } = diagnostics;
  const recoveryRunIds = family.recoveries.map((r) => r.id);

  const failedOutcomes = finalOutcomes.filter((o) => o.status === 'failed');
  const resolved = resolvedMappings(await loadFamilySnapshots(family.runIds), family.day);

  // A failed product is a gap only if nothing in the family gave it a row for
  // the day (no successful re-run, no operator-entered price/flag tied to a run).
  const unresolvedFailed = failedOutcomes.filter((o) => !resolved.has(o.supermarket_product_id));
  const resolvedByFix = failedOutcomes.length - unresolvedFailed.length;

  // The error each gap shows: its last failed attempt of the day, in the run
  // or in any recovery (a recovery that failed again tells what happened last).
  const latest = latestFailureByProduct(
    [...executions, ...(await loadFailedAttempts(recoveryRunIds))],
    family.day,
  );

  const details = await loadGapMappingDetails(
    unresolvedFailed.map((o) => o.supermarket_product_id),
  );

  const gaps: RunGap[] = unresolvedFailed.map((o) => {
    const mapping = details.get(o.supermarket_product_id);
    const product = firstJoined(mapping?.products);
    const lifecycle = (mapping?.lifecycle_status ?? 'active') as LifecycleStatus;
    const failure = latest.get(o.supermarket_product_id) ?? o;
    return {
      supermarket_product_id: o.supermarket_product_id,
      supermarket_id: mapping?.supermarket_id ?? 'unknown',
      ean: product?.ean ?? null,
      name: product?.name ?? null,
      external_url: mapping?.external_url ?? null,
      error_type: failure.error_type,
      error_message: failure.error_message,
      error_kind: errorKind(failure.error_type),
      lifecycle_status: lifecycle,
      resolved_status: markerStatusForGap(lifecycle, failure.error_type, mapping?.supermarket_id),
    };
  });

  const gapsBySupermarket = new Map<string, number>();
  for (const g of gaps) {
    gapsBySupermarket.set(g.supermarket_id, (gapsBySupermarket.get(g.supermarket_id) ?? 0) + 1);
  }

  const bySupermarket = Object.entries(progress.by_supermarket).map(([smId, p]) => ({
    supermarket_id: smId,
    total: p.total,
    succeeded: p.succeeded,
    failed: p.failed,
    gaps: gapsBySupermarket.get(smId) ?? 0,
  }));

  const expected = Math.max(progress.total_jobs, finalOutcomes.length);
  const coveredCount = progress.succeeded + resolvedByFix;

  const revistas = await revistaRunSummary(run.started_at);

  return {
    run: {
      id: run.id,
      status: run.status,
      review_status: run.review_status,
      started_at: run.started_at,
      finished_at: run.finished_at,
      total_jobs: run.total_jobs,
      published_at: run.published_at,
    },
    day: family.day.date,
    coverage: {
      expected,
      succeeded: progress.succeeded,
      resolved_by_fix: resolvedByFix,
      gaps: gaps.length,
      coveragePct: expected > 0 ? Math.round((coveredCount / expected) * 1000) / 10 : 0,
    },
    bySupermarket,
    gaps,
    recovery_run_ids: recoveryRunIds,
    revistas,
  };
}

// =============================================================================
// Marker insertion
// =============================================================================

export interface MarkerRowInput {
  supermarketProductId: string;
  scrapeRunId: string;
  status: SnapshotStatus;
  errorType?: string | null;
  /** Kept short (shortErrorMessage). */
  errorMessage?: string | null;
  note?: string | null;
  source: string;
  /** When the row lands; default now. Markers of a past day: markerTimestamp. */
  scrapedAt?: string;
}

/** Insert no-price marker snapshot rows (chunked to keep payloads small). */
export async function insertMarkerRows(markers: MarkerRowInput[]): Promise<number> {
  if (markers.length === 0) return 0;
  const nowIso = new Date().toISOString();
  const rows = markers.map((m) => ({
    supermarket_product_id: m.supermarketProductId,
    scrape_run_id: m.scrapeRunId,
    scraped_at: m.scrapedAt ?? nowIso,
    price: null,
    list_price: null,
    unit_price: null,
    unit_price_per: null,
    in_stock: false,
    currency: 'ARS',
    tier_used: 'marker',
    status: m.status,
    promotions: [],
    raw_data: {
      source: m.source,
      error_type: m.errorType ?? null,
      error_message: shortErrorMessage(m.errorMessage),
      note: m.note ?? null,
    },
  }));

  const CHUNK = 500;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const { error } = await db.from('price_snapshots').insert(rows.slice(i, i + CHUNK));
    if (error) throw error;
  }
  return rows.length;
}

// =============================================================================
// Publish
// =============================================================================

export interface PublishArgs {
  /** The day's run or any recovery under it: the whole day is published. */
  runId: string;
  publishedBy: string;
  /** Publish even if unresolved gaps remain (they get scrape_failed markers). */
  force?: boolean;
}

export type PublishResult =
  | { published: false; gaps: number; review: RunReview }
  | {
      published: true;
      /** The day's run. */
      root_run_id: string;
      markers_inserted: number;
      /** The day's run and every recovery under it. */
      published_run_ids: string[];
      published_at: string;
    };

/**
 * Publish a day. With unresolved gaps and `force` not set, returns
 * `{ published: false }` so the caller can prompt. With `force` (or no gaps),
 * inserts markers for any remaining gaps, stamped on the day, and flips the
 * day's run and every recovery under it to 'published'. Idempotent:
 * publishing again only fills NEW gaps and publishes the recoveries that were
 * not yet (a run already published keeps its first published_at).
 */
export async function publishRun(args: PublishArgs): Promise<PublishResult> {
  const review = await computeRunReview(args.runId);

  if (review.gaps.length > 0 && !args.force) {
    return { published: false, gaps: review.gaps.length, review };
  }

  const rootId = review.run.id;
  const scrapedAt = markerTimestamp(utcDayOf(review.run.started_at));
  const markersInserted = await insertMarkerRows(
    review.gaps.map((g) => ({
      supermarketProductId: g.supermarket_product_id,
      scrapeRunId: rootId,
      status: g.resolved_status,
      errorType: g.error_type,
      errorMessage: g.error_message,
      source: 'publish_reconcile',
      scrapedAt,
    })),
  );

  const publishedAt = new Date().toISOString();
  const runIds = [rootId, ...review.recovery_run_ids];
  const { error } = await db
    .from('scrape_runs')
    .update({
      review_status: 'published',
      published_at: publishedAt,
      published_by: args.publishedBy,
    })
    .in('id', runIds)
    .neq('review_status', 'published');
  if (error) throw error;

  return {
    published: true,
    root_run_id: rootId,
    markers_inserted: markersInserted,
    published_run_ids: runIds,
    published_at: publishedAt,
  };
}
