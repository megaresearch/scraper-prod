/**
 * The monitoring settings in the database (`monitor_settings`, migration
 * 046): read them into the thresholds of a pass, and save one family from the
 * panel. The merging and validation are in settings.ts (pure).
 *
 * Every monitoring pass (run, summary, backfill) and every price history
 * request loads them, so the screen and the monitoring use the same values.
 */

import { db } from '../shared/db.js';
import { logger } from '../shared/logger.js';
import { captureError } from '../shared/sentry.js';
import {
  MONITOR_SETTING_KEYS,
  resolveMonitorThresholds,
  type MonitorSettingKey,
  type MonitorSettingRow,
  type ResolvedMonitorThresholds,
} from './settings.js';
import type { MonitorThresholds } from './thresholds.js';

const COLUMNS = 'key, value, updated_at, updated_by';

const log = logger.child({ component: 'monitor-settings' });

/** The same fallback is reported once per this long and process: the price history asks on every request. */
const REPORT_EVERY_MS = 60 * 60 * 1000;
const reportedAt = new Map<string, number>();

/** Every row of `monitor_settings`. Throws on a database error. */
export async function loadMonitorSettingRows(): Promise<MonitorSettingRow[]> {
  const { data, error } = await db.from('monitor_settings').select(COLUMNS);
  if (error) throw error;
  return (data ?? []) as MonitorSettingRow[];
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  const message = (err as { message?: unknown } | null)?.message;
  return typeof message === 'string' ? message : String(err);
}

function reportFallbacks(resolved: ResolvedMonitorThresholds): void {
  const now = Date.now();
  for (const key of MONITOR_SETTING_KEYS) {
    const { problem } = resolved.settings[key];
    if (!problem) continue;
    const id = `${key}|${problem.code}|${problem.detail}`;
    const last = reportedAt.get(id);
    if (last !== undefined && now - last < REPORT_EVERY_MS) continue;
    reportedAt.set(id, now);
    log.warn({ key, problem }, 'monitor setting not usable: the code defaults apply');
    captureError(new Error(`monitor setting "${key}" uses the code defaults (${problem.code}): ${problem.detail}`), {
      phase: 'monitor-settings',
      key,
      problem,
    });
  }
}

/**
 * The thresholds to use now: the database settings over the code defaults
 * (thresholds.ts). Never throws: when the table cannot be read, or a row is
 * missing or invalid, that family keeps the code defaults, with a warning in
 * the log and Sentry.
 */
export async function loadMonitorThresholds(): Promise<ResolvedMonitorThresholds> {
  let rows: MonitorSettingRow[] = [];
  let readError: string | null = null;
  try {
    rows = await loadMonitorSettingRows();
  } catch (err) {
    readError = errorMessage(err);
  }
  const resolved = resolveMonitorThresholds(rows, { readError });
  reportFallbacks(resolved);
  return resolved;
}

/**
 * Save one family (already validated with its schema in settings.ts), with
 * who saved it and when. Returns the stored row. Throws on a database error.
 */
export async function saveMonitorSetting<K extends MonitorSettingKey>(
  key: K,
  value: MonitorThresholds[K],
  updatedBy: string | null,
): Promise<MonitorSettingRow> {
  const { data, error } = await db
    .from('monitor_settings')
    .upsert({ key, value, updated_at: new Date().toISOString(), updated_by: updatedBy }, { onConflict: 'key' })
    .select(COLUMNS)
    .single();
  if (error) throw error;
  return data as MonitorSettingRow;
}
