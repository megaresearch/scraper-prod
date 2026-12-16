/**
 * Unit tests for the VTEX regionalization helper. Network is mocked via a
 * stubbed global `fetch`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  BROWSER_USER_AGENT,
  clearRegionCache,
  lookupRegion,
  regionLookupError,
  resolveRegionId,
  withRegion,
} from './vtex-region.js';

const BASE = 'https://www.example.com';

beforeEach(() => {
  clearRegionCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('withRegion', () => {
  it('appends regionId to a catalog search URL', () => {
    const url = `${BASE}/api/catalog_system/pub/products/search?fq=productId:1`;
    const out = withRegion(url, 'REG123');
    expect(out).toContain('fq=productId%3A1');
    expect(out).toContain('regionId=REG123');
  });

  it('appends the sales channel when provided', () => {
    const url = `${BASE}/api/catalog_system/pub/products/search?fq=productId:1`;
    const out = withRegion(url, 'REG123', '1');
    expect(out).toContain('regionId=REG123');
    expect(out).toContain('sc=1');
  });
});

describe('resolveRegionId', () => {
  it('returns the first region id from the regions endpoint', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => [{ id: 'REGION_A', sellers: [] }],
    })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);

    const id = await resolveRegionId(BASE, '5000');
    expect(id).toBe('REGION_A');
  });

  it('caches results per (baseUrl, postalCode)', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => [{ id: 'REGION_A' }],
    })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);

    await resolveRegionId(BASE, '5000');
    await resolveRegionId(BASE, '5000');
    expect(fetchMock).toHaveBeenCalledTimes(1); // second call served from cache
  });

  it('returns null on a non-ok response', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      json: async () => [],
    })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);

    const id = await resolveRegionId(BASE, '9999');
    expect(id).toBeNull();
  });

  it('returns null when the request throws', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);

    const id = await resolveRegionId(BASE, '1414');
    expect(id).toBeNull();
  });
});

describe('lookupRegion', () => {
  it('sends a browser User-Agent by default (Carrefour 429s the bot one)', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => [{ id: 'REGION_A' }],
    }));
    vi.stubGlobal('fetch', fetchMock);

    await lookupRegion(BASE, '1414');
    const headers = fetchMock.mock.calls[0]![1]!.headers as Record<string, string>;
    expect(headers['User-Agent']).toBe(BROWSER_USER_AGENT);
    expect(headers['User-Agent']).not.toMatch(/bot/i);
  });

  it('says no_region when the store answers an empty list', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => [] })));
    expect(await lookupRegion(BASE, '9999')).toEqual({ regionId: null, reason: 'no_region' });
  });

  it('says lookup_failed with the status when the endpoint fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })));
      const pending = lookupRegion(BASE, '1414');
      await vi.runAllTimersAsync();
      expect(await pending).toEqual({ regionId: null, reason: 'lookup_failed', httpStatus: 500 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('regionLookupError', () => {
  const zone = { id: 'caba', postalCode: '1414' };

  it('never says product_not_found', () => {
    const cases = [
      { regionId: null, reason: 'no_region' } as const,
      { regionId: null, reason: 'lookup_failed', httpStatus: 429 } as const,
      { regionId: null, reason: 'lookup_failed', httpStatus: 500 } as const,
      { regionId: null, reason: 'lookup_failed', httpStatus: 403 } as const,
      { regionId: null, reason: 'lookup_failed' } as const,
    ];
    expect(cases.map((c) => regionLookupError('Dia', zone, c).type)).toEqual([
      'unknown',
      'rate_limited',
      'site_server_error',
      'unknown',
      'network_error',
    ]);
  });

  it('names the zone and the status', () => {
    const err = regionLookupError('Vea', zone, { regionId: null, reason: 'lookup_failed', httpStatus: 500 });
    expect(err.message).toBe('Vea: the VTEX regions lookup failed for zone caba (CP 1414) (HTTP 500)');
    expect(err.httpStatus).toBe(500);
  });
});
