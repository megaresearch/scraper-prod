/**
 * Why a mapping is paused (supermarket_products.pause_reason, migration 051),
 * and what each reason does to the rows the client already received:
 *
 *   operativa          they stay: the flyer ended, the chain stopped carrying
 *                      it, the client asked to stop.
 *   fuera_de_catalogo  they go out with fl_borrado = 1: the product is not in
 *                      the client's listing.
 *   mapeo_incorrecto   they go out with fl_borrado = 1: the page was another
 *                      product.
 *
 * Pure: no db.
 */

export const PAUSE_REASONS = ['operativa', 'fuera_de_catalogo', 'mapeo_incorrecto'] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];

export function isPauseReason(value: unknown): value is PauseReason {
  return typeof value === 'string' && (PAUSE_REASONS as readonly string[]).includes(value);
}

export type PauseColumns = { is_active: false; pause_reason: PauseReason; keep_history?: false };

/**
 * The columns a pause writes. keep_history (migration 050) is what the older
 * client_base view reads: a reason that takes the rows away clears it too, so
 * both views hide them. operativa leaves it as it was, so that view keeps
 * hiding a hand-paused mapping until the client reads client_pricing.
 */
export function pauseColumns(reason: PauseReason): PauseColumns {
  return reason === 'operativa'
    ? { is_active: false, pause_reason: reason }
    : { is_active: false, pause_reason: reason, keep_history: false };
}

/** Resuming clears the reason: it only means something while paused. */
export const RESUME_COLUMNS = { is_active: true, pause_reason: null } as const;
