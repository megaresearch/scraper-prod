/**
 * Generic location sweep shared by location-sensitive adapters.
 *
 * The price always comes from the DEFAULT zone (no region): the client sees each
 * row with the chain's own province and zone (`supermarkets.provincia/zona` in
 * `client_base`), so a price read in another zone would carry the wrong zone.
 * Other zones are only asked to tell two errors apart:
 *
 *   1. Try the DEFAULT zone. A result (in stock or out of stock) is returned
 *      as is, and so is any error other than `product_not_found`
 *      (`price_missing` already says the product is listed here).
 *   2. If the default threw `product_not_found`, ask the zone list whether the
 *      chain sells the product anywhere. Stop at the first zone that lists it,
 *      with or without stock or price.
 *   3. Then:
 *        - `region_unavailable` when a zone listed it: the chain has it, just
 *          not in our zone (hidden from the client; an operator may flag it);
 *        - `product_not_found` (the default's error as the cause) when no zone
 *          that could be checked listed it.
 *
 *      A zone that could not be checked (its region lookup failed, the site
 *      rate-limited us, ...) proves nothing either way. The final error message
 *      counts each kind of zone outcome so a sweep that never ran is visible.
 *
 * Until 2026-12 the runner adopted another zone's in-stock price. The sweep
 * hardly ever ran (13 rows in the whole history, from Supertop and Josimar),
 * and those prices went out under the default zone, so it now only classifies.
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
  if (counts.listed > 0) parts.push(`${counts.listed} listed`);
  if (counts.not_found > 0) parts.push(`${counts.not_found} not found`);
  if (counts.unchecked > 0) {
    const why = [...uncheckedTypes].map(([type, n]) => `${type} x${n}`).join(', ');
    parts.push(`${counts.unchecked} unchecked (${why})`);
  }
  return `${zoneCount} fallback zones` + (parts.length > 0 ? `: ${parts.join(', ')}` : '');
}

/**
 * Run a scrape in the default zone, sweeping other zones only to classify a
 * `product_not_found`. See the file header for the policy.
 */
export async function runWithGeoFallback(
  params: GeoFallbackParams,
): Promise<ScrapeResult> {
  const { logger, config, attempt } = params;
  const geo = loadGeoRetryConfig(config);

  // --- 1. Default zone: its result, or any error but "not found", stands ----
  let defaultError: ScrapeError;
  try {
    return await attempt(null);
  } catch (err) {
    if (!geo.enabled || !(err instanceof ScrapeError) || err.type !== 'product_not_found') {
      throw err;
    }
    defaultError = err;
  }

  // --- 2. Does the chain list the product in any other zone? ----------------
  const zones = geo.zones.slice(0, geo.maxZonesToTry);
  logger.info(
    { zones: zones.map((z) => z.id) },
    'geo-sweep: default zone does not list the product, asking other zones',
  );

  const counts: Record<ZoneOutcome, number> = { not_found: 0, listed: 0, unchecked: 0 };
  const uncheckedTypes = new Map<string, number>();
  for (const zone of zones) {
    let outcome: ZoneOutcome;
    try {
      await attempt(zone);
      outcome = 'listed';
    } catch (err) {
      outcome = zoneOutcomeOf(err);
      if (outcome === 'unchecked') {
        const type = err instanceof ScrapeError ? err.type : 'error';
        uncheckedTypes.set(type, (uncheckedTypes.get(type) ?? 0) + 1);
      }
      logger.debug(
        { zone: zone.id, outcome, err: (err as Error).message },
        'geo-sweep: zone attempt failed',
      );
    }
    counts[outcome]++;
    if (outcome === 'listed') {
      logger.info({ zone: zone.id }, 'geo-sweep: another zone lists the product');
      break;
    }
  }

  const sweep = describeSweep(zones.length, counts, uncheckedTypes);
  // --- 3. Listed elsewhere: unavailable here. Listed nowhere: not found. ----
  if (counts.listed > 0) {
    throw new ScrapeError(
      'region_unavailable',
      `Product not listed in the default zone but listed in another (${sweep}) ` +
        `(default error: ${defaultError.message})`,
      { cause: defaultError },
    );
  }
  throw new ScrapeError(
    'product_not_found',
    `${defaultError.message} (also checked ${sweep})`,
    {
      cause: defaultError,
      ...(defaultError.httpStatus !== undefined ? { httpStatus: defaultError.httpStatus } : {}),
    },
  );
}
