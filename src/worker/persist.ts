/**
 * Database write helpers for the scraping pipeline.
 *
 * All DB access for scraping flows through here so the worker logic stays
 * focused on orchestration. Each function does ONE thing and returns minimal
 * data needed by the caller.
 */

import { db } from '../shared/db.js';
import type { Logger } from '../shared/logger.js';
import type { ScrapeResult } from '../adapters/types.js';
import type { ClassifiedError } from './classifyError.js';
import { flattenPromotions, withDirectMarkdown } from './promotions.js';
import { loadLastKnownRegular } from '../shared/regularHistory.js';
import { decideWebRegular, isWebSource, pageUnread, webOfferSignal } from '../shared/regularPolicy.js';

// =============================================================================
// Types matching DB rows we read
// =============================================================================

export interface JobInputRow {
  supermarketProduct: {
    id: string;
    supermarketId: string;
    externalId: string;
    externalUrl: string | null;
    productId: string;
  };
  supermarket: {
    id: string;
    name: string;
    baseUrl: string | null;
    rateLimitMs: number;
    concurrency: number;
    config: Record<string, unknown>;
  };
}

// =============================================================================
// Loaders
// =============================================================================

/**
 * Load the supermarket_product + its parent supermarket in one trip.
 * Returns null if either row is missing or the supermarket is inactive.
 */
export async function loadJobInput(
  supermarketProductId: string,
): Promise<JobInputRow | null> {
  const { data, error } = await db
    .from('supermarket_products')
    .select(
      `
      id,
      supermarket_id,
      product_id,
      external_id,
      external_url,
      is_active,
      supermarkets:supermarket_id (
        id,
        name,
        is_active,
        base_url,
        rate_limit_ms,
        concurrency,
        config
      )
    `,
    )
    .eq('id', supermarketProductId)
    .maybeSingle();

  if (error) throw error;
  if (!data || !data.is_active) return null;

  // The Supabase types resolve the joined row as either an object or array
  // depending on inference; defend against both shapes.
  const supermarketRaw = Array.isArray(data.supermarkets)
    ? data.supermarkets[0]
    : data.supermarkets;
  if (!supermarketRaw || !supermarketRaw.is_active) return null;

  return {
    supermarketProduct: {
      id: data.id,
      supermarketId: data.supermarket_id,
      externalId: data.external_id,
      externalUrl: data.external_url,
      productId: data.product_id,
    },
    supermarket: {
      id: supermarketRaw.id,
      name: supermarketRaw.name,
      baseUrl: supermarketRaw.base_url,
      rateLimitMs: supermarketRaw.rate_limit_ms,
      concurrency: supermarketRaw.concurrency,
      config: (supermarketRaw.config as Record<string, unknown>) ?? {},
    },
  };
}

// =============================================================================
// Job lifecycle: start -> success | failure
// =============================================================================

export interface RecordJobStartArgs {
  scrapeRunId: string | null;
  supermarketProductId: string;
  attempt: number;
}

/** Insert a `running` row in job_executions and return its id. */
export async function recordJobStart(
  args: RecordJobStartArgs,
): Promise<string> {
  const { data, error } = await db
    .from('job_executions')
    .insert({
      scrape_run_id: args.scrapeRunId,
      supermarket_product_id: args.supermarketProductId,
      attempt: args.attempt,
      status: 'retrying',          // 'success' or 'failed' set on completion
      started_at: new Date().toISOString(),
    })
    .select('id')
    .single();

  if (error) throw error;
  return data.id as string;
}

export interface RecordJobSuccessArgs {
  jobExecutionId: string;
  scrapeRunId: string | null;
  supermarketProductId: string;
  /** Chain and product of the mapping: needed to look up the last regular (decision 3). */
  supermarketId?: string;
  productId?: string;
  result: ScrapeResult;
  durationMs: number;
  logger?: Logger;
}

/**
 * Mark the job as successful AND insert the corresponding price_snapshots row.
 * Done as two writes (no transaction) — safe because:
 *   - if snapshot insert fails, job_execution is still marked success but no
 *     snapshot exists; the next run will try again. The error is logged.
 */
export async function recordJobSuccess(
  args: RecordJobSuccessArgs,
): Promise<void> {
  const { jobExecutionId, scrapeRunId, supermarketProductId, result, durationMs } = args;
  const finishedAt = new Date().toISOString();

  // A successful scrape can still report the product as NOT purchasable
  // (`inStock === false`). We must NOT persist its price in that case: several
  // sites (notably VTEX/Cencosud — Vea/Jumbo/Disco) return a sentinel/garbage
  // low price for out-of-stock items (e.g. $158.77 for a ~$13 000 product,
  // with IsAvailable=false / AvailableQuantity=0). Persisting that as an `ok`
  // reading poisons the price history and leaks a fake price to the client.
  // Instead we store a gap-free `out_of_stock` marker (no price), exactly like
  // the operator-flagged / publish-reconcile markers. The raw_data is kept so
  // the original site response is still auditable.
  const outOfStock = result.inStock === false;

  // Decision 3, in every chain: when the page shows only the offer (an offer
  // badge without the struck price, or the struck price's page unread), the
  // regular is the last one known in the chain (30 days), or empty. The
  // history is read only when there is such a signal.
  let listPrice = result.listPrice;
  const regularMarks: Record<string, unknown> = {};
  const rawData = result.rawData as Record<string, unknown> | undefined;
  const webPrice = {
    price: result.price,
    listPrice,
    promotions: result.promotions,
    pageUnread: pageUnread(rawData),
  };
  if (
    !outOfStock &&
    args.productId &&
    args.supermarketId &&
    isWebSource(rawData?.source) &&
    webOfferSignal(webPrice) !== null
  ) {
    try {
      const history = await loadLastKnownRegular({
        productId: args.productId,
        supermarketId: args.supermarketId,
      });
      const decision = decideWebRegular({ ...webPrice, history });
      if (decision.kind === 'from_history') {
        listPrice = decision.listPrice;
        regularMarks.regular_from_history = decision.mark;
      } else if (decision.kind === 'missing') {
        regularMarks.regular_missing = true;
      }
    } catch (err) {
      args.logger?.warn({ err }, 'regular history lookup failed; keeping the scraped regular');
    }
  }
  // An offer the adapter saw but doesn't price yet (La Reina, La Genovesa):
  // a mark for the monitoring rule, out of stock or not, never a price.
  if (result.unparsedOffer) regularMarks.unparsed_offer = result.unparsedOffer;
  // A struck price with no product deal is named "Rebaja directa" (F5.6).
  const flatScraped = flattenPromotions(result.promotions, result.price, listPrice, {
    regularMissing: regularMarks.regular_missing === true,
  });
  const flat = isWebSource(rawData?.source)
    ? withDirectMarkdown(flatScraped, result.price, listPrice)
    : flatScraped;

  // 1. price_snapshots row
  const snapshotInsert = db.from('price_snapshots').insert({
    supermarket_product_id: supermarketProductId,
    scrape_run_id: scrapeRunId,
    scraped_at: finishedAt,
    status: outOfStock ? 'out_of_stock' : 'ok',
    price: outOfStock ? null : result.price,
    list_price: outOfStock ? null : (listPrice ?? null),
    unit_price: outOfStock ? null : (result.unitPrice ?? null),
    unit_price_per: outOfStock ? null : (result.unitPricePer ?? null),
    in_stock: result.inStock,
    currency: result.currency,
    tier_used: result.tierUsed,
    promotions: outOfStock ? [] : (result.promotions ?? []),
    // Record which geographic zone produced this snapshot. `zoneUsed` is only
    // set when a location-aware adapter had to fall back from the default zone
    // (see src/adapters/geo-retry.ts); otherwise it's the default zone.
    raw_data: {
      ...(result.rawData ?? {}),
      zoneUsed: result.zoneUsed ?? 'default',
      ...regularMarks,
    },
    offer_price_1: outOfStock ? null : flat.offer_price_1,
    offer_price_2: outOfStock ? null : flat.offer_price_2,
    promotion_1: outOfStock ? null : flat.promotion_1,
    promotion_2: outOfStock ? null : flat.promotion_2,
    unit_discount: outOfStock ? null : flat.unit_discount,
    site_product_name: result.productInfo?.name ?? null,
  });

  // 2. job_executions update
  const jobUpdate = db
    .from('job_executions')
    .update({
      status: 'success',
      tier_used: result.tierUsed,
      duration_ms: durationMs,
      finished_at: finishedAt,
      error_type: null,
      error_message: null,
      error_stack: null,
    })
    .eq('id', jobExecutionId);

  const [snapRes, jobRes] = await Promise.all([snapshotInsert, jobUpdate]);
  if (snapRes.error) {
    // Log the exact numeric values alongside the DB error so constraint
    // violations (e.g. numeric overflow / out-of-range) can be diagnosed
    // immediately without re-running the scrape.
    args.logger?.error(
      {
        err: snapRes.error,
        supermarketProductId,
        numericValues: {
          price: result.price,
          listPrice: result.listPrice ?? null,
          unitPrice: result.unitPrice ?? null,
          offerPrice1: flat.offer_price_1,
          offerPrice2: flat.offer_price_2,
          unitDiscount: flat.unit_discount,
        },
      },
      'failed to insert price_snapshot (job marked success anyway)',
    );
    throw snapRes.error;
  }
  if (jobRes.error) throw jobRes.error;

  // A renamed slug still prices correctly (we scrape by id), but the URL the
  // client clicks is the one stored at ingest. Adapters set canonicalUrl only
  // when that stored URL is stale. A failure here must not drop the snapshot
  // already written — the next scrape will try the heal again.
  if (result.canonicalUrl && isSafeProductUrl(result.canonicalUrl)) {
    const urlUpdate = await db
      .from('supermarket_products')
      .update({ external_url: result.canonicalUrl })
      .eq('id', supermarketProductId);
    if (urlUpdate.error) {
      args.logger?.error(
        { err: urlUpdate.error, canonicalUrl: result.canonicalUrl },
        'failed to update stored product URL',
      );
    } else {
      args.logger?.info({ canonicalUrl: result.canonicalUrl }, 'updated stored product URL');
    }
  }
}

/** Reject anything that isn't a plain https URL before we overwrite external_url. */
function isSafeProductUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.username === '' && u.password === '' && !url.includes(' ');
  } catch {
    return false;
  }
}

export interface RecordJobFailureArgs {
  jobExecutionId: string;
  error: ClassifiedError;
  durationMs: number;
  /** True when this attempt was the last (no more retries scheduled). */
  isFinal: boolean;
}

/** Mark the job as failed (or "retrying" if more attempts will happen). */
export async function recordJobFailure(
  args: RecordJobFailureArgs,
): Promise<void> {
  const { error } = await db
    .from('job_executions')
    .update({
      status: args.isFinal ? 'failed' : 'retrying',
      duration_ms: args.durationMs,
      finished_at: new Date().toISOString(),
      error_type: args.error.type,
      error_message: args.error.message.slice(0, 2000),
      error_stack: args.error.stack?.slice(0, 8000) ?? null,
    })
    .eq('id', args.jobExecutionId);
  if (error) throw error;
}
