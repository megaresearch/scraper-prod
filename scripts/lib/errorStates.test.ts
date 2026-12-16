/**
 * Which stored rows scripts/fix-error-states.ts corrects, and its arguments.
 */

import { describe, expect, it } from 'vitest';
import {
  countBy,
  isFalsePublishMarker,
  isFlagOverNetworkFailure,
  isNetworkOrBlock,
  isWithinBounds,
  pageWasRead,
  parseActions,
  parseDayBounds,
  redatedMarkerAt,
} from './errorStates.js';

describe('redatedMarkerAt', () => {
  const saturday = {
    date: '2026-12-05',
    start: '2026-12-05T00:00:00.000Z',
    end: '2026-12-06T00:00:00.000Z',
  };

  it('leaves a marker that already sits in its run\'s day', () => {
    expect(redatedMarkerAt('2026-12-05T22:10:00.000Z', saturday)).toBeNull();
  });

  it('moves a Monday mark of a Saturday run to the last instant of Saturday', () => {
    expect(redatedMarkerAt('2026-12-07T13:30:00.000Z', saturday)).toBe('2026-12-05T23:59:59.999Z');
  });

  it('moves a mark dated before its run\'s day to the start of the day', () => {
    expect(redatedMarkerAt('2026-12-04T23:00:00.000Z', saturday)).toBe('2026-12-05T00:00:00.000Z');
  });
});

describe('isFalsePublishMarker (b)', () => {
  const marker = (status: string) => ({ status, source: 'publish_reconcile' });

  it('takes a client status written over a load failure', () => {
    expect(isFalsePublishMarker(marker('out_of_stock'), 'rate_limited')).toBe(true);
    expect(isFalsePublishMarker(marker('out_of_stock'), 'selector_failed')).toBe(true);
    expect(isFalsePublishMarker(marker('delisted'), 'network_error')).toBe(true);
    expect(isFalsePublishMarker(marker('out_of_stock'), null)).toBe(true);
  });

  it('keeps one over a content error, an internal marker or an operator flag', () => {
    expect(isFalsePublishMarker(marker('out_of_stock'), 'region_unavailable')).toBe(false);
    expect(isFalsePublishMarker(marker('not_found'), 'product_not_found')).toBe(false);
    expect(isFalsePublishMarker(marker('scrape_failed'), 'rate_limited')).toBe(false);
    expect(isFalsePublishMarker({ status: 'out_of_stock', source: 'operator_flag' }, 'rate_limited')).toBe(false);
  });
});

describe('isFlagOverNetworkFailure (c)', () => {
  const flag = { status: 'not_found', source: 'operator_flag' };

  it('takes a "No encontrado" that rests only on network failures or blocks', () => {
    expect(isFlagOverNetworkFailure(flag, 'rate_limited', ['rate_limited', 'network_error'])).toBe(true);
    expect(isFlagOverNetworkFailure(flag, 'site_server_error', ['site_server_error'])).toBe(true);
  });

  it('keeps one a page read backs: a 404 of the day, or an empty page (Super Mami)', () => {
    expect(isFlagOverNetworkFailure(flag, 'network_error', ['network_error', 'product_not_found'])).toBe(false);
    expect(isFlagOverNetworkFailure(flag, 'rate_limited', ['selector_failed', 'rate_limited'])).toBe(false);
  });

  it('keeps flags over selector_failed, content errors and other statuses', () => {
    expect(isFlagOverNetworkFailure(flag, 'selector_failed', ['selector_failed'])).toBe(false);
    expect(isFlagOverNetworkFailure(flag, 'product_not_found', [])).toBe(false);
    expect(isFlagOverNetworkFailure({ ...flag, status: 'out_of_stock' }, 'rate_limited', [])).toBe(false);
    expect(isFlagOverNetworkFailure({ ...flag, source: 'publish_reconcile' }, 'rate_limited', [])).toBe(false);
  });

  it('knows its lists', () => {
    for (const t of ['network_error', 'network_timeout', 'rate_limited', 'auth_required', 'site_server_error']) {
      expect(isNetworkOrBlock(t)).toBe(true);
    }
    expect(isNetworkOrBlock('selector_failed')).toBe(false);
    expect(pageWasRead('selector_failed')).toBe(true);
    expect(pageWasRead('region_unavailable')).toBe(true);
    expect(pageWasRead('parse_failed')).toBe(false);
  });
});

describe('arguments', () => {
  it('picks actions, all by default', () => {
    expect([...parseActions(undefined)]).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect([...parseActions('c, A')].sort()).toEqual(['a', 'c']);
    expect(() => parseActions('a,f')).toThrow(/f/);
  });

  it('bounds UTC days, both inclusive', () => {
    const bounds = parseDayBounds('2026-11-15', '2026-12-14');
    expect(bounds).toEqual({ from: '2026-11-15T00:00:00.000Z', to: '2026-12-15T00:00:00.000Z' });
    expect(isWithinBounds('2026-11-15T00:00:00.000Z', bounds)).toBe(true);
    expect(isWithinBounds('2026-12-14T23:59:59.999Z', bounds)).toBe(true);
    expect(isWithinBounds('2026-12-15T00:00:00.000Z', bounds)).toBe(false);
    expect(isWithinBounds('2026-11-14T23:59:59.999Z', bounds)).toBe(false);
    expect(parseDayBounds(undefined, undefined)).toEqual({});
  });

  it('refuses bad dates', () => {
    expect(() => parseDayBounds('15/11/2026', undefined)).toThrow(/AAAA-MM-DD/);
    expect(() => parseDayBounds('2026-02-30', undefined)).toThrow(/inválida/);
    expect(() => parseDayBounds('2026-12-14', '2026-11-15')).toThrow(/antes/);
  });

  it('counts biggest first', () => {
    expect(Object.entries(countBy(['b', 'a', 'b'], (x) => x))).toEqual([
      ['b', 2],
      ['a', 1],
    ]);
  });
});
