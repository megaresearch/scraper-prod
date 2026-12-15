/**
 * Alert types, as a list the API validates filters against.
 *
 * No side effects (createAlert.ts loads env and Telegram), so routes and tests
 * can import it.
 */

export const ALERT_TYPES = [
  'supermarket_down',
  'supermarket_blocked',
  'supermarket_drop',
  // Legacy per-run alerts, no longer emitted; historical rows keep them.
  'supermarket_degraded',
  'supermarket_unstable',
  'selector_broken',
  'rate_limited',
  'auth_required',
  'product_not_found',
  'price_missing',
  'price_anomaly',
  'stock_change',
  'revista_review',
  'revista_failed',
  'revista_disabled',
  'revista_stuck',
  // Monitoring findings, one alert per rule and chain (src/monitor/alerts.ts).
  // "Precios basura" uses price_anomaly.
  'data_quality',
] as const;

export type AlertType = (typeof ALERT_TYPES)[number];
