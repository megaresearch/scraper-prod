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

export type PauseColumns = { is_active: false; pause_reason: PauseReason };

/**
 * The columns a pause writes. The reason alone says what happens to the rows:
 * every client view reads it (migration 055), and keep_history (050) is
 * retired (056).
 */
export function pauseColumns(reason: PauseReason): PauseColumns {
  return { is_active: false, pause_reason: reason };
}

/** Resuming clears the reason: it only means something while paused. */
export const RESUME_COLUMNS = { is_active: true, pause_reason: null } as const;
