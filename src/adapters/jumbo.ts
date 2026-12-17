/**
 * Jumbo adapter (VTEX / Cencosud).
 *
 * Standard VTEX storefront — all logic lives in the shared factory; only the
 * id/name/host differ. See src/adapters/vtex.ts for how it works. Promos come
 * from Cencosud's own endpoint (see cencosud-promotions.ts); the seller is the
 * store theme's default branch seller. No postal-code zone sweep (see
 * `geoFallback` in vtex.ts).
 */

import { createVtexAdapter } from './vtex.js';

export const jumboAdapter = createVtexAdapter({
  id: 'jumbo',
  name: 'Jumbo',
  host: 'www.jumbo.com.ar',
  cencosudPromotions: { seller: 'jumboargentinaj5202martinez' },
  // No zone sweep: Cencosud's regions endpoint answers 500 (ORD021.6) to any
  // client (Vea and Jumbo 2026-12-15, Disco 2026-12-16), so no zone could
  // ever be checked.
  geoFallback: false,
});
