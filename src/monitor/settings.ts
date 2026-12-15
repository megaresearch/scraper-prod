/**
 * Monitoring settings: the thresholds that live in the database
 * (`monitor_settings`, migration 046) instead of only in thresholds.ts.
 *
 * One row per family of {@link MonitorThresholds}: the key is the family's
 * name (`prices` = `MONITOR_THRESHOLDS.prices`) and the value its object,
 * merged over the code defaults (a field missing from the row keeps its
 * default). Only the price rules are editable today, from the panel
 * (GET/PUT /v1/monitor/settings). Making another family editable is one more
 * entry in {@link MONITOR_SETTING_SCHEMAS} and {@link MONITOR_SETTING_LIMITS}.
 *
 * {@link resolveMonitorThresholds} turns the rows into the thresholds a pass
 * (or the price history) uses. A missing row, or one that fails its schema,
 * leaves the code defaults of its family and says why; the loader
 * (settingsStore.ts) logs that and reports it to Sentry.
 *
 * PURE module: no database, no network, no clock.
 */

import { z } from 'zod';
import type { PriceRuleOptions } from '../shared/priceRules.js';
import { MONITOR_THRESHOLDS, type MonitorThresholds } from './thresholds.js';

/** Families of thresholds editable from the panel. */
export type MonitorSettingKey = 'prices';

export const MONITOR_SETTING_KEYS: readonly MonitorSettingKey[] = ['prices'];

export function isMonitorSettingKey(key: string): key is MonitorSettingKey {
  return (MONITOR_SETTING_KEYS as readonly string[]).includes(key);
}

/** Range of one number, as the API validates it and the panel shows it. */
export interface NumberLimit {
  min: number;
  max: number;
  /** Whole numbers only. */
  integer: boolean;
  /** `min` itself is not allowed (the value must be above it). */
  min_exclusive: boolean;
}

const PERCENT: NumberLimit = { min: 0, max: 100, integer: false, min_exclusive: true };

/** Ranges of the price thresholds: percentages above 0 and up to 100; 1 to 10 chains. */
export const PRICE_THRESHOLD_LIMITS: Readonly<Record<keyof PriceRuleOptions, NumberLimit>> = Object.freeze({
  jumpPct: PERCENT,
  dropPct: PERCENT,
  peerDeviationPct: PERCENT,
  minPeers: { min: 1, max: 10, integer: true, min_exclusive: false },
});

function limited(limit: NumberLimit): z.ZodNumber {
  let n = z.number();
  if (limit.integer) n = n.int();
  n = limit.min_exclusive ? n.gt(limit.min) : n.min(limit.min);
  return n.max(limit.max);
}

/** The price thresholds, every field, nothing else. What PUT /v1/monitor/settings/prices takes. */
export const PriceThresholdsSchema = z.strictObject({
  jumpPct: limited(PRICE_THRESHOLD_LIMITS.jumpPct),
  dropPct: limited(PRICE_THRESHOLD_LIMITS.dropPct),
  peerDeviationPct: limited(PRICE_THRESHOLD_LIMITS.peerDeviationPct),
  minPeers: limited(PRICE_THRESHOLD_LIMITS.minPeers),
});

/** The full value of each editable family. */
export const MONITOR_SETTING_SCHEMAS: { readonly [K in MonitorSettingKey]: z.ZodType<MonitorThresholds[K]> } = {
  prices: PriceThresholdsSchema,
};

export const MONITOR_SETTING_LIMITS: {
  readonly [K in MonitorSettingKey]: Readonly<Record<keyof MonitorThresholds[K], NumberLimit>>;
} = {
  prices: PRICE_THRESHOLD_LIMITS,
};

/** A row of `monitor_settings`, as PostgREST returns it. */
export interface MonitorSettingRow {
  key: string;
  value: unknown;
  updated_at: string | null;
  updated_by: string | null;
}

/**
 * Why a family uses the code defaults:
 *   missing     no row for it
 *   invalid     the row does not pass the schema (detail: the fields)
 *   unreadable  the table could not be read (detail: the error)
 */
export interface MonitorSettingProblem {
  code: 'missing' | 'invalid' | 'unreadable';
  detail: string;
}

export interface ResolvedMonitorSetting<K extends MonitorSettingKey = MonitorSettingKey> {
  key: K;
  /** What the rules use: the row over the code defaults, or the defaults alone. */
  value: MonitorThresholds[K];
  /** The code defaults (thresholds.ts), the values the table was seeded with. */
  defaults: MonitorThresholds[K];
  /** 'db': the row's values; 'default': the code defaults, see `problem`. */
  source: 'db' | 'default';
  problem: MonitorSettingProblem | null;
  /** Of the row, when there is one (even an invalid one). */
  updatedAt: string | null;
  /** API key name of whoever saved the row last; null for the seed. */
  updatedBy: string | null;
}

export interface ResolvedMonitorThresholds {
  /** Every threshold a pass uses: thresholds.ts with the database families over it. */
  thresholds: MonitorThresholds;
  settings: { [K in MonitorSettingKey]: ResolvedMonitorSetting<K> };
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((i) => `${i.path.length > 0 ? i.path.join('.') : 'value'}: ${i.message}`)
    .join('; ');
}

function resolveOne<K extends MonitorSettingKey>(
  key: K,
  rows: readonly MonitorSettingRow[],
  base: MonitorThresholds,
  readError: string | null,
): ResolvedMonitorSetting<K> {
  const defaults = base[key];
  const fallback = (problem: MonitorSettingProblem, row?: MonitorSettingRow): ResolvedMonitorSetting<K> => ({
    key,
    value: defaults,
    defaults,
    source: 'default',
    problem,
    updatedAt: row?.updated_at ?? null,
    updatedBy: row?.updated_by ?? null,
  });
  if (readError !== null) return fallback({ code: 'unreadable', detail: readError });

  const row = rows.find((r) => r.key === key);
  if (!row) return fallback({ code: 'missing', detail: `no row "${key}" in monitor_settings` });
  if (row.value === null || typeof row.value !== 'object' || Array.isArray(row.value)) {
    return fallback({ code: 'invalid', detail: 'value: expected an object' }, row);
  }
  const parsed = MONITOR_SETTING_SCHEMAS[key].safeParse({ ...defaults, ...(row.value as object) });
  if (!parsed.success) return fallback({ code: 'invalid', detail: describeIssues(parsed.error) }, row);
  return {
    key,
    // Spread over the defaults so the fields keep the code's order: the rules
    // version hashes this object, and the seed must hash as the defaults do.
    value: { ...defaults, ...parsed.data },
    defaults,
    source: 'db',
    problem: null,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  };
}

/**
 * The thresholds of a pass: `base` (the code defaults) with each editable
 * family taken from its row when the row is there and valid. Rows of keys
 * not editable here are ignored. With `readError`, the table could not be
 * read and every family keeps its defaults.
 */
export function resolveMonitorThresholds(
  rows: readonly MonitorSettingRow[],
  opts: { base?: MonitorThresholds; readError?: string | null } = {},
): ResolvedMonitorThresholds {
  const base = opts.base ?? MONITOR_THRESHOLDS;
  const readError = opts.readError ?? null;
  const prices = resolveOne('prices', rows, base, readError);
  return {
    thresholds: { ...base, prices: prices.value },
    settings: { prices },
  };
}
