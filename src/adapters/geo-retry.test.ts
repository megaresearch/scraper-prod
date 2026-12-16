/**
 * Unit tests for the location-fallback runner.
 *
 * These exercise the "price from the default zone, other zones only to classify"
 * policy without any network access by passing a fake `attempt` that
 * returns/throws per zone.
 */

import { describe, it, expect, vi } from 'vitest';
import { runWithGeoFallback } from './geo-retry.js';
import { ScrapeError } from '../shared/errors.js';
import type { Logger } from '../shared/logger.js';
import type { ScrapeResult } from './types.js';
import type { Zone } from './zones.js';

/** No-op logger stub good enough for the runner (only info/debug are used). */
const log = {
  info: () => undefined,
  debug: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => log,
} as unknown as Logger;

/** Build a minimal in-stock ScrapeResult. */
function ok(price: number): ScrapeResult {
  return { price, inStock: true, currency: 'ARS', tierUsed: 'api' };
}

/** Build a minimal out-of-stock ScrapeResult (has a price, just not available). */
function oos(price: number): ScrapeResult {
  return { price, inStock: false, currency: 'ARS', tierUsed: 'api' };
}

describe('runWithGeoFallback', () => {
  it('returns the default-zone result without sweeping when it is in stock', async () => {
    const attempt = vi.fn(async (_zone: Zone | null) => ok(100));
    const res = await runWithGeoFallback({ logger: log, config: undefined, attempt });

    expect(res.price).toBe(100);
    expect(res.zoneUsed).toBeUndefined();
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(attempt).toHaveBeenCalledWith(null);
  });

  it('keeps the default out-of-stock result and never takes another zone\'s price', async () => {
    const attempt = vi.fn(async (zone: Zone | null) => {
      if (zone === null) return oos(100); // default: listed but out of stock
      return ok(120); // another zone has stock: its price must not be used
    });

    const res = await runWithGeoFallback({ logger: log, config: undefined, attempt });

    expect(res.inStock).toBe(false);
    expect(res.price).toBe(100);
    expect(res.zoneUsed).toBeUndefined();
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('is region_unavailable, not another zone\'s price, when only a zone sells it', async () => {
    const attempt = vi.fn(async (zone: Zone | null) => {
      if (zone === null) throw new ScrapeError('product_not_found', 'not here');
      if (zone.id === 'gba-oeste') return ok(80);
      throw new ScrapeError('product_not_found', 'not in this zone');
    });

    const err = await runWithGeoFallback({ logger: log, config: undefined, attempt }).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ type: 'region_unavailable' });
    // stops at the first zone that lists it: default + caba + gba-oeste
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it('rethrows price_missing from the default without sweeping', async () => {
    const attempt = vi.fn(async (zone: Zone | null) => {
      if (zone === null) throw new ScrapeError('price_missing', 'no price');
      return ok(90);
    });

    await expect(
      runWithGeoFallback({ logger: log, config: undefined, attempt }),
    ).rejects.toMatchObject({ type: 'price_missing' });
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('rethrows product_not_found, with the default error as cause, when no zone finds it', async () => {
    const original = new ScrapeError('product_not_found', 'catalog returned empty result');
    const attempt = vi.fn(async (zone: Zone | null) => {
      if (zone === null) throw original;
      throw new ScrapeError('product_not_found', 'not in this zone');
    });

    const err = await runWithGeoFallback({ logger: log, config: undefined, attempt }).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ type: 'product_not_found' });
    expect((err as Error).cause).toBe(original);
    expect((err as Error).message).toContain('catalog returned empty result');
    expect((err as Error).message).toContain('10 not found');
  });

  it('is product_not_found when the zones could not be checked at all', async () => {
    const attempt = vi.fn(async (zone: Zone | null) => {
      if (zone === null) throw new ScrapeError('product_not_found', 'empty');
      throw new ScrapeError('rate_limited', 'regions lookup 429');
    });

    const err = await runWithGeoFallback({
      logger: log,
      config: { geoRetry: { maxZonesToTry: 3 } },
      attempt,
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'product_not_found' });
    expect((err as Error).message).toContain('3 fallback zones: 3 unchecked (rate_limited x3)');
  });

  it('is region_unavailable when the default misses it but a zone lists it out of stock', async () => {
    const attempt = vi.fn(async (zone: Zone | null) => {
      if (zone === null) throw new ScrapeError('product_not_found', 'empty');
      if (zone.id === 'cordoba') return oos(0);
      throw new ScrapeError('product_not_found', 'not in this zone');
    });

    const err = await runWithGeoFallback({ logger: log, config: undefined, attempt }).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ type: 'region_unavailable' });
    expect((err as Error).message).toContain('1 listed');
  });

  it('is region_unavailable when a zone lists it without a price', async () => {
    const attempt = vi.fn(async (zone: Zone | null) => {
      if (zone === null) throw new ScrapeError('product_not_found', 'empty');
      if (zone.id === 'caba') throw new ScrapeError('price_missing', 'no price');
      throw new ScrapeError('network_error', 'reset');
    });

    await expect(
      runWithGeoFallback({ logger: log, config: undefined, attempt }),
    ).rejects.toMatchObject({ type: 'region_unavailable' });
  });

  it('rethrows non-zone errors (e.g. network) without sweeping', async () => {
    const attempt = vi.fn(async (_zone: Zone | null) => {
      throw new ScrapeError('network_timeout', 'timeout');
    });

    await expect(
      runWithGeoFallback({ logger: log, config: undefined, attempt }),
    ).rejects.toMatchObject({ type: 'network_timeout' });
    expect(attempt).toHaveBeenCalledTimes(1); // default only, no zone sweep
  });

  it('does not sweep when geoRetry is disabled in config', async () => {
    const attempt = vi.fn(async (_zone: Zone | null) => {
      throw new ScrapeError('product_not_found', 'empty');
    });
    await expect(
      runWithGeoFallback({
        logger: log,
        config: { geoRetry: { enabled: false } },
        attempt,
      }),
    ).rejects.toMatchObject({ type: 'product_not_found' });
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('caps the sweep at maxZonesToTry', async () => {
    const attempt = vi.fn(async (_zone: Zone | null) => {
      throw new ScrapeError('product_not_found', 'empty');
    });
    await runWithGeoFallback({
      logger: log,
      config: { geoRetry: { maxZonesToTry: 2 } },
      attempt,
    }).catch(() => undefined);

    // 1 default + 2 zones = 3 total attempts.
    expect(attempt).toHaveBeenCalledTimes(3);
  });
});
