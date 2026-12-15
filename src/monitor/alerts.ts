/**
 * Monitoring findings in the `alerts` table: one alert per rule and chain,
 * not per product, so the Alertas screen does not fill up.
 *
 * Uses the incident grouping of src/alerts/incidents.ts (fingerprint
 * `monitor:<rule>:<chain|all>`): the alert opens with the first open finding
 * of the group, is refreshed while there are any, and resolves itself when the
 * last one resolves or is dismissed. Only rules marked 'immediate' reach
 * Telegram, when their alert opens; the rest are silent, also when they
 * resolve.
 */

import { db } from '../shared/db.js';
import { logger } from '../shared/logger.js';
import { raiseIncident, resolveIncident } from '../alerts/incidents.js';
import { ruleMeta, type RuleMeta } from './rules.js';
import type { StoredFinding } from './store.js';

const PANEL_HINT = 'Detalle en el panel: Publicación, Controles del día.';
const EVIDENCE_FINDINGS = 20;

export function monitorFingerprint(ruleId: string, supermarketId: string | null): string {
  return `monitor:${ruleId}:${supermarketId ?? 'all'}`;
}

function parseFingerprint(fp: string): { ruleId: string; supermarketId: string | null } | null {
  const m = fp.match(/^monitor:([^:]+):(.+)$/);
  if (!m) return null;
  return { ruleId: m[1]!, supermarketId: m[2] === 'all' ? null : m[2]! };
}

function isSilent(meta: RuleMeta, notify: boolean): boolean {
  return !notify || meta.notify !== 'immediate';
}

function describe(f: StoredFinding): string {
  return f.subject_label && f.subject_key !== 'chain' ? `${f.subject_label}: ${f.reason}` : f.reason;
}

export interface SyncAlertsResult {
  raised: number;
  resolved: number;
}

/**
 * Bring the monitoring alerts of the evaluated rules in line with their live
 * findings. `live` must hold every live finding of those rules.
 */
export async function syncMonitorAlerts(args: {
  day: string;
  evaluated: string[];
  live: StoredFinding[];
  chainNames: ReadonlyMap<string, string>;
  rulesVersion: string;
  notify: boolean;
  /**
   * Findings this pass opened. An alert that (re)opens only for findings
   * that came back (reopenWithinDays) stays silent: nothing is new.
   */
  openedIds?: ReadonlySet<string>;
}): Promise<SyncAlertsResult> {
  const evaluated = new Set(args.evaluated);
  const groups = new Map<string, StoredFinding[]>();
  for (const f of args.live) {
    if (f.status !== 'open' || !evaluated.has(f.rule_id)) continue;
    const fp = monitorFingerprint(f.rule_id, f.supermarket_id);
    const list = groups.get(fp) ?? [];
    list.push(f);
    groups.set(fp, list);
  }

  const result: SyncAlertsResult = { raised: 0, resolved: 0 };
  for (const [fp, findings] of groups) {
    const first = findings[0]!;
    const meta = ruleMeta(first.rule_id);
    if (!meta) continue;
    const chain = first.supermarket_id ? (args.chainNames.get(first.supermarket_id) ?? first.supermarket_id) : null;
    const sorted = [...findings].sort((a, b) => (a.first_day < b.first_day ? 1 : a.first_day > b.first_day ? -1 : 0));
    const newToday = findings.filter((f) => f.first_day === args.day).length;
    const message =
      findings.length === 1
        ? `${describe(first)} ${PANEL_HINT}`
        : `${findings.length} hallazgos (${newToday} nuevos hoy). Por ejemplo, ${describe(sorted[0]!)} ${PANEL_HINT}`;
    await raiseIncident({
      fingerprint: fp,
      severity: meta.severity,
      type: meta.alertType,
      supermarketId: first.supermarket_id,
      title: chain ? `${meta.title}: ${chain}` : meta.title,
      message,
      context: { rule_id: meta.id, day: args.day, findings: findings.length, new_today: newToday },
      evidence: {
        rule_id: meta.id,
        day: args.day,
        rules_version: args.rulesVersion,
        findings: sorted.slice(0, EVIDENCE_FINDINGS).map((f) => ({
          finding_id: f.id,
          product_id: f.product_id,
          ean: f.ean,
          subject: f.subject_label,
          reason: f.reason,
          first_day: f.first_day,
          days: f.days_count,
        })),
      },
      silent:
        isSilent(meta, args.notify) || (args.openedIds !== undefined && !findings.some((f) => args.openedIds!.has(f.id))),
    });
    result.raised += 1;
  }

  const { data, error } = await db
    .from('alerts')
    .select('fingerprint')
    .like('fingerprint', 'monitor:%')
    .in('status', ['open', 'acknowledged']);
  if (error) throw error;
  for (const row of data ?? []) {
    const fp = row.fingerprint as string;
    if (groups.has(fp)) continue;
    const parsed = parseFingerprint(fp);
    if (!parsed || !evaluated.has(parsed.ruleId)) continue;
    const meta = ruleMeta(parsed.ruleId);
    const silent = meta ? isSilent(meta, args.notify) : true;
    if (await resolveIncident(fp, 'El monitoreo ya no lo marca, o se descartó.', { silent })) {
      result.resolved += 1;
    }
  }
  logger.info({ day: args.day, ...result }, 'monitor alerts synced');
  return result;
}

/**
 * After a dismissal: if the finding's rule and chain have no open findings
 * left, resolve their alert now instead of at the next pass.
 */
export async function resolveAlertIfQuiet(f: Pick<StoredFinding, 'rule_id' | 'supermarket_id'>): Promise<boolean> {
  let q = db
    .from('monitor_findings')
    .select('id', { count: 'exact', head: true })
    .eq('rule_id', f.rule_id)
    .eq('status', 'open')
    .is('resolved_at', null);
  q = f.supermarket_id ? q.eq('supermarket_id', f.supermarket_id) : q.is('supermarket_id', null);
  const { count, error } = await q;
  if (error) throw error;
  if ((count ?? 0) > 0) return false;
  const meta = ruleMeta(f.rule_id);
  return resolveIncident(monitorFingerprint(f.rule_id, f.supermarket_id), 'Se descartó: está bien.', {
    silent: meta ? meta.notify !== 'immediate' : true,
  });
}
