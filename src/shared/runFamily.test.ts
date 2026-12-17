/**
 * The day's run and its recoveries at any depth (a recovery of a recovery
 * included), and the UTC day markers are stamped on.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = await vi.hoisted(async () => (await import('./testing/fakeDb.js')).createFakeDb());
vi.mock('./db.js', () => fake.module);

const {
  isWithinDay,
  loadRecoveryDescendants,
  loadRunFamily,
  markerTimestamp,
  resolveRootRun,
  sourceRunIdOf,
  utcDayOf,
} = await import('./runFamily.js');

function run(id: string, startedAt: string, sourceRunId?: string, review = 'pending_review') {
  return {
    id,
    started_at: startedAt,
    status: 'completed',
    review_status: review,
    metadata: sourceRunId ? { recovery: true, source_run_id: sourceRunId } : { by_supermarket: {} },
  };
}

// The 24/11 shape from the local copy of the dump: the day's run, two direct
// recoveries, one of them retried twice in a chain, and one more retry of the
// day's run.
const RUNS = [
  run('root', '2026-11-24T09:00:00.000Z', undefined, 'published'),
  run('a', '2026-11-24T13:21:00.000Z', 'root', 'published'),
  run('b', '2026-11-24T13:24:00.000Z', 'root', 'published'),
  run('a1', '2026-11-24T16:55:00.000Z', 'a'),
  run('a2', '2026-11-24T17:33:00.000Z', 'a1'),
  run('c', '2026-11-24T20:38:00.000Z', 'root'),
  run('other-day', '2026-11-25T09:00:00.000Z', undefined, 'published'),
];

beforeEach(() => {
  fake.reset({ scrape_runs: RUNS });
});

describe('utc days', () => {
  it('takes the UTC calendar day of a timestamp', () => {
    expect(utcDayOf('2026-11-24T23:59:59.999Z')).toEqual({
      date: '2026-11-24',
      start: '2026-11-24T00:00:00.000Z',
      end: '2026-11-25T00:00:00.000Z',
    });
    expect(utcDayOf('2026-11-24T21:30:00-03:00').date).toBe('2026-11-25');
  });

  it('bounds a day half-open', () => {
    const day = utcDayOf('2026-11-24T09:00:00.000Z');
    expect(isWithinDay('2026-11-24T00:00:00.000Z', day)).toBe(true);
    expect(isWithinDay('2026-11-24T23:59:59.999Z', day)).toBe(true);
    expect(isWithinDay('2026-11-25T00:00:00.000Z', day)).toBe(false);
  });
});

describe('markerTimestamp', () => {
  const day = utcDayOf('2026-11-21T09:00:00.000Z');

  it('keeps the real time on the same day', () => {
    expect(markerTimestamp(day, new Date('2026-11-21T15:00:00.000Z'))).toBe('2026-11-21T15:00:00.000Z');
  });

  it('stamps a later flag on the last millisecond of its day, not on the day it was made', () => {
    expect(markerTimestamp(day, new Date('2026-11-24T13:00:00.000Z'))).toBe('2026-11-21T23:59:59.999Z');
  });

  it('never stamps before the day starts', () => {
    expect(markerTimestamp(day, new Date('2026-11-20T23:00:00.000Z'))).toBe('2026-11-21T00:00:00.000Z');
  });
});

describe('sourceRunIdOf', () => {
  it('reads the parent of a recovery and nothing else', () => {
    expect(sourceRunIdOf({ source_run_id: 'x' })).toBe('x');
    expect(sourceRunIdOf({ source_run_id: '' })).toBeNull();
    expect(sourceRunIdOf({ recovery: true })).toBeNull();
    expect(sourceRunIdOf(null)).toBeNull();
  });
});

describe('resolveRootRun', () => {
  it('walks a recovery of a recovery up to the day', async () => {
    expect((await resolveRootRun('a2'))?.id).toBe('root');
    expect((await resolveRootRun('c'))?.id).toBe('root');
    expect((await resolveRootRun('root'))?.id).toBe('root');
  });

  it('stops at the last run found when a parent is gone', async () => {
    fake.tables.scrape_runs!.push(run('orphan', '2026-11-24T18:00:00.000Z', 'deleted'));
    expect((await resolveRootRun('orphan'))?.id).toBe('orphan');
  });

  it('survives a cycle', async () => {
    fake.tables.scrape_runs!.push(
      run('x', '2026-11-24T18:00:00.000Z', 'y'),
      run('y', '2026-11-24T18:10:00.000Z', 'x'),
    );
    expect(['x', 'y']).toContain((await resolveRootRun('x'))?.id);
  });

  it('is null for a run that does not exist', async () => {
    expect(await resolveRootRun('nope')).toBeNull();
  });
});

describe('loadRunFamily', () => {
  it('finds every recovery under the day, at any depth, oldest first', async () => {
    expect((await loadRecoveryDescendants('root')).map((r) => r.id)).toEqual(['a', 'b', 'a1', 'a2', 'c']);
  });

  it('gives the same family from any of its runs', async () => {
    const fromLeaf = await loadRunFamily('a2');
    const fromRoot = await loadRunFamily('root');
    expect(fromLeaf?.runIds).toEqual(['root', 'a', 'b', 'a1', 'a2', 'c']);
    expect(fromLeaf?.runIds).toEqual(fromRoot?.runIds);
    expect(fromLeaf?.day.date).toBe('2026-11-24');
  });

  it('leaves other days out', async () => {
    expect((await loadRunFamily('other-day'))?.runIds).toEqual(['other-day']);
  });
});
