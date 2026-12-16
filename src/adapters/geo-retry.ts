/**
 * Generic location-fallback runner shared by location-sensitive adapters.
 *
 * Implements the "prefer-default" price policy:
 *
 *   1. Try the DEFAULT zone (no region) first.
 *   2. If it yields an in-stock price -> return it. This is the common path and
 *      costs zero extra requests.
 *   3. Otherwise (the default threw product_not_found / price_missing, OR came
 *      back out-of-stock) iterate the zone list. The first zone that returns an
 *      in-stock price wins and is tagged via `result.zoneUsed`.
 *   4. If no zone yields stock:
 *        - return the default's result when the default listed the product
 *          (it was merely out of stock), so it reads as out of stock, OR
 *        - rethrow `product_not_found` (the default's error as the cause) when
 *          the default didn't find the product and no zone did either, OR
 *        - throw `region_unavailable` when the product exists somewhere (the
 *          default listed it without a price, or a zone listed it) but no
 *          zone has an in-stock offer.
 *
 *      A zone that could not be checked (its region lookup failed, the site
 *      rate-limited us, ...) proves nothing either way. The final error message
 *      counts each kind of zone outcome so a sweep that never ran is visible.
 *
 * So another zone's price is only ever adopted when the default zone had no
 * in-stock offer — which matches the operator's chosen policy.
 *
 * The runner is mechanism-agnostic: each adapter supplies an `attempt(zone)`
 * that knows how to apply that site's notion of a zone (VTEX regionId, a
 * sucursal cookie, a query param, ...). Adapters with no zone mechanism simply
 * never call this and scrape normally.
 */

import { ScrapeError } from '../shared/errors.js';
import type { Logger } from '../shared/logger.js';
import type { ScrapeResult } from './types.js';
import { loadGeoRetryConfig, type Zone } from './zones.js';

export interface GeoFallbackParams {
  logger: Logger;
  /** The `supermarkets.config` blob (for geoRetry / zones overrides). */
  config: Record<string, unknown> | undefined;
  /**
   * Perform one scrape attempt. `zone` is `null` for the default attempt and a
   * `Zone` for each fallback. Should throw a `ScrapeError` on hard failures
   * (product_not_found, price_missing, ...) exactly like a normal scrape would.
   * A zone that could not be checked (no region for its postal code, a failed
   * lookup) must not throw `product_not_found`: that reads as "not sold here".
   */
  attempt: (zone: Zone | null) => Promise<ScrapeResult>;
}

/** A result is "usable" only when it has a real, in-stock price. */
function isUsable(r: ScrapeResult): boolean {
  return r.inStock === true && Number.isFinite(r.price) && r.price > 0;
}

/**
 * Whether a default-zone error justifies sweeping other zones. Only "the
 * product/offer wasn't here" errors do; network/rate-limit/etc. are left to the
 * worker's normal retry policy and rethrown immediately.
 */
function isZoneRetryable(err: unknown): boolean {
  return (
    err instanceof ScrapeError &&
    (err.type === 'product_not_found' || err.type === 'price_missing')
  );
}

/** What one fallback zone said about the product. */
type ZoneOutcome = 'not_found' | 'listed' | 'unchecked';

function zoneOutcomeOf(err: unknown): ZoneOutcome {
  if (!(err instanceof ScrapeError)) return 'unchecked';
  if (err.type === 'product_not_found') return 'not_found';
  if (err.type === 'price_missing') return 'listed';
  return 'unchecked';
}

/** "10 fallback zones: 2 not found, 8 unchecked (rate_limited x8)". */
function describeSweep(
  zoneCount: number,
  counts: Record<ZoneOutcome, number>,
  uncheckedTypes: Map<string, number>,
): string {
  const parts: string[] = [];
  if (counts.listed > 0) parts.push(`${counts.listed} listed with no in-stock price`);
  if (counts.not_found > 0) parts.push(`${counts.not_found} not found`);
  if (counts.unchecked > 0) {
    const why = [...uncheckedTypes].map(([type, n]) => `${type} x${n}`).join(', ');
    parts.push(`${counts.unchecked} unchecked (${why})`);
  }
  return `${zoneCount} fallback zones` + (parts.length > 0 ? `: ${parts.join(', ')}` : '');
}

/**
 * Run a scrape with location fallback. See the file header for the policy.
 */
export async function runWithGeoFallback(
  params: GeoFallbackParams,
): Promise<ScrapeResult> {
  const { logger, config, attempt } = params;
  const geo = loadGeoRetryConfig(config);

  // --- 1. Default zone -----------------------------------------------------
  let defaultResult: ScrapeResult | undefined;
  let defaultError: ScrapeError | undefined;
  try {
    defaultResult = await attempt(null);
    if (!geo.enabled || isUsable(defaultResult)) return defaultResult;
  } catch (err) {
    // If geo-retry is off, or this isn't a "no offer here" error, the worker's
    // own retry policy should handle it — rethrow unchanged.
    if (!geo.enabled || !isZoneRetryable(err)) throw err;
    defaultError = err as ScrapeError;
  }

  // --- 2. Sweep other zones ------------------------------------------------
  const zones = geo.zones.slice(0, geo.maxZonesToTry);
  logger.info(
    {
      zones: zones.map((z) => z.id),
      reason: defaultError ? 'default_threw' : 'default_out_of_stock',
    },
    'geo-fallback: default zone has no in-stock price, sweeping zones',
  );

  const counts: Record<ZoneOutcome, number> = { not_found: 0, listed: 0, unchecked: 0 };
  const uncheckedTypes = new Map<string, number>();
  for (const zone of zones) {
    try {
      const r = await attempt(zone);
      if (isUsable(r)) {
        r.zoneUsed = zone.id;
        logger.info(
          { zone: zone.id, price: r.price },
          'geo-fallback: found in-stock price in fallback zone',
        );
        return r;
      }
      counts.listed++;
      logger.debug({ zone: zone.id }, 'geo-fallback: zone returned no in-stock price');
    } catch (err) {
      const outcome = zoneOutcomeOf(err);
      counts[outcome]++;
      if (outcome === 'unchecked') {
        const type = err instanceof ScrapeError ? err.type : 'error';
        uncheckedTypes.set(type, (uncheckedTypes.get(type) ?? 0) + 1);
      }
      logger.debug(
        { zone: zone.id, outcome, err: (err as Error).message },
        'geo-fallback: zone attempt failed',
      );
    }
  }

  // --- 3. Nothing in stock anywhere ---------------------------------------
  if (defaultResult) {
    // The default zone listed the product (just out of stock). Keep it so it
    // reads as out of stock rather than going blank.
    logger.info(
      { zonesTried: zones.length },
      'geo-fallback: no zone had stock, keeping default-zone result (out of stock)',
    );
    return defaultResult;
  }

  const sweep = describeSweep(zones.length, counts, uncheckedTypes);
  // Nothing listed the product: neither the default nor any zone that could be
  // checked. It is missing, not unavailable.
  if (defaultError!.type === 'product_not_found' && counts.listed === 0) {
    throw new ScrapeError(
      'product_not_found',
      `${defaultError!.message} (also checked ${sweep})`,
      {
        cause: defaultError,
        ...(defaultError!.httpStatus !== undefined ? { httpStatus: defaultError!.httpStatus } : {}),
      },
    );
  }

  // The product exists (the default or a zone listed it) but no zone sells it.
  throw new ScrapeError(
    'region_unavailable',
    `Product listed but not available in the default zone or any of ${sweep} ` +
      `(default error: ${defaultError!.message})`,
    { cause: defaultError },
  );
}
