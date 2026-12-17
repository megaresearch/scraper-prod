/**
 * Monitoring thresholds: every number the rules in rules.ts compare against.
 *
 * These are the CODE DEFAULTS. The price thresholds (`prices`) live in the
 * database, table monitor_settings (migration 046, seeded with the values
 * below), and are changed from the panel: Configuración → "Umbrales del
 * monitoreo", or PUT /v1/monitor/settings/prices. Each pass and each price
 * history request reads them (src/monitor/settingsStore.ts); a missing or
 * invalid row falls back to the values here, with a warning in the log and
 * Sentry. The other families are changed here, in one commit.
 *
 * Before changing a value, look at the backfill (scripts/monitor-backfill.ts,
 * which also reads the database) over the last 30 days. Each finding stores
 * the rules version of its pass (monitorRulesVersion in rules.ts), which
 * hashes the thresholds the pass used, so a change shows up on every finding
 * marked after it.
 *
 * Values the plan did not fix are marked "(chosen)": tune them with the
 * backfill and the daily review. See docs/MONITOREO.md.
 *
 * PURE module.
 */

import { DEFAULT_PROMO_HEALTH_OPTIONS, type PromoHealthOptions } from '../shared/promoHealth.js';
import { DEFAULT_PRICE_RULE_OPTIONS, type PriceRuleOptions } from '../shared/priceRules.js';

export interface MonitorThresholds {
  /** Previous days of the client view the loader brings (series and Faltante). (chosen) */
  historyDays: number;
  /**
   * A finding that comes back within this many days of its last day is the
   * same finding again: it keeps its first day, its days and its "Está
   * bien", and does not count or notify as new. Carrefour's card deal is
   * gone every Wednesday and back on Thursday. 0 turns it off. (chosen)
   */
  reopenWithinDays: number;
  missing: {
    /** Previous days looked at. (chosen) */
    windowDays: number;
    /** The chain must have had prices on at least this many of them. (chosen) */
    minChainDays: number;
    /**
     * A chain missing at least this share of the products it usually brings is
     * one chain-level finding, not one per product: the incident rules already
     * cover a chain that is down. (chosen)
     */
    chainOutageShare: number;
    /** …and at least this many products. (chosen) */
    chainOutageMin: number;
  };
  priceGarbage: {
    /** Rows the anomaly cleanup rewrote in one chain on the day. (chosen) */
    minRows: number;
    /** Share of the chain's scraped rows of the day. (chosen) */
    minShare: number;
  };
  /** Same options as the Publicación panel (src/shared/promoHealth.ts). */
  promosDisappeared: PromoHealthOptions;
  nameMismatch: {
    /** Flag a name that does not carry the listado's brand. */
    checkBrand: boolean;
    /** Flag a name whose size is not the listado's format. */
    checkSize: boolean;
    /** Sizes within this % of the listado's count as the same. (chosen) */
    sizeTolerancePct: number;
    /**
     * A chain is marked only when at least this share of the other chains
     * that sell the EAN agree with the listado. When most chains write it
     * otherwise (every chain sells the Vim basket as 35 g and the listado says
     * 27.5 g; the Cencosud chains spell "Moritmer"), it is the listado or a
     * shared catalog, not a wrong product. With no other chain, the listado
     * decides. (chosen)
     */
    minPeerAgreement: number;
  };
  /**
   * The price rules shared with the price history screen
   * (src/shared/priceRules.ts): the regular's jump (decision 6, 20 %), the
   * drop without an offer (10 %, chosen), and how far from the other chains
   * of the channel a price is far (50 % with at least 2 chains, chosen).
   *
   * Editable from the panel: these are the defaults and the seed of
   * monitor_settings key 'prices'; the passes and the price history use the
   * database row (src/monitor/settings.ts has the allowed ranges).
   */
  prices: PriceRuleOptions;
}

export const MONITOR_THRESHOLDS: MonitorThresholds = {
  historyDays: 7,
  reopenWithinDays: 3,
  missing: {
    windowDays: 7,
    minChainDays: 5,
    chainOutageShare: 0.5,
    chainOutageMin: 10,
  },
  priceGarbage: {
    minRows: 5,
    minShare: 0.05,
  },
  promosDisappeared: { ...DEFAULT_PROMO_HEALTH_OPTIONS },
  nameMismatch: {
    checkBrand: true,
    checkSize: true,
    sizeTolerancePct: 3,
    minPeerAgreement: 0.5,
  },
  prices: { ...DEFAULT_PRICE_RULE_OPTIONS },
};
