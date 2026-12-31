/**
 * Supermarket-product (mapping) routes.
 *
 *   PATCH  /v1/supermarket-products/:id            pause (with a reason) / resume scraping
 *   DELETE /v1/supermarket-products/:id            hard-remove this one mapping (409 once the client has rows of it)
 *   PATCH  /v1/supermarket-products/:id/lifecycle  durable lifecycle marker
 *
 * Pause vs lifecycle vs delete:
 *   - `is_active` (PATCH /:id) is the SCRAPE lever: false → the daily run skips
 *     this mapping entirely (gated in orchestrator/enqueue.ts). `pause_reason`
 *     (migration 051, src/shared/pauseReason.ts) says what happens to the rows
 *     the client already received: operativa keeps them, fuera_de_catalogo and
 *     mapeo_incorrecto send them with fl_borrado = 1. Fully reversible — price
 *     history is retained in the DB and comes back when it's re-activated.
 *   - `lifecycle_status` (PATCH /:id/lifecycle) is a CLIENT-VISIBLE marker: the
 *     product stays is_active and IS still scraped/shown, but publish emits an
 *     out_of_stock/delisted marker so the client history stays gap-free. Use
 *     this (not pause) when a product is officially gone but you want its
 *     absence recorded for the client.
 *   - DELETE /:id hard-removes the mapping + its price history (mistakes only,
 *     before the client got any of it).
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { db } from '../../shared/db.js';
import { logger } from '../../shared/logger.js';
import { ApiError } from '../lib/apiError.js';
import { success } from '../lib/envelope.js';
import { parseBody } from '../lib/parseQuery.js';
import { LIFECYCLE_STATUSES } from '../../orchestrator/publish.js';
import { bindMappingToEan } from '../../ingest/bindEan.js';
import { findActiveWebMapping, isDuplicateWebMappingError } from '../../ingest/webMapping.js';
import {
  PAUSE_REASONS,
  pauseColumns,
  RESUME_COLUMNS,
  type PauseReason,
} from '../../shared/pauseReason.js';
import { servedRowsOfMappings } from '../../shared/clientPricingStore.js';

export const supermarketProductsRouter = Router();

function requireId(req: Request): string {
  const id = req.params.id;
  if (typeof id !== 'string' || id.length === 0) {
    throw ApiError.badRequest('Missing path parameter: id');
  }
  return id;
}

// =============================================================================
// PATCH /v1/supermarket-products/:id  — pause / resume and/or bind an EAN
//
// Body may set `is_active` (pause/resume), `pause_reason` and/or `ean` (bind
// this mapping to a catalog EAN). At least one is required.
//
//   - `is_active=false` → the next daily run skips this mapping. The reason
//     defaults to operativa (the client keeps its rows); an already paused
//     mapping keeps the one it had.
//   - `pause_reason` alone → change the reason of a paused mapping (409 on an
//     active one). Not allowed with `is_active=true`: resuming clears it.
//   - `ean` → re-points the mapping to the canonical master for that EAN,
//     enriches general columns from the catalog taxonomy, and drops the
//     now-orphan blank master. Price history is preserved (snapshots key on the
//     mapping). Use this to heal EAN-less products so the export stops showing
//     blank Categoria/Marca/EAN cells. See docs/PRODUCT_MANAGEMENT.md.
// =============================================================================

const PatchBody = z
  .object({
    is_active: z.boolean().optional(),
    pause_reason: z.enum(PAUSE_REASONS).optional(),
    ean: z.string().trim().regex(/^\d{8,14}$/).optional(),
  })
  .refine((b) => b.is_active !== undefined || b.pause_reason !== undefined || b.ean !== undefined, {
    message: 'provide at least one of: is_active, pause_reason, ean',
  })
  .refine((b) => !(b.is_active === true && b.pause_reason !== undefined), {
    message: 'pause_reason only applies to a paused mapping: resuming clears it',
  });

type CurrentMapping = {
  id: string;
  supermarket_id: string;
  product_id: string;
  is_active: boolean;
  pause_reason: PauseReason | null;
};

/** What the PATCH writes for is_active / pause_reason; null when it writes nothing. */
function activeFlagColumns(
  body: { is_active?: boolean; pause_reason?: PauseReason },
  current: CurrentMapping,
): Record<string, unknown> | null {
  if (body.is_active === true) return { ...RESUME_COLUMNS };
  if (body.is_active === undefined && body.pause_reason === undefined) return null;
  const reason = body.pause_reason ?? (current.is_active ? 'operativa' : current.pause_reason);
  // Paused, not classified yet, and no reason given: leave it as it is.
  return reason ? { ...pauseColumns(reason) } : { is_active: false };
}

supermarketProductsRouter.patch('/:id', async (req: Request, res: Response) => {
  const id = requireId(req);
  const body = parseBody(req, PatchBody);

  const existing = await db
    .from('supermarket_products')
    .select('id, supermarket_id, product_id, is_active, pause_reason')
    .eq('id', id)
    .maybeSingle();
  if (existing.error) throw existing.error;
  if (!existing.data) throw ApiError.notFound('Supermarket product');
  const mapping = existing.data as CurrentMapping;

  if (body.is_active === undefined && body.pause_reason !== undefined && mapping.is_active) {
    throw ApiError.conflict(
      'The mapping is active: pause it with is_active=false and the pause_reason.',
      { code: 'mapping_active' },
    );
  }

  // Bind the EAN first (may re-point product_id + merge masters). With the
  // one-web-mapping index (migration 042), re-pointing an active web mapping
  // to a product that already has one at the chain is refused: 409.
  let bind: Awaited<ReturnType<typeof bindMappingToEan>> | undefined;
  if (body.ean !== undefined) {
    try {
      bind = await bindMappingToEan(id, body.ean);
    } catch (err) {
      if (!isDuplicateWebMappingError(err)) throw err;
      throw ApiError.conflict(
        `The product with EAN ${body.ean} already has an active web mapping at ${mapping.supermarket_id}. Pause one of the two first.`,
        { code: 'duplicate_web_mapping', ean: body.ean, supermarket_id: mapping.supermarket_id },
      );
    }
  }

  const columns = activeFlagColumns(body, mapping);
  if (columns) {
    const upd = await db.from('supermarket_products').update(columns).eq('id', id);
    if (upd.error) {
      if (!isDuplicateWebMappingError(upd.error)) throw upd.error;
      // Resuming a web mapping while another one of the product is active.
      const productId = bind?.productId ?? mapping.product_id;
      const active = await findActiveWebMapping(mapping.supermarket_id, productId);
      throw ApiError.conflict(
        `The product already has an active web mapping at ${mapping.supermarket_id}` +
          (active?.externalUrl ? ` (${active.externalUrl})` : '') +
          '. Pause it before resuming this one.',
        { code: 'duplicate_web_mapping', existing: active },
      );
    }
    logger.info(
      { smpId: id, isActive: columns.is_active, pauseReason: 'pause_reason' in columns ? columns.pause_reason : mapping.pause_reason },
      'supermarket_product active flag changed',
    );
  }

  const { data, error } = await db
    .from('supermarket_products')
    .select('id, supermarket_id, product_id, external_id, external_url, is_active, pause_reason')
    .eq('id', id)
    .single();
  if (error) throw error;

  res.json(success({ ...data, ...(bind ? { ean_binding: bind } : {}) }));
});

// =============================================================================
// DELETE /v1/supermarket-products/:id  — hard remove one mapping
//
// Removes THIS mapping only. FK cascade drops its price_snapshots and
// job_executions. The master product and other chains' mappings are untouched.
// Prefer PATCH { is_active: false } unless the row is genuinely wrong.
//
// 409 `published_history` once the client holds rows of the mapping
// (client_pricing, fl_borrado = 0): deleting would take them away without a
// reason. Pause it instead; mapeo_incorrecto sends them as deleted.
// =============================================================================

supermarketProductsRouter.delete('/:id', async (req: Request, res: Response) => {
  const id = requireId(req);

  const existing = await db
    .from('supermarket_products')
    .select('id, supermarket_id, external_id')
    .eq('id', id)
    .maybeSingle();
  if (existing.error) throw existing.error;
  if (!existing.data) throw ApiError.notFound('Supermarket product');

  const served = await servedRowsOfMappings([id]);
  if (served > 0) {
    throw ApiError.conflict(
      `The client already received ${served} rows of this mapping. Pause it instead, with a pause_reason: ` +
        'mapeo_incorrecto or fuera_de_catalogo send those rows as deleted (fl_borrado = 1), operativa keeps them.',
      { code: 'published_history', served_rows: served },
    );
  }

  // Count what disappears so the response is informative.
  const snapshotsRes = await db
    .from('price_snapshots')
    .select('id', { count: 'exact', head: true })
    .eq('supermarket_product_id', id);

  const { error: delErr } = await db
    .from('supermarket_products')
    .delete()
    .eq('id', id);
  if (delErr) throw delErr;

  logger.info(
    {
      smpId: id,
      supermarket: existing.data.supermarket_id,
      externalId: existing.data.external_id,
      snapshotsRemoved: snapshotsRes.count ?? 0,
    },
    'supermarket_product deleted',
  );

  res.json(
    success({
      id,
      deleted: true,
      removed: { price_snapshots: snapshotsRes.count ?? 0 },
    }),
  );
});

const LifecycleBody = z.object({
  lifecycle_status: z.enum(LIFECYCLE_STATUSES),
  note: z.string().trim().max(1000).nullable().optional(),
});

supermarketProductsRouter.patch('/:id/lifecycle', async (req: Request, res: Response) => {
  const id = req.params.id;
  if (typeof id !== 'string' || id.length === 0) {
    throw ApiError.badRequest('Missing path parameter: id');
  }
  const body = parseBody(req, LifecycleBody);

  const existing = await db
    .from('supermarket_products')
    .select('id')
    .eq('id', id)
    .maybeSingle();
  if (existing.error) throw existing.error;
  if (!existing.data) throw ApiError.notFound('Supermarket product');

  const { data, error } = await db
    .from('supermarket_products')
    .update({
      lifecycle_status: body.lifecycle_status,
      lifecycle_note: body.note ?? null,
      lifecycle_changed_at: new Date().toISOString(),
    })
    .eq('id', id)
    .select('id, supermarket_id, external_id, external_url, lifecycle_status, lifecycle_note, lifecycle_changed_at')
    .single();
  if (error) throw error;

  res.json(success(data));
});
