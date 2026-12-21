/**
 * Raw snapshot feed.
 *
 *   GET /v1/snapshots   filterable by supermarket, product, date range
 *
 * This is the lower-level endpoint for any consumer that wants to slice the
 * data themselves (e.g., analytics, ETL). For typical product views, prefer
 * /products/:id/history.
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { db } from '../../shared/db.js';
import { loadLastKnownRegular } from '../../shared/regularHistory.js';
import { loadRunFamily, markerTimestamp } from '../../shared/runFamily.js';
import { ApiError } from '../lib/apiError.js';
import { manualPricing } from '../lib/manualSnapshot.js';
import { paginated, success } from '../lib/envelope.js';
import { parseBody, parseQuery, PaginationQuery } from '../lib/parseQuery.js';

export const snapshotsRouter = Router();

const ListQuery = PaginationQuery.extend({
  supermarket: z.string().trim().min(1).optional(),
  product: z.string().uuid().optional(),                 // master product id
  supermarket_product: z.string().uuid().optional(),     // mapping id
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  in_stock: z.enum(['true', 'false']).optional(),
});

snapshotsRouter.get('/', async (req: Request, res: Response) => {
  const q = parseQuery(req, ListQuery);
  const page = req.pagination?.page ?? q.page;
  const limit = req.pagination?.limit ?? q.limit;
  const offset = req.pagination?.offset ?? (page - 1) * limit;

  // If filtering by supermarket OR master product id, we first need the
  // matching supermarket_products ids — those are the FK in price_snapshots.
  let filterMappingIds: string[] | null = null;
  if (q.supermarket || q.product) {
    let mappingQuery = db.from('supermarket_products').select('id');
    if (q.supermarket) mappingQuery = mappingQuery.eq('supermarket_id', q.supermarket);
    if (q.product) mappingQuery = mappingQuery.eq('product_id', q.product);
    const mappingsRes = await mappingQuery;
    if (mappingsRes.error) throw mappingsRes.error;
    filterMappingIds = (mappingsRes.data ?? []).map((m) => m.id);
    if (filterMappingIds.length === 0) {
      res.json(paginated([], 0, page, limit));
      return;
    }
  }

  let query = db
    .from('price_snapshots')
    .select(
      'id, supermarket_product_id, scrape_run_id, price, list_price, unit_price, unit_price_per, in_stock, currency, tier_used, promotions, scraped_at',
      { count: 'exact' },
    )
    .order('scraped_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (filterMappingIds) query = query.in('supermarket_product_id', filterMappingIds);
  if (q.supermarket_product)
    query = query.eq('supermarket_product_id', q.supermarket_product);
  if (q.from) query = query.gte('scraped_at', `${q.from}T00:00:00Z`);
  if (q.to) query = query.lte('scraped_at', `${q.to}T23:59:59Z`);
  if (q.in_stock !== undefined) query = query.eq('in_stock', q.in_stock === 'true');

  const { data, error, count } = await query;
  if (error) throw error;

  res.json(paginated(data ?? [], count ?? 0, page, limit));
});

// =============================================================================
// POST /v1/snapshots/manual
//
// Operator override for emergencies: insert a trusted price when every scrape
// path failed but the price is known from manual inspection.
//
// - A price for a run lands on the run's day (markerTimestamp, as the
//   operator flags): typed days later, it still resolves that day's gap, and
//   the client gets it on that day. Without a run, it lands now.
// - `offer_only`: the page showed only the offer. `price` is that offer and
//   the regular is decision 3's (the last known one in 30 days, see
//   src/api/lib/manualSnapshot.ts). The answer says which regular was used.
// - The client promotion columns are computed from `promotions`, as the
//   worker does.
// =============================================================================

const ManualSnapshotBody = z
  .object({
    supermarket_product_id: z.string().uuid(),
    scrape_run_id: z.string().uuid().optional(),
    price: z.number().positive(),
    list_price: z.number().positive().nullable().optional(),
    unit_price: z.number().positive().nullable().optional(),
    unit_price_per: z.string().trim().min(1).max(50).nullable().optional(),
    in_stock: z.boolean().default(true),
    currency: z.string().trim().min(1).max(8).default('ARS'),
    promotions: z.array(z.record(z.string(), z.unknown())).default([]),
    note: z.string().trim().max(1000).optional(),
    /** `price` is the offer and the page showed no regular: the regular comes from the history. */
    offer_only: z.boolean().default(false),
  })
  .refine((b) => !(b.offer_only && b.list_price != null), {
    message: 'offer_only takes the offer in price and no list_price',
    path: ['list_price'],
  });

snapshotsRouter.post('/manual', async (req: Request, res: Response) => {
  const body = parseBody(req, ManualSnapshotBody);

  const mapping = await db
    .from('supermarket_products')
    .select('id, supermarket_id, product_id, is_active')
    .eq('id', body.supermarket_product_id)
    .maybeSingle();
  if (mapping.error) throw mapping.error;
  if (!mapping.data || !mapping.data.is_active) {
    throw ApiError.notFound('Supermarket product');
  }

  // The day the row describes: its run's, or now without a run.
  let scrapedAt = new Date().toISOString();
  if (body.scrape_run_id) {
    const family = await loadRunFamily(body.scrape_run_id);
    if (!family) throw ApiError.notFound('Run');
    scrapedAt = markerTimestamp(family.day);
  }

  const history = body.offer_only
    ? await loadLastKnownRegular({
        productId: mapping.data.product_id as string,
        supermarketId: mapping.data.supermarket_id as string,
        before: new Date(scrapedAt),
      })
    : null;
  const pricing = manualPricing({
    price: body.price,
    listPrice: body.list_price ?? null,
    promotions: body.promotions,
    offerOnly: body.offer_only,
    history,
  });

  const insert = await db
    .from('price_snapshots')
    .insert({
      supermarket_product_id: body.supermarket_product_id,
      scrape_run_id: body.scrape_run_id ?? null,
      scraped_at: scrapedAt,
      price: pricing.price,
      list_price: pricing.listPrice,
      unit_price: body.unit_price ?? null,
      unit_price_per: body.unit_price_per ?? null,
      in_stock: body.in_stock,
      currency: body.currency,
      tier_used: 'manual',
      promotions: pricing.promotions,
      offer_price_1: pricing.flat.offer_price_1,
      offer_price_2: pricing.flat.offer_price_2,
      promotion_1: pricing.flat.promotion_1,
      promotion_2: pricing.flat.promotion_2,
      unit_discount: pricing.flat.unit_discount,
      raw_data: {
        source: 'manual',
        note: body.note ?? null,
        api_key_id: req.apiKey?.id ?? null,
        ...pricing.marks,
      },
    })
    .select(
      'id, supermarket_product_id, scrape_run_id, price, list_price, unit_price, unit_price_per, in_stock, currency, tier_used, promotions, scraped_at',
    )
    .single();
  if (insert.error) throw insert.error;

  res.status(201).json(success({ ...insert.data, manual_regular: pricing.regular }));
});
