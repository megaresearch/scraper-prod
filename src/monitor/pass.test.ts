/**
 * When the daily summary goes out (pass.ts): right after the day's main run,
 * once a day, and from the MONITOR_CRON control pass only if it had not gone
 * out. Against an in-memory store and database (no Supabase, no Telegram).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PassRow } from './store.js';

const DAY = '2026-11-20';

interface FakeRun {
  id: string;
  started_at: string;
  status: string;
  review_status: string;
  metadata: Record<string, unknown> | null;
}

const fake = vi.hoisted(() => {
  const state = {
    runs: [] as FakeRun[],
    passes: [] as PassRow[],
  };
  const logger = {
    child: () => logger,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  };

  function from(table: string) {
    const filters: Array<[string, unknown]> = [];
    const rows = () => {
      if (table === 'scrape_runs') {
        return state.runs.filter((r) => filters.every(([c, v]) => String((r as never)[c]) === String(v)));
      }
      if (table === 'supermarkets') return [{ id: 'carrefour', name: 'Carrefour' }];
      return [];
    };
    const q = {
      select: () => q,
      like: () => q,
      in: () => q,
      eq: (c: string, v: unknown) => (filters.push([c, v]), q),
      maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
      then<T>(resolve: (v: { data: unknown[]; error: null }) => T, reject?: (e: unknown) => T) {
        return Promise.resolve({ data: rows(), error: null }).then(resolve, reject);
      },
    };
    return q;
  }

  return { state, logger, db: { from } };
});

const mocks = vi.hoisted(() => ({
  notifyAlert: vi.fn(async (_p: { title: string; body?: string }) => true),
  loadMonitorInput: vi.fn(async () => ({ chains: [] })),
  startPass: vi.fn(),
}));

vi.mock('../shared/env.js', () => ({ env: { MONITOR_ENABLED: true } }));
vi.mock('../shared/db.js', () => ({ db: fake.db }));
vi.mock('../shared/logger.js', () => ({ logger: fake.logger }));
vi.mock('../shared/sentry.js', () => ({ captureError: vi.fn() }));
vi.mock('../alerts/notify.js', () => ({ notifyAlert: mocks.notifyAlert }));
vi.mock('../instore/dates.js', () => ({ todayInBuenosAires: () => DAY }));
vi.mock('./alerts.js', () => ({ syncMonitorAlerts: vi.fn(async () => null) }));
vi.mock('./rules.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./rules.js')>()),
  evaluateRules: () => ({ version: 'test', evaluated: [], skipped: [], errors: [], findings: [] }),
}));
vi.mock('./load.js', () => ({
  loadMonitorInput: mocks.loadMonitorInput,
  loadDayRuns: async (day: string) =>
    fake.state.runs
      .filter((r) => r.started_at.startsWith(day))
      .map((r) => ({
        id: r.id,
        startedAt: r.started_at,
        status: r.status,
        reviewStatus: r.review_status,
        isRecovery: r.metadata?.recovery === true,
      })),
}));
vi.mock('./store.js', async () => {
  const { findSummarySent } = await vi.importActual<typeof import('./store.js')>('./store.js');
  const byId = (id: string) => fake.state.passes.find((p) => p.id === id)!;
  return {
    findSummarySent,
    startPass: mocks.startPass.mockImplementation(
      async (a: { day: string; phase: PassRow['phase']; runId: string | null; rulesVersion: string }) => {
        const id = `pass-${fake.state.passes.length + 1}`;
        fake.state.passes.unshift({
          id,
          day: a.day,
          phase: a.phase,
          scrape_run_id: a.runId,
          rules_version: a.rulesVersion,
          status: 'running',
          error: null,
          stats: {},
          started_at: new Date().toISOString(),
          finished_at: null,
        });
        return id;
      },
    ),
    finishPass: async (id: string, o: { status: 'ok' | 'failed'; error?: string | null; stats?: Record<string, unknown> }) => {
      Object.assign(byId(id), { status: o.status, error: o.error ?? null, stats: o.stats ?? {} });
    },
    storeFindings: async () => ({ opened: [], reopened: 0, refreshed: 0, resolved: [], live: [] }),
    loadLiveFindings: async () => [],
    loadPasses: async (day: string) => fake.state.passes.filter((p) => p.day === day),
    markSummarySent: async (id: string, sent: unknown) => {
      byId(id).stats = { ...byId(id).stats, summary: sent };
    },
  };
});

const { runMonitorAfterRun, runMonitorSummary, isMainRun } = await import('./pass.js');

function run(id: string, metadata: Record<string, unknown> | null, status = 'completed'): FakeRun {
  return { id, started_at: `${DAY}T09:00:00.000Z`, status, review_status: 'pending_review', metadata };
}

const MAIN = run('run-main', { by_supermarket: { carrefour: 10 }, filter_supermarket: null });
const RECOVERY = run('run-recovery', { recovery: true, source: 'auto', source_run_id: 'run-main' });

function summaries(): Array<{ title: string; body: string }> {
  return mocks.notifyAlert.mock.calls.map(([p]) => ({ title: p.title, body: p.body ?? '' }));
}

function sentOn(phase: PassRow['phase']) {
  return fake.state.passes.filter((p) => p.phase === phase && p.stats.summary);
}

beforeEach(() => {
  fake.state.runs = [MAIN, RECOVERY];
  fake.state.passes = [];
  mocks.notifyAlert.mockClear();
  mocks.notifyAlert.mockImplementation(async () => true);
  mocks.loadMonitorInput.mockClear();
  mocks.loadMonitorInput.mockImplementation(async () => ({ chains: [] }));
  mocks.startPass.mockClear();
});

describe('isMainRun', () => {
  it('is the scheduled run, not a recovery nor a run of one chain', () => {
    expect(isMainRun(MAIN.metadata)).toBe(true);
    expect(isMainRun(null)).toBe(true);
    expect(isMainRun(RECOVERY.metadata)).toBe(false);
    expect(isMainRun({ recovery: true, source: 'manual', source_run_id: 'x' })).toBe(false);
    expect(isMainRun({ by_supermarket: { coto: 3 }, filter_supermarket: 'coto' })).toBe(false);
  });
});

describe('daily summary', () => {
  it('goes out right after the main run, and the pass records it', async () => {
    await runMonitorAfterRun('run-main');
    expect(summaries()).toHaveLength(1);
    expect(summaries()[0]!.title).toBe('Monitoreo del 20/11: 0 nuevos, 0 abiertos');
    expect(summaries()[0]!.body).toContain('Corrida del día: cerrada, sin publicar.');
    expect(summaries()[0]!.body).not.toContain('⚠️');
    const [marked] = sentOn('run');
    expect(marked?.scrape_run_id).toBe('run-main');
    expect(marked?.stats.summary).toMatchObject({ trigger: 'run' });
    expect(marked?.stats.found).toBe(0); // the pass's own stats are kept
  });

  it('does not go out again after a recovery or a re-finalization', async () => {
    await runMonitorAfterRun('run-main');
    await runMonitorAfterRun('run-recovery');
    await runMonitorAfterRun('run-main');
    expect(summaries()).toHaveLength(1);
    // The recovery's pass still ran.
    expect(mocks.startPass).toHaveBeenCalledWith(expect.objectContaining({ phase: 'run', runId: 'run-recovery' }));
  });

  it('never goes out after a recovery or a run of one chain, even if not sent yet', async () => {
    fake.state.runs.push(run('run-coto', { by_supermarket: { coto: 3 }, filter_supermarket: 'coto' }));
    await runMonitorAfterRun('run-recovery');
    await runMonitorAfterRun('run-coto');
    expect(summaries()).toHaveLength(0);
    expect(mocks.startPass).toHaveBeenCalledTimes(2);
  });

  it('the control pass sends it when none went out, saying the run did not finish', async () => {
    fake.state.runs = [run('run-main', MAIN.metadata, 'running')];
    await runMonitorSummary();
    expect(summaries()).toHaveLength(1);
    expect(summaries()[0]!.body).toContain('⚠️ La corrida del día no terminó');
    expect(sentOn('summary')[0]?.stats.summary).toMatchObject({ trigger: 'cron' });

    // The run closes later: the day already had its summary.
    fake.state.runs = [MAIN];
    await runMonitorAfterRun('run-main');
    expect(summaries()).toHaveLength(1);
  });

  it('the control pass runs silently when it already went out', async () => {
    await runMonitorAfterRun('run-main');
    await runMonitorSummary();
    expect(summaries()).toHaveLength(1);
    expect(mocks.startPass).toHaveBeenCalledWith(expect.objectContaining({ phase: 'summary' }));
    expect(sentOn('summary')).toHaveLength(0);
  });

  it('the control pass sends it when the send after the run failed', async () => {
    mocks.notifyAlert.mockImplementationOnce(async () => false);
    await runMonitorAfterRun('run-main');
    expect(sentOn('run')).toHaveLength(0);
    await runMonitorSummary();
    expect(summaries()).toHaveLength(2);
    expect(summaries()[1]!.body).toContain('⚠️ El resumen no salió al cerrar la corrida');
    expect(sentOn('summary')).toHaveLength(1);
  });

  it('goes out when the run pass fails, saying so, and never throws', async () => {
    mocks.loadMonitorInput.mockImplementationOnce(async () => {
      throw new Error('statement timeout');
    });
    await expect(runMonitorAfterRun('run-main')).resolves.toBeUndefined();
    expect(summaries()).toHaveLength(1);
    expect(summaries()[0]!.body).toContain('⚠️ La pasada al cerrar la corrida falló: statement timeout');
    // Recorded on the failed pass, found among the day's passes.
    expect(sentOn('run')[0]).toMatchObject({ status: 'failed', scrape_run_id: 'run-main' });

    fake.state.passes = [];
    mocks.notifyAlert.mockImplementation(async () => {
      throw new Error('telegram down');
    });
    await expect(runMonitorAfterRun('run-main')).resolves.toBeUndefined();
    await expect(runMonitorSummary()).resolves.toBeUndefined();
  });

  it('--monitor-now (force) sends it again', async () => {
    await runMonitorAfterRun('run-main');
    await runMonitorSummary({ force: true });
    expect(summaries()).toHaveLength(2);
    expect(summaries()[1]!.body).not.toContain('no salió al cerrar la corrida');
  });
});
