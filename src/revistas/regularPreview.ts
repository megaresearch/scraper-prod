/**
 * What each review item sends the client (Precio_Regular and
 * Precio_c_Oferta_1) and where its regular comes from, for the review screen.
 *
 *   - Pending items: what approving now would write, with the functions the
 *     approval runs (`previewApproval` → `resolveFlyerRegular`, pricing.ts).
 *   - Approved items: their snapshot, read back from its raw_data marks.
 *
 * The chain's history for the whole page is loaded in a few queries
 * (`loadLastKnownRegulars`), never one per item.
 */

import { db, fetchInChunks } from '../shared/db.js';
import { loadLastKnownRegulars, regularKey, type RegularKey } from '../shared/regularHistory.js';
import { revistaExternalId } from './approve.js';
import {
  parseRegularChoice,
  previewApproval,
  previewFromSnapshot,
  snapshotPricesFromOverride,
  type ApprovedOverride,
  type ClientPricesPreview,
} from './pricing.js';

export interface ClientPricesItem {
  id: string;
  supermarket_id: string;
  status: string;
  proposed_product_id: string | null;
  proposed_ean: string | null;
  extracted: { price?: number | null; promo_price?: number | null; promo_text?: string | null } | null;
  approved_override: ApprovedOverride | null;
  resulting_snapshot_id: number | string | null;
}

interface SnapshotRow {
  id: number | string;
  price: number | string | null;
  list_price: number | string | null;
  offer_price_1: number | string | null;
  raw_data: Record<string, unknown> | null;
}

const digits = (ean: string | null | undefined): string => (ean ?? '').replace(/\D/g, '');

/**
 * Client prices per item id. Rejected items, items with no match and items
 * with no price are left out.
 */
export async function loadClientPrices(
  items: ClientPricesItem[],
  now: Date = new Date(),
): Promise<Map<string, ClientPricesPreview>> {
  const out = new Map<string, ClientPricesPreview>();

  const snapIds = items
    .filter((i) => i.status === 'approved' && i.resulting_snapshot_id != null)
    .map((i) => String(i.resulting_snapshot_id));
  const snaps = new Map<string, SnapshotRow>();
  if (snapIds.length > 0) {
    const rows = await fetchInChunks<SnapshotRow>(snapIds, (chunk) =>
      db.from('price_snapshots').select('id, price, list_price, offer_price_1, raw_data').in('id', chunk),
    );
    for (const r of rows) snaps.set(String(r.id), r);
  }

  const toPreview: ClientPricesItem[] = [];
  for (const item of items) {
    if (item.status === 'rejected') continue;
    if (!digits(item.proposed_ean) && !item.proposed_product_id) continue;
    const snap =
      item.status === 'approved' && item.resulting_snapshot_id != null
        ? snaps.get(String(item.resulting_snapshot_id))
        : undefined;
    if (snap && snap.price != null) {
      out.set(item.id, previewFromSnapshot({ ...snap, price: snap.price }));
    } else {
      toPreview.push(item);
    }
  }
  if (toPreview.length === 0) return out;

  // The product the approval would resolve: the proposed EAN's master first,
  // else the proposed product. An EAN with no master yet has no history.
  const eans = [...new Set(toPreview.map((i) => digits(i.proposed_ean)).filter(Boolean))];
  const productByEan = new Map<string, string>();
  if (eans.length > 0) {
    const rows = await fetchInChunks<{ id: string; ean: string }>(eans, (chunk) =>
      db.from('products').select('id, ean').in('ean', chunk),
    );
    for (const r of rows) productByEan.set(r.ean, r.id);
  }
  const productOf = (item: ClientPricesItem): string | null => {
    const ean = digits(item.proposed_ean);
    return ean ? (productByEan.get(ean) ?? null) : item.proposed_product_id;
  };

  const keys: RegularKey[] = [];
  for (const item of toPreview) {
    const productId = productOf(item);
    if (productId) keys.push({ productId, supermarketId: item.supermarket_id });
  }
  // The approval reactivates the product's flyer mapping before it looks for
  // the regular, so a flyer of the chain that printed one counts here too.
  const history = await loadLastKnownRegulars(keys, {
    before: now,
    alsoMapping: (m) => m.external_id === revistaExternalId(m.product_id),
  });

  for (const item of toPreview) {
    const productId = productOf(item);
    const preview = previewApproval({
      prices: snapshotPricesFromOverride(
        {
          price: item.extracted?.price ?? null,
          promoPrice: item.extracted?.promo_price ?? null,
          promoText: item.extracted?.promo_text ?? null,
        },
        item.approved_override,
      ),
      history: productId ? (history.get(regularKey(productId, item.supermarket_id)) ?? null) : null,
      choice: parseRegularChoice(item.approved_override?.regular),
    });
    if (preview) out.set(item.id, preview);
  }
  return out;
}
