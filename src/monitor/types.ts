/**
 * Shapes shared by the monitoring rules (rules.ts), the loader (load.ts) and
 * the store (store.ts).
 *
 * PURE module: types only.
 */

import type { PromoObservation } from '../shared/promoHealth.js';
import type { TaxonomyEntry } from '../shared/taxonomy.js';

/**
 * When a pass runs:
 *   - run:      when a scrape run is finalized, before publishing. After the
 *               day's main run it also sends the daily summary;
 *   - summary:  the control pass on MONITOR_CRON, before the client's 10:30
 *               extraction. Sends the summary only if no pass of the day did;
 *   - backfill: over past days, from scripts/monitor-backfill.ts (never notifies).
 */
export type MonitorPhase = 'run' | 'summary' | 'backfill';

/**
 * What sends the daily summary: 'run' right after the day's main run closes,
 * 'cron' the MONITOR_CRON pass when it had not gone out, 'manual' --monitor-now.
 */
export type SummaryTrigger = 'run' | 'cron' | 'manual';

/** Client view status (`Estado`) mapped back to the internal snapshot status. */
export type ClientStatus = 'ok' | 'out_of_stock' | 'not_found' | 'delisted' | 'no_price' | 'other';

/** Raw snapshot facts a client row carries on the evaluated day. */
export interface RowRawFacts {
  supermarketProductId: string;
  runId: string | null;
  /** raw_data.source ('instore', 'revista', …), or null for a plain scrape. */
  source: string | null;
  /** raw_data.regular_from_history (regularPolicy.ts), when the regular was inferred. */
  regularFromHistory: { regular: number; scraped_at: string; reason: string } | null;
  /** raw_data.regular_missing = true: the source showed only the offer and there was no regular. */
  regularMissing: boolean;
}

/** One visible row of the client view (`client_base_all` / `client_base_all_preview`). */
export interface ClientRow {
  /** The view's ID: the price_snapshots id. */
  id: number;
  /** Fecha_Relevamiento, YYYY-MM-DD. */
  day: string;
  supermarketId: string;
  canal: string;
  zone: string | null;
  /**
   * Fuente: Web, Folleto or Local (migration 052). The client gets one row per
   * product, chain, day, zone and source (decision 7 of plan 3).
   */
  fuente: string;
  ean: string;
  productId: string | null;
  brand: string | null;
  category: string | null;
  format: string | null;
  /** Desc_Sku_Sitio: the name at the chain (or the product's name). */
  siteName: string | null;
  status: ClientStatus;
  regular: number | null;
  offer1: number | null;
  offer2: number | null;
  lowest: number | null;
  promo1: string | null;
  promo2: string | null;
  /** Present on the evaluated day only (history rows come from the view alone). */
  raw?: RowRawFacts;
}

/** A price_snapshots row of the evaluated day, with its mapping. */
export interface RawRow {
  id: number;
  supermarketProductId: string;
  supermarketId: string;
  productId: string;
  ean: string | null;
  productName: string | null;
  externalId: string;
  mappingActive: boolean;
  runId: string | null;
  status: string;
  price: number | null;
  source: string | null;
  /** raw_data.priceSuspect: the anomaly cleanup rewrote this row as out of stock. */
  suspect: { original: number; baseline: number; ratio: number; source: string } | null;
  /** raw_data.unparsed_offer: the chain shows an offer the adapter does not read yet. */
  unparsedOffer: { kind: string; detail: string } | null;
}

export interface ChainInfo {
  id: string;
  name: string;
  /** Cadena as the client view shows it. */
  label: string;
  canal: string;
  isActive: boolean;
}

export interface MappingInfo {
  id: string;
  supermarketId: string;
  productId: string;
  externalId: string;
  externalUrl: string | null;
  createdAt: string;
}

/** Latest job outcome of a mapping in the day's runs. */
export interface JobOutcome {
  status: string;
  errorType: string | null;
}

export interface RunInfo {
  id: string;
  startedAt: string;
  status: string;
  reviewStatus: string;
  isRecovery: boolean;
}

export interface PromoProviderInfo {
  id: string;
  name: string;
  lastRunAt: string | null;
  totalPromotions: number;
  activePromotions: number;
}

/**
 * Everything a pass evaluates for one day. A field left null was not loaded
 * in this pass: the rules that need it are skipped, and their open findings
 * are neither refreshed nor resolved.
 */
export interface MonitorInput {
  /** The evaluated day, YYYY-MM-DD (UTC, the client's Fecha_Relevamiento). */
  day: string;
  /** Client rows of the day. */
  rows: ClientRow[];
  /** Client rows of the previous days (published only), oldest first or any order. */
  history: ClientRow[];
  /** Raw snapshots of the day, including the ones the client view drops. */
  raw: RawRow[] | null;
  chains: ChainInfo[];
  /** The listado: src/shared/taxonomy.ts plus catalog_extra_eans. */
  catalog: ReadonlyMap<string, TaxonomyEntry>;
  /** Active mappings of active chains. */
  mappings: MappingInfo[] | null;
  /** Latest job outcome per mapping id in the day's runs. */
  jobOutcomes: ReadonlyMap<string, JobOutcome> | null;
  /** Web snapshots of the day and of the baseline window (promoHealth.ts). */
  promoObservations: { today: PromoObservation[]; history: PromoObservation[] } | null;
  /** Non-recovery and recovery runs started on the day (summary pass only). */
  dailyRuns: RunInfo[] | null;
  /** Bank/card promotion providers (live passes only). */
  promoProviders: PromoProviderInfo[] | null;
}

/** What a rule found, before it is stored. */
export interface FindingDraft {
  ruleId: string;
  /** Null when the finding is not about one chain (labels, providers, the run). */
  supermarketId: string | null;
  productId: string | null;
  ean: string | null;
  /** Identifies the subject within the rule and chain: a product id, 'chain', a provider id… */
  subjectKey: string;
  /** Display name of the subject (product name, provider…). */
  subjectLabel: string | null;
  /** Why it fired, in words for the operator (Spanish). */
  reason: string;
  /** The values that triggered it. */
  values: Record<string, unknown>;
}
