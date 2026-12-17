/**
 * Persistence of monitoring passes and findings (migration 044).
 *
 * A finding is identified by rule, chain and subject (findingKey). For each
 * pass over a day:
 *   - a draft with no live finding opens one (first_day = last_day = day);
 *   - a draft with a live finding refreshes it: the latest values and rules
 *     version, and one more day when the day is after its last_day (two
 *     passes on the same day count once);
 *   - a live finding of a rule the pass evaluated that is no longer found is
 *     resolved. A dismissed one keeps status 'dismissed', so the dismissal
 *     still counts for its rule;
 *   - a draft whose finding was resolved within reopenWithinDays of the day
 *     reopens it (thresholds.ts): same first day, one more day, and still
 *     dismissed if it was. It is not counted as opened, so it does not
 *     notify again.
 * Findings whose last_day is after the evaluated day (a backfill over older
 * days) are left alone.
 */

import { db, fetchAllPages, PG_IN_CHUNK_SIZE } from '../shared/db.js';
import { logger } from '../shared/logger.js';
import { addDays } from './load.js';
import { findingKey, type EvaluationResult } from './rules.js';
import { MONITOR_THRESHOLDS } from './thresholds.js';
import type { FindingDraft, MonitorPhase, SummaryTrigger } from './types.js';

export const FINDING_COLUMNS =
  'id, rule_id, supermarket_id, product_id, ean, subject_key, subject_label, status, reason, evidence, rules_version, first_day, last_day, days_count, first_pass_id, last_pass_id, last_run_id, created_at, last_seen_at, resolved_at, resolved_day, dismissed_reason, dismissed_by, dismissed_at';

export type FindingStatus = 'open' | 'dismissed' | 'resolved';

export interface StoredFinding {
  id: string;
  rule_id: string;
  supermarket_id: string | null;
  product_id: string | null;
  ean: string | null;
  subject_key: string;
  subject_label: string | null;
  status: FindingStatus;
  reason: string;
  evidence: Record<string, unknown>;
  rules_version: string;
  first_day: string;
  last_day: string;
  days_count: number;
  first_pass_id: string | null;
  last_pass_id: string | null;
  last_run_id: string | null;
  created_at: string;
  last_seen_at: string;
  resolved_at: string | null;
  resolved_day: string | null;
  dismissed_reason: string | null;
  dismissed_by: string | null;
  dismissed_at: string | null;
}

const WRITE_CHUNK = 500;

// =============================================================================
// Passes
// =============================================================================

export interface PassRow {
  id: string;
  day: string;
  phase: MonitorPhase;
  scrape_run_id: string | null;
  rules_version: string;
  status: 'running' | 'ok' | 'failed';
  error: string | null;
  stats: Record<string, unknown>;
  started_at: string;
  finished_at: string | null;
}

export const PASS_COLUMNS =
  'id, day, phase, scrape_run_id, rules_version, status, error, stats, started_at, finished_at';

export async function startPass(args: {
  day: string;
  phase: MonitorPhase;
  runId: string | null;
  rulesVersion: string;
}): Promise<string> {
  const { data, error } = await db
    .from('monitor_passes')
    .insert({
      day: args.day,
      phase: args.phase,
      scrape_run_id: args.runId,
      rules_version: args.rulesVersion,
      status: 'running',
    })
    .select('id')
    .single();
  if (error) throw error;
  return data.id as string;
}

export async function finishPass(
  id: string,
  outcome: { status: 'ok' | 'failed'; error?: string | null; stats?: Record<string, unknown> },
): Promise<void> {
  const { error } = await db
    .from('monitor_passes')
    .update({
      status: outcome.status,
      error: outcome.error ?? null,
      stats: outcome.stats ?? {},
      finished_at: new Date().toISOString(),
    })
    .eq('id', id);
  if (error) throw error;
}

/** Passes of a day, newest first. */
export async function loadPasses(day: string): Promise<PassRow[]> {
  const { data, error } = await db
    .from('monitor_passes')
    .select(PASS_COLUMNS)
    .eq('day', day)
    .order('started_at', { ascending: false });
  if (error) throw error;
  return (data ?? []) as PassRow[];
}

/** What a pass records in `stats.summary` when it sent the day's summary. */
export interface SummarySent {
  sent_at: string;
  trigger: SummaryTrigger;
}

/** The day's summary, if a pass of the day sent it (`passes`: loadPasses of the day). */
export function findSummarySent(passes: readonly Pick<PassRow, 'id' | 'stats'>[]): (SummarySent & { passId: string }) | null {
  for (const p of passes) {
    const summary = p.stats?.summary as Partial<SummarySent> | undefined;
    if (summary && typeof summary === 'object' && typeof summary.sent_at === 'string') {
      return { sent_at: summary.sent_at, trigger: summary.trigger ?? 'cron', passId: p.id };
    }
  }
  return null;
}

/**
 * Record on a pass that it sent the day's summary, so no other pass of the day
 * sends it again. Keeps the pass's other stats.
 */
export async function markSummarySent(passId: string, sent: SummarySent): Promise<void> {
  const { data, error } = await db.from('monitor_passes').select('stats').eq('id', passId).maybeSingle();
  if (error) throw error;
  const stats = { ...((data?.stats as Record<string, unknown> | null) ?? {}), summary: sent };
  const { error: updateErr } = await db.from('monitor_passes').update({ stats }).eq('id', passId);
  if (updateErr) throw updateErr;
}

// =============================================================================
// Findings
// =============================================================================

/** Live (unresolved) findings, optionally of some rules only. */
export async function loadLiveFindings(ruleIds?: string[]): Promise<StoredFinding[]> {
  if (ruleIds && ruleIds.length === 0) return [];
  return fetchAllPages<StoredFinding>((from, to) => {
    let q = db.from('monitor_findings').select(FINDING_COLUMNS).is('resolved_at', null);
    if (ruleIds) q = q.in('rule_id', ruleIds);
    return q.order('id', { ascending: true }).range(from, to);
  });
}

function storedKey(f: StoredFinding): string {
  return findingKey({ ruleId: f.rule_id, supermarketId: f.supermarket_id, subjectKey: f.subject_key });
}

/** Resolved findings of these rules last seen in the `withinDays` before `day`; the latest per key. */
async function loadRecentlyResolved(
  ruleIds: string[],
  day: string,
  withinDays: number,
): Promise<Map<string, StoredFinding>> {
  if (ruleIds.length === 0 || withinDays <= 0) return new Map();
  const rows = await fetchAllPages<StoredFinding>((from, to) =>
    db
      .from('monitor_findings')
      .select(FINDING_COLUMNS)
      .in('rule_id', ruleIds)
      .not('resolved_at', 'is', null)
      .gte('last_day', addDays(day, -withinDays))
      .lt('last_day', day)
      .order('last_day', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  );
  return new Map(rows.map((f) => [storedKey(f), f]));
}

export interface StoreResult {
  opened: StoredFinding[];
  /** Resolved findings found again within reopenWithinDays (not new). */
  reopened: number;
  refreshed: number;
  resolved: StoredFinding[];
  /** Live findings of the evaluated rules after the pass. */
  live: StoredFinding[];
}

function newRow(
  draft: FindingDraft,
  args: { day: string; passId: string; runId: string | null; version: string; now: string },
) {
  return {
    rule_id: draft.ruleId,
    supermarket_id: draft.supermarketId,
    product_id: draft.productId,
    ean: draft.ean,
    subject_key: draft.subjectKey,
    subject_label: draft.subjectLabel,
    status: 'open' as const,
    reason: draft.reason,
    evidence: draft.values,
    rules_version: args.version,
    first_day: args.day,
    last_day: args.day,
    days_count: 1,
    first_pass_id: args.passId,
    last_pass_id: args.passId,
    last_run_id: args.runId,
    last_seen_at: args.now,
  };
}

async function insertRows(rows: ReturnType<typeof newRow>[]): Promise<StoredFinding[]> {
  const out: StoredFinding[] = [];
  for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
    const chunk = rows.slice(i, i + WRITE_CHUNK);
    const { data, error } = await db.from('monitor_findings').insert(chunk).select(FINDING_COLUMNS);
    if (!error) {
      out.push(...((data ?? []) as StoredFinding[]));
      continue;
    }
    if ((error as { code?: string }).code !== '23505') throw error;
    // Another pass opened some of them meanwhile: insert one by one, skip those.
    for (const row of chunk) {
      const single = await db.from('monitor_findings').insert(row).select(FINDING_COLUMNS).single();
      if (single.error) {
        if ((single.error as { code?: string }).code === '23505') continue;
        throw single.error;
      }
      out.push(single.data as StoredFinding);
    }
  }
  return out;
}

async function updateInChunks(ids: string[], patch: Record<string, unknown>): Promise<void> {
  for (let i = 0; i < ids.length; i += PG_IN_CHUNK_SIZE) {
    const { error } = await db
      .from('monitor_findings')
      .update(patch)
      .in('id', ids.slice(i, i + PG_IN_CHUNK_SIZE));
    if (error) throw error;
  }
}

/** Write a pass's findings. Only the rules in `result.evaluated` are touched. */
export async function storeFindings(args: {
  day: string;
  passId: string;
  runId: string | null;
  result: EvaluationResult;
  reopenWithinDays?: number;
}): Promise<StoreResult> {
  const { day, passId, runId, result } = args;
  const now = new Date().toISOString();
  const live = await loadLiveFindings(result.evaluated);
  const liveByKey = new Map(live.map((f) => [storedKey(f), f]));
  const recent = await loadRecentlyResolved(
    result.evaluated,
    day,
    args.reopenWithinDays ?? MONITOR_THRESHOLDS.reopenWithinDays,
  );

  const toInsert: ReturnType<typeof newRow>[] = [];
  const toUpdate: StoredFinding[] = [];
  let reopened = 0;
  const seen = new Set<string>();
  for (const draft of result.findings) {
    const key = findingKey(draft);
    seen.add(key);
    const existing = liveByKey.get(key);
    if (!existing) {
      const back = recent.get(key);
      if (!back) {
        toInsert.push(newRow(draft, { day, passId, runId, version: result.version, now }));
        continue;
      }
      reopened += 1;
      toUpdate.push({
        ...back,
        status: back.dismissed_at ? 'dismissed' : 'open',
        resolved_at: null,
        resolved_day: null,
        product_id: draft.productId ?? back.product_id,
        ean: draft.ean ?? back.ean,
        subject_label: draft.subjectLabel ?? back.subject_label,
        reason: draft.reason,
        evidence: draft.values,
        rules_version: result.version,
        last_day: day,
        days_count: back.days_count + 1,
        last_pass_id: passId,
        last_run_id: runId ?? back.last_run_id,
        last_seen_at: now,
      });
      continue;
    }
    if (existing.last_day > day) continue;
    const later = day > existing.last_day;
    toUpdate.push({
      ...existing,
      product_id: draft.productId ?? existing.product_id,
      ean: draft.ean ?? existing.ean,
      subject_label: draft.subjectLabel ?? existing.subject_label,
      reason: draft.reason,
      evidence: draft.values,
      rules_version: result.version,
      last_day: later ? day : existing.last_day,
      days_count: later ? existing.days_count + 1 : existing.days_count,
      last_pass_id: passId,
      last_run_id: runId ?? existing.last_run_id,
      last_seen_at: now,
    });
  }

  const toResolve = live.filter((f) => !seen.has(storedKey(f)) && f.last_day <= day);

  const opened = await insertRows(toInsert);
  for (let i = 0; i < toUpdate.length; i += WRITE_CHUNK) {
    const { error } = await db
      .from('monitor_findings')
      .upsert(toUpdate.slice(i, i + WRITE_CHUNK), { onConflict: 'id' });
    if (error) throw error;
  }
  const resolvedAt = new Date().toISOString();
  const openIds = toResolve.filter((f) => f.status === 'open').map((f) => f.id);
  const dismissedIds = toResolve.filter((f) => f.status !== 'open').map((f) => f.id);
  await updateInChunks(openIds, { status: 'resolved', resolved_at: resolvedAt, resolved_day: day });
  await updateInChunks(dismissedIds, { resolved_at: resolvedAt, resolved_day: day });

  const resolvedIds = new Set(toResolve.map((f) => f.id));
  const updatedById = new Map(toUpdate.map((f) => [f.id, f]));
  const liveIds = new Set(live.map((f) => f.id));
  const after = [
    ...live.filter((f) => !resolvedIds.has(f.id)).map((f) => updatedById.get(f.id) ?? f),
    ...toUpdate.filter((f) => !liveIds.has(f.id)),
    ...opened,
  ];
  logger.info(
    { day, passId, opened: opened.length, reopened, refreshed: toUpdate.length - reopened, resolved: toResolve.length },
    'monitor findings stored',
  );
  return {
    opened,
    reopened,
    refreshed: toUpdate.length - reopened,
    resolved: toResolve.map((f) => ({
      ...f,
      status: f.status === 'open' ? 'resolved' : f.status,
      resolved_at: resolvedAt,
      resolved_day: day,
    })),
    live: after,
  };
}

/** Findings of a day: live or not, whose [first_day, last_day] covers it. */
export async function loadFindingsOfDay(day: string): Promise<StoredFinding[]> {
  return fetchAllPages<StoredFinding>((from, to) =>
    db
      .from('monitor_findings')
      .select(FINDING_COLUMNS)
      .lte('first_day', day)
      .gte('last_day', day)
      .order('rule_id', { ascending: true })
      .order('first_day', { ascending: false })
      .order('id', { ascending: true })
      .range(from, to),
  );
}
