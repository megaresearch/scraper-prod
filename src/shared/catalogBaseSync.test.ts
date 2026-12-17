import { describe, expect, it, vi } from 'vitest';

vi.mock('./db.js', () => ({ db: {} }));

const { planCatalogBaseSync, MAX_REMOVALS_PER_SYNC } = await import('./catalogBaseSync.js');

describe('planCatalogBaseSync', () => {
  it('adds the EANs new in the listing and removes the ones taken out', () => {
    const plan = planCatalogBaseSync(['1', '2', '4'], ['1', '2', '3']);
    expect(plan).toEqual({ toInsert: ['4'], toDelete: ['3'], deletesHeld: false });
  });

  it('does nothing when the table already matches', () => {
    expect(planCatalogBaseSync(['1', '2'], ['2', '1'])).toEqual({
      toInsert: [],
      toDelete: [],
      deletesHeld: false,
    });
  });

  it('holds back the removals when too many go at once, and still inserts', () => {
    const table = Array.from({ length: MAX_REMOVALS_PER_SYNC + 5 }, (_, i) => String(i));
    const plan = planCatalogBaseSync(['new'], table);
    expect(plan.deletesHeld).toBe(true);
    expect(plan.toDelete).toEqual([]);
    expect(plan.toInsert).toEqual(['new']);
  });

  it('allows exactly the limit', () => {
    const table = Array.from({ length: MAX_REMOVALS_PER_SYNC }, (_, i) => String(i));
    const plan = planCatalogBaseSync([], table);
    expect(plan.deletesHeld).toBe(false);
    expect(plan.toDelete).toHaveLength(MAX_REMOVALS_PER_SYNC);
  });
});
