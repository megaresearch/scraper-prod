import { describe, expect, it } from 'vitest';
import { DEFAULT_PRICE_RULE_OPTIONS } from '../shared/priceRules.js';
import { MONITOR_RULES_VERSION, monitorRulesVersion, ruleDescription, ruleMeta } from './rules.js';
import { PriceThresholdsSchema, resolveMonitorThresholds, type MonitorSettingRow } from './settings.js';
import { MONITOR_THRESHOLDS } from './thresholds.js';

/** The row migration 046 seeds. */
const SEED: MonitorSettingRow = {
  key: 'prices',
  value: { jumpPct: 20, dropPct: 10, peerDeviationPct: 50, minPeers: 2 },
  updated_at: '2026-12-15T12:00:00+00:00',
  updated_by: null,
};

function pricesRow(value: unknown, by: string | null = 'panel'): MonitorSettingRow {
  return { key: 'prices', value, updated_at: '2026-12-15T13:00:00+00:00', updated_by: by };
}

describe('resolveMonitorThresholds', () => {
  it('takes the seeded row: same values and same rules version as the code defaults', () => {
    const r = resolveMonitorThresholds([SEED]);
    expect(r.settings.prices).toMatchObject({
      source: 'db',
      problem: null,
      value: DEFAULT_PRICE_RULE_OPTIONS,
      defaults: DEFAULT_PRICE_RULE_OPTIONS,
      updatedBy: null,
    });
    expect(r.thresholds).toEqual(MONITOR_THRESHOLDS);
    expect(monitorRulesVersion(r.thresholds)).toBe(MONITOR_RULES_VERSION);
  });

  it('hashes the same whatever the order of the fields in the row', () => {
    const r = resolveMonitorThresholds([pricesRow({ minPeers: 2, peerDeviationPct: 50, dropPct: 10, jumpPct: 20 })]);
    expect(monitorRulesVersion(r.thresholds)).toBe(MONITOR_RULES_VERSION);
  });

  it('uses the values saved from the panel, and the rules version changes', () => {
    const r = resolveMonitorThresholds([pricesRow({ jumpPct: 25, dropPct: 12.5, peerDeviationPct: 40, minPeers: 3 })]);
    expect(r.settings.prices).toMatchObject({ source: 'db', updatedBy: 'panel' });
    expect(r.thresholds.prices).toEqual({ jumpPct: 25, dropPct: 12.5, peerDeviationPct: 40, minPeers: 3 });
    // Only the price family comes from the database.
    expect({ ...r.thresholds, prices: MONITOR_THRESHOLDS.prices }).toEqual(MONITOR_THRESHOLDS);
    expect(monitorRulesVersion(r.thresholds)).not.toBe(MONITOR_RULES_VERSION);
  });

  it('fills the fields a row leaves out with the code defaults', () => {
    const r = resolveMonitorThresholds([pricesRow({ jumpPct: 30 })]);
    expect(r.settings.prices.source).toBe('db');
    expect(r.thresholds.prices).toEqual({ ...DEFAULT_PRICE_RULE_OPTIONS, jumpPct: 30 });
  });

  it('falls back to the code defaults without a row', () => {
    const r = resolveMonitorThresholds([]);
    expect(r.settings.prices).toMatchObject({
      source: 'default',
      value: DEFAULT_PRICE_RULE_OPTIONS,
      problem: { code: 'missing' },
      updatedAt: null,
    });
    expect(r.thresholds).toEqual(MONITOR_THRESHOLDS);
  });

  it.each([
    ['a zero percentage', { jumpPct: 0 }, 'jumpPct'],
    ['a negative percentage', { dropPct: -5 }, 'dropPct'],
    ['a percentage over 100', { peerDeviationPct: 150 }, 'peerDeviationPct'],
    ['fractional chains', { minPeers: 1.5 }, 'minPeers'],
    ['zero chains', { minPeers: 0 }, 'minPeers'],
    ['more than ten chains', { minPeers: 11 }, 'minPeers'],
    ['a number as text', { jumpPct: '25' }, 'jumpPct'],
    ['an unknown field', { jumpPtc: 25 }, 'jumpPtc'],
  ])('falls back to the code defaults with %s, saying which field', (_label, value, field) => {
    const r = resolveMonitorThresholds([pricesRow(value)]);
    expect(r.settings.prices.source).toBe('default');
    expect(r.settings.prices.problem?.code).toBe('invalid');
    expect(r.settings.prices.problem?.detail).toContain(field);
    expect(r.thresholds.prices).toEqual(DEFAULT_PRICE_RULE_OPTIONS);
    // Still says who saved the bad row.
    expect(r.settings.prices.updatedBy).toBe('panel');
  });

  it('falls back with a value that is not an object', () => {
    for (const value of [null, 20, [20, 10, 50, 2], 'x']) {
      const r = resolveMonitorThresholds([pricesRow(value)]);
      expect(r.settings.prices.problem?.code).toBe('invalid');
      expect(r.thresholds.prices).toEqual(DEFAULT_PRICE_RULE_OPTIONS);
    }
  });

  it('falls back when the table could not be read', () => {
    const r = resolveMonitorThresholds([SEED], { readError: 'relation "monitor_settings" does not exist' });
    expect(r.settings.prices).toMatchObject({ source: 'default', problem: { code: 'unreadable' } });
    expect(r.thresholds).toEqual(MONITOR_THRESHOLDS);
  });

  it('ignores rows of families not editable from the panel', () => {
    const r = resolveMonitorThresholds([SEED, { key: 'missing', value: { windowDays: 99 }, updated_at: null, updated_by: null }]);
    expect(r.thresholds.missing).toEqual(MONITOR_THRESHOLDS.missing);
  });
});

describe('PriceThresholdsSchema (the PUT body)', () => {
  it('takes every field within its range, the edges included', () => {
    expect(PriceThresholdsSchema.safeParse({ jumpPct: 100, dropPct: 0.5, peerDeviationPct: 50, minPeers: 1 }).success).toBe(true);
    expect(PriceThresholdsSchema.safeParse({ jumpPct: 20, dropPct: 10, peerDeviationPct: 50, minPeers: 10 }).success).toBe(true);
  });

  it('wants every field', () => {
    expect(PriceThresholdsSchema.safeParse({ jumpPct: 20, dropPct: 10, peerDeviationPct: 50 }).success).toBe(false);
  });
});

describe('ruleDescription', () => {
  const t = resolveMonitorThresholds([pricesRow({ jumpPct: 25, dropPct: 12.5, peerDeviationPct: 40, minPeers: 3 })]).thresholds;

  it('quotes the code defaults like the static text', () => {
    for (const id of ['regular_jump', 'regular_drop_without_offer', 'far_from_peers']) {
      const meta = ruleMeta(id)!;
      expect(ruleDescription(meta, MONITOR_THRESHOLDS)).toBe(meta.description);
    }
  });

  it('quotes the thresholds in use', () => {
    expect(ruleDescription(ruleMeta('regular_jump')!, t)).toContain('más de un 25 %');
    expect(ruleDescription(ruleMeta('regular_drop_without_offer')!, t)).toContain('más de un 12,5 %');
    const far = ruleDescription(ruleMeta('far_from_peers')!, t);
    expect(far).toContain('a un 40 % o más');
    expect(far).toContain('con al menos tres para comparar');
  });

  it('leaves the other rules as they are', () => {
    const meta = ruleMeta('offer_not_below_regular')!;
    expect(ruleDescription(meta, t)).toBe(meta.description);
  });
});
