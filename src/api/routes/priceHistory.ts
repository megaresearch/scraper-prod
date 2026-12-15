/**
 * Price history (#7), for the panel.
 *
 *   GET /v1/price-history — the daily series of every product in every chain,
 *                           as the client receives it, with the price rules
 *                           of src/shared/priceRules.ts marked on each day.
 *
 * Operator-facing, like /v1/runs/:id/price-outliers: not part of the client
 * contract under /v1/data. See API.md.
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { PRICE_RULE_IDS, type PriceRuleId } from '../../shared/priceRules.js';
import { parseQuery } from '../lib/parseQuery.js';
import {
  buildPriceHistory,
  PRICE_HISTORY_DEFAULT_DAYS,
  PRICE_HISTORY_MAX_DAYS,
} from '../lib/priceHistory.js';

export const priceHistoryRouter = Router();

/** Truthy only for "true" / "1" (z.coerce.boolean takes any non-empty string as true). */
const flag = z
  .preprocess((v) => v === 'true' || v === '1' || v === true, z.boolean())
  .default(false);

const PriceHistoryQuery = z.object({
  /** Days in the window, ending on `to`. */
  days: z.coerce.number().int().min(1).max(PRICE_HISTORY_MAX_DAYS).default(PRICE_HISTORY_DEFAULT_DAYS),
  /** Last day of the window (default: today in Buenos Aires). */
  to: z.iso.date().optional(),
  /** Comma-separated chain ids, e.g. `maxi-carrefour,coto`. */
  supermarket: z.string().trim().min(1).optional(),
  category: z.string().trim().min(1).optional(),
  /** Series with at least one day from this source. */
  source: z.enum(['web', 'revista', 'instore']).optional(),
  /** Words to find in the product name, brand or EAN, all of them. */
  search: z.string().trim().min(1).max(200).optional(),
  ean: z.string().trim().regex(/^\d{8,14}$/).optional(),
  /** Master product id, as other screens link to it. */
  product_id: z.string().trim().min(1).max(64).optional(),
  flagged: flag,
  rule: z.enum(PRICE_RULE_IDS as [PriceRuleId, ...PriceRuleId[]]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

priceHistoryRouter.get('/', async (req: Request, res: Response) => {
  const q = parseQuery(req, PriceHistoryQuery);
  const page = await buildPriceHistory({
    days: q.days,
    to: q.to,
    supermarkets: q.supermarket?.split(',').map((s) => s.trim()).filter(Boolean),
    category: q.category,
    source: q.source,
    search: q.search,
    ean: q.ean,
    productId: q.product_id,
    flagged: q.flagged,
    rule: q.rule,
    page: q.page,
    limit: q.limit,
  });

  res.json({
    data: page.data,
    pagination: page.pagination,
    meta: {
      ts: new Date().toISOString(),
      window: page.window,
      rules: page.rules,
      summary: page.summary,
      facets: page.facets,
    },
  });
});
