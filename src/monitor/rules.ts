/**
 * Monitoring rules: data-quality checks over what the client receives each
 * day (plan 1, 3.2 and 3.3).
 *
 * PURE module — no DB, no network — like the incident rules in
 * src/alerts/policy.ts, so every rule is unit-tested in rules.test.ts. The
 * loader (load.ts) builds a MonitorInput for one day; `evaluateRules` returns
 * one FindingDraft per rule, chain and subject. Storing, de-duplicating across
 * days and notifying live in store.ts and pass.ts.
 *
 * Thresholds live in thresholds.ts; the price ones can be overridden from the
 * panel (monitor_settings, see settings.ts), so each pass passes the
 * effective ones in. The rules version (monitorRulesVersion) changes whenever
 * a threshold, the rule list or RULES_LOGIC_VERSION changes; every finding
 * stores the one of the pass that marked it.
 *
 * Rules that need a product's previous days in the same chain are built with
 * `seriesRule`: the loader already brings `historyDays` of the client view,
 * and `MonitorContext.seriesFor` hands the rule one point per day. The four
 * price rules (src/shared/priceRules.ts) plug in that way; see
 * docs/MONITOREO.md.
 */

import { createHash } from 'node:crypto';
import { isLoyaltyPromo, isPaymentPromo } from '../adapters/promoOrder.js';
import { judgePromoHealth } from '../shared/promoHealth.js';
import type { Severity } from '../alerts/notify.js';
import {
  formatSize,
  nameHasBrand,
  normalizeText,
  parseFormatSize,
  parseNameSizes,
  sizeMatches,
  type Size,
} from './match.js';
import {
  channelFamily,
  checkFarFromPeers,
  describePriceFlag,
  evaluateSeries,
  parseInferredRegular,
  peerPrice,
  priceSourceOf,
  type PriceFlag,
  type PricePoint,
  type PriceRuleId,
} from '../shared/priceRules.js';
import { MONITOR_THRESHOLDS, type MonitorThresholds } from './thresholds.js';
import type {
  ChainInfo,
  ClientRow,
  FindingDraft,
  MappingInfo,
  MonitorInput,
  MonitorPhase,
  RawRow,
} from './types.js';

/** Bump when a rule's logic changes without a threshold change. */
export const RULES_LOGIC_VERSION = 4;

export type RuleGroup = 'captura' | 'listado' | 'repetidas' | 'promociones' | 'precios';

export interface RuleMeta {
  id: string;
  /** Short name, as in the plan's table (Spanish). */
  title: string;
  group: RuleGroup;
  /** What it marks, in words (Spanish), with the code defaults. */
  description: string;
  /** The description with the thresholds in use, for rules whose text quotes one. */
  describe?: (thresholds: MonitorThresholds) => string;
  /** Client request it comes from (#1…#8), if any. */
  request: string | null;
  /** 'immediate' = Telegram when its alert opens; 'summary' = only the daily summary. */
  notify: 'immediate' | 'summary';
  /** Severity of the rule's alerts (one per rule and chain). */
  severity: Severity;
  /** `alerts.type` of the rule's alerts. */
  alertType: 'data_quality' | 'price_anomaly';
  /** Passes that evaluate it. */
  phases: readonly MonitorPhase[];
}

export interface MonitorRule {
  meta: RuleMeta;
  /** Findings, or null when the input it needs was not loaded (rule skipped). */
  evaluate(input: MonitorInput, ctx: MonitorContext): FindingDraft[] | null;
}

const ALL_PHASES: readonly MonitorPhase[] = ['run', 'summary', 'backfill'];
const LIVE_PHASES: readonly MonitorPhase[] = ['run', 'summary'];

// =============================================================================
// Context: lookups shared by the rules
// =============================================================================

/** One day of a product in a chain, for rules that look at previous days. */
export interface DailyPoint {
  day: string;
  /** Representative row of the day: the latest one (highest ID). */
  row: ClientRow;
  /** Every client row of that day for the product in the chain (zones, sources). */
  rows: ClientRow[];
}

export interface MonitorContext {
  day: string;
  thresholds: MonitorThresholds;
  chain(id: string): ChainInfo | undefined;
  /** Display name of a product: the listado description, else a name from the day. */
  productLabel(ean: string | null, fallback?: string | null): string | null;
  /** History plus the evaluated day, one point per day, oldest first. */
  seriesFor(supermarketId: string, ean: string): DailyPoint[];
  /** Rows of the evaluated day for the same EAN in every chain. */
  rowsForEan(ean: string): ClientRow[];
}

function seriesKey(supermarketId: string, ean: string): string {
  return `${supermarketId}|${ean}`;
}

export function buildContext(
  input: MonitorInput,
  thresholds: MonitorThresholds = MONITOR_THRESHOLDS,
): MonitorContext {
  const chains = new Map(input.chains.map((c) => [c.id, c]));
  const nameByEan = new Map<string, string>();
  for (const row of [...input.history, ...input.rows]) {
    if (row.siteName && !nameByEan.has(row.ean)) nameByEan.set(row.ean, row.siteName);
  }
  for (const row of input.raw ?? []) {
    if (row.ean && row.productName && !nameByEan.has(row.ean)) nameByEan.set(row.ean, row.productName);
  }

  let seriesIndex: Map<string, Map<string, ClientRow[]>> | null = null;
  const buildSeries = (): Map<string, Map<string, ClientRow[]>> => {
    const index = new Map<string, Map<string, ClientRow[]>>();
    for (const row of [...input.history, ...input.rows]) {
      if (row.day > input.day) continue;
      const key = seriesKey(row.supermarketId, row.ean);
      let days = index.get(key);
      if (!days) index.set(key, (days = new Map()));
      const list = days.get(row.day) ?? [];
      list.push(row);
      days.set(row.day, list);
    }
    return index;
  };

  const rowsByEan = new Map<string, ClientRow[]>();
  for (const row of input.rows) {
    const list = rowsByEan.get(row.ean) ?? [];
    list.push(row);
    rowsByEan.set(row.ean, list);
  }

  return {
    day: input.day,
    thresholds,
    chain: (id) => chains.get(id),
    productLabel: (ean, fallback) => {
      if (ean) {
        const entry = input.catalog.get(ean);
        if (entry?.descriptionForms) return entry.descriptionForms;
        const name = nameByEan.get(ean);
        if (name) return name;
      }
      return fallback ?? null;
    },
    seriesFor: (supermarketId, ean) => {
      seriesIndex ??= buildSeries();
      const days = seriesIndex.get(seriesKey(supermarketId, ean));
      if (!days) return [];
      return [...days.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([day, rows]) => {
          const sorted = [...rows].sort((a, b) => a.id - b.id);
          return { day, row: sorted[sorted.length - 1]!, rows: sorted };
        });
    },
    rowsForEan: (ean) => rowsByEan.get(ean) ?? [],
  };
}

// =============================================================================
// Helpers
// =============================================================================

function money(n: number | null | undefined): string {
  if (n == null) return '—';
  return `$${n.toLocaleString('es-AR', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function pct(share: number): string {
  return `${Math.round(share * 100)} %`;
}

function shortDay(day: string): string {
  const [, m, d] = day.split('-');
  return `${d}/${m}`;
}

function quote(text: string): string {
  return `"${text}"`;
}

function addDays(day: string, delta: number): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function hasPrice(row: ClientRow): boolean {
  return row.status === 'ok' && (row.regular != null || row.offer1 != null || row.lowest != null);
}

/** One draft per (chain, product): the first row that fires wins, the rest are counted. */
function perProduct(
  ruleId: string,
  rows: ClientRow[],
  ctx: MonitorContext,
  judge: (row: ClientRow) => { reason: string; values: Record<string, unknown> } | null,
): FindingDraft[] {
  const out = new Map<string, FindingDraft>();
  for (const row of rows) {
    const key = seriesKey(row.supermarketId, row.ean);
    const existing = out.get(key);
    if (existing) {
      if (judge(row)) existing.values.rows = (existing.values.rows as number) + 1;
      continue;
    }
    const hit = judge(row);
    if (!hit) continue;
    out.set(key, {
      ruleId,
      supermarketId: row.supermarketId,
      productId: row.productId,
      ean: row.ean,
      subjectKey: row.productId ?? `ean:${row.ean}`,
      subjectLabel: ctx.productLabel(row.ean, row.siteName),
      reason: hit.reason,
      values: { ...hit.values, rows: 1, snapshot_id: row.id },
    });
  }
  return [...out.values()];
}

// =============================================================================
// Rules: Captura
// =============================================================================

const dayNotClosed: MonitorRule = {
  meta: {
    id: 'day_not_closed',
    title: 'Día sin cerrar o sin publicar',
    group: 'captura',
    description: 'La corrida del día sigue abierta o sin publicar en la pasada de control de las 10:00.',
    request: null,
    notify: 'immediate',
    severity: 'critical',
    alertType: 'data_quality',
    phases: ['summary'],
  },
  evaluate(input) {
    if (input.dailyRuns === null) return null;
    const runs = input.dailyRuns;
    if (runs.some((r) => r.reviewStatus === 'published')) return [];
    const main = runs.filter((r) => !r.isRecovery);
    const running = main.find((r) => r.status === 'running');
    const completed = main.find((r) => r.status === 'completed');
    let reason: string;
    let state: string;
    if (running) {
      state = 'running';
      reason = 'La corrida del día sigue abierta: el cliente no recibe la web hasta que cierre y se publique.';
    } else if (completed) {
      state = 'unpublished';
      reason = 'La corrida del día cerró pero no está publicada: el cliente no recibe la web hasta que se publique.';
    } else if (main.length > 0) {
      state = main[0]!.status;
      reason = `La corrida del día terminó en estado ${main[0]!.status} y no está publicada.`;
    } else {
      state = 'missing';
      reason = 'No hay corrida del día: ¿el orquestador está caído?';
    }
    const run = running ?? completed ?? main[0] ?? null;
    return [
      {
        ruleId: 'day_not_closed',
        supermarketId: null,
        productId: null,
        ean: null,
        subjectKey: 'daily-run',
        subjectLabel: 'Corrida del día',
        reason,
        values: {
          state,
          run_id: run?.id ?? null,
          status: run?.status ?? null,
          review_status: run?.reviewStatus ?? null,
          started_at: run?.startedAt ?? null,
        },
      },
    ];
  },
};

const priceGarbage: MonitorRule = {
  meta: {
    id: 'price_garbage',
    title: 'Precios basura en una cadena',
    group: 'captura',
    description:
      'Muchos precios reescritos como sin stock por la limpieza de anómalos: la web cambió algo.',
    request: null,
    notify: 'immediate',
    severity: 'warning',
    alertType: 'price_anomaly',
    phases: ALL_PHASES,
  },
  evaluate(input, ctx) {
    if (input.raw === null) return null;
    const { minRows, minShare } = ctx.thresholds.priceGarbage;
    const byChain = new Map<string, { scraped: number; suspect: RawRow[] }>();
    for (const row of input.raw) {
      if (row.runId === null) continue;
      const tally = byChain.get(row.supermarketId) ?? { scraped: 0, suspect: [] };
      tally.scraped += 1;
      if (row.suspect) tally.suspect.push(row);
      byChain.set(row.supermarketId, tally);
    }
    const out: FindingDraft[] = [];
    for (const [supermarketId, tally] of byChain) {
      const n = tally.suspect.length;
      if (n < minRows || n / tally.scraped < minShare) continue;
      out.push({
        ruleId: 'price_garbage',
        supermarketId,
        productId: null,
        ean: null,
        subjectKey: 'chain',
        subjectLabel: ctx.chain(supermarketId)?.name ?? supermarketId,
        reason: `La limpieza de anómalos dejó sin precio ${n} de ${tally.scraped} productos (${pct(n / tally.scraped)}): la web pudo cambiar algo.`,
        values: {
          suppressed: n,
          scraped: tally.scraped,
          share: Math.round((n / tally.scraped) * 1000) / 1000,
          samples: tally.suspect.slice(0, 5).map((r) => ({
            snapshot_id: r.id,
            ean: r.ean,
            name: r.productName,
            original: r.suspect!.original,
            baseline: r.suspect!.baseline,
            ratio: r.suspect!.ratio,
          })),
        },
      });
    }
    return out;
  },
};

const bankPromosZero: MonitorRule = {
  meta: {
    id: 'bank_promos_zero',
    title: 'Promociones bancarias en cero',
    group: 'captura',
    description:
      'Un proveedor de promociones bancarias que devolvió cero promociones sin error y dejó inactivas todas las suyas.',
    request: null,
    notify: 'immediate',
    severity: 'warning',
    alertType: 'data_quality',
    phases: LIVE_PHASES,
  },
  evaluate(input) {
    if (input.promoProviders === null) return null;
    return input.promoProviders
      .filter((p) => p.totalPromotions > 0 && p.activePromotions === 0)
      .map((p) => ({
        ruleId: 'bank_promos_zero',
        supermarketId: null,
        productId: null,
        ean: null,
        subjectKey: `provider:${p.id}`,
        subjectLabel: p.name,
        reason: `${p.name} no tiene ninguna promoción activa (tiene ${p.totalPromotions} guardadas)${
          p.lastRunAt ? `; la última lectura fue el ${shortDay(p.lastRunAt.slice(0, 10))}` : ''
        }: devolvió cero sin error.`,
        values: {
          provider_id: p.id,
          total_promotions: p.totalPromotions,
          active_promotions: p.activePromotions,
          last_run_at: p.lastRunAt,
        },
      }));
  },
};

// =============================================================================
// Rules: Faltantes y listado
// =============================================================================

type MissingReason = 'sin_mapeo' | 'falla' | 'sin_stock' | 'no_encontrado' | 'sin_precio';

const MISSING_REASON_TEXT: Record<MissingReason, string> = {
  sin_mapeo: 'no tiene un mapeo activo en la cadena',
  falla: 'falló la captura',
  sin_stock: 'la cadena lo muestra sin stock',
  no_encontrado: 'la cadena no lo encuentra o lo discontinuó',
  sin_precio: 'en stock sin precio',
};

const missing: MonitorRule = {
  meta: {
    id: 'missing',
    title: 'Faltante',
    group: 'listado',
    description:
      'Un EAN del listado que venía todos los días en una cadena y hoy no trajo precio, con el motivo: sin mapeo, falla, sin stock o no encontrado.',
    request: '#8',
    notify: 'summary',
    severity: 'info',
    alertType: 'data_quality',
    phases: ALL_PHASES,
  },
  evaluate(input, ctx) {
    const t = ctx.thresholds.missing;
    const windowStart = addDays(input.day, -t.windowDays);

    // Days each chain had prices, and days each (chain, EAN) had a price.
    const chainDays = new Map<string, Set<string>>();
    const productDays = new Map<string, Set<string>>();
    for (const row of input.history) {
      if (row.day < windowStart || row.day >= input.day || !hasPrice(row)) continue;
      if (!input.catalog.has(row.ean)) continue;
      let days = chainDays.get(row.supermarketId);
      if (!days) chainDays.set(row.supermarketId, (days = new Set()));
      days.add(row.day);
      const key = seriesKey(row.supermarketId, row.ean);
      let pdays = productDays.get(key);
      if (!pdays) productDays.set(key, (pdays = new Set()));
      pdays.add(row.day);
    }

    const todayByKey = new Map<string, ClientRow[]>();
    for (const row of input.rows) {
      const key = seriesKey(row.supermarketId, row.ean);
      const list = todayByKey.get(key) ?? [];
      list.push(row);
      todayByKey.set(key, list);
    }

    const productIdByEan = new Map<string, string>();
    for (const row of [...input.history, ...input.rows]) {
      if (row.productId) productIdByEan.set(row.ean, row.productId);
    }
    const mappingsByKey = new Map<string, MappingInfo[]>();
    for (const m of input.mappings ?? []) {
      const key = `${m.supermarketId}|${m.productId}`;
      const list = mappingsByKey.get(key) ?? [];
      list.push(m);
      mappingsByKey.set(key, list);
    }

    const classify = (
      supermarketId: string,
      ean: string,
    ): { reason: MissingReason; errorTypes: string[] } => {
      const today = todayByKey.get(seriesKey(supermarketId, ean)) ?? [];
      if (today.some((r) => r.status === 'out_of_stock')) return { reason: 'sin_stock', errorTypes: [] };
      if (today.some((r) => r.status === 'not_found' || r.status === 'delisted')) {
        return { reason: 'no_encontrado', errorTypes: [] };
      }
      if (today.some((r) => r.status === 'no_price')) return { reason: 'sin_precio', errorTypes: [] };
      const productId = productIdByEan.get(ean);
      if (input.mappings !== null && productId) {
        const maps = mappingsByKey.get(`${supermarketId}|${productId}`) ?? [];
        if (maps.length === 0) return { reason: 'sin_mapeo', errorTypes: [] };
        const errorTypes = new Set<string>();
        for (const m of maps) {
          const outcome = input.jobOutcomes?.get(m.id);
          if (outcome?.status === 'failed') errorTypes.add(outcome.errorType ?? 'unknown');
          if (outcome?.errorType === 'product_not_found') {
            return { reason: 'no_encontrado', errorTypes: ['product_not_found'] };
          }
        }
        return { reason: 'falla', errorTypes: [...errorTypes] };
      }
      return { reason: 'falla', errorTypes: [] };
    };

    const out: FindingDraft[] = [];
    for (const [supermarketId, days] of chainDays) {
      if (days.size < t.minChainDays) continue;
      const expected: string[] = [];
      for (const [key, pdays] of productDays) {
        if (!key.startsWith(`${supermarketId}|`)) continue;
        if ([...days].every((d) => pdays.has(d))) expected.push(key.slice(supermarketId.length + 1));
      }
      const absent = expected.filter(
        (ean) => !(todayByKey.get(seriesKey(supermarketId, ean)) ?? []).some(hasPrice),
      );
      if (absent.length === 0) continue;

      if (absent.length >= t.chainOutageMin && absent.length / expected.length >= t.chainOutageShare) {
        const byReason: Record<string, number> = {};
        for (const ean of absent) {
          const { reason } = classify(supermarketId, ean);
          byReason[reason] = (byReason[reason] ?? 0) + 1;
        }
        out.push({
          ruleId: 'missing',
          supermarketId,
          productId: null,
          ean: null,
          subjectKey: 'chain',
          subjectLabel: ctx.chain(supermarketId)?.name ?? supermarketId,
          reason: `Faltan ${absent.length} de los ${expected.length} productos que la cadena trae todos los días: está caída o no corrió (ver incidentes).`,
          values: { missing: absent.length, expected: expected.length, by_reason: byReason, eans: absent.slice(0, 20) },
        });
        continue;
      }

      for (const ean of absent) {
        const { reason, errorTypes } = classify(supermarketId, ean);
        const productId = productIdByEan.get(ean) ?? null;
        const errors = errorTypes.length > 0 ? ` (${errorTypes.join(', ')})` : '';
        out.push({
          ruleId: 'missing',
          supermarketId,
          productId,
          ean,
          subjectKey: productId ?? `ean:${ean}`,
          subjectLabel: ctx.productLabel(ean),
          reason: `Venía con precio los últimos ${days.size} días y hoy no: ${MISSING_REASON_TEXT[reason]}${errors}.`,
          values: { cause: reason, error_types: errorTypes, days_with_price: days.size },
        });
      }
    }
    return out;
  },
};

const offCatalog: MonitorRule = {
  meta: {
    id: 'off_catalog',
    title: 'Fuera del listado',
    group: 'listado',
    description:
      'Un producto con precio que no está en el listado: no llega al cliente, pero queda a la vista del equipo.',
    request: '#8',
    notify: 'summary',
    severity: 'info',
    alertType: 'data_quality',
    phases: ALL_PHASES,
  },
  evaluate(input, ctx) {
    if (input.raw === null) return null;
    const out = new Map<string, FindingDraft>();
    for (const row of input.raw) {
      if (!row.ean || input.catalog.has(row.ean)) continue;
      if (!row.mappingActive || row.status !== 'ok' || !(row.price && row.price > 0)) continue;
      if (ctx.chain(row.supermarketId)?.isActive === false) continue;
      const key = seriesKey(row.supermarketId, row.ean);
      if (out.has(key)) continue;
      out.set(key, {
        ruleId: 'off_catalog',
        supermarketId: row.supermarketId,
        productId: row.productId,
        ean: row.ean,
        subjectKey: row.productId,
        subjectLabel: row.productName,
        reason: 'Tiene precio y su EAN no está en el listado ni en los agregados.',
        values: { price: row.price, name: row.productName, external_id: row.externalId, snapshot_id: row.id },
      });
    }
    return [...out.values()];
  },
};

const nameMismatch: MonitorRule = {
  meta: {
    id: 'name_mismatch',
    title: 'Nombre que no coincide',
    group: 'listado',
    description:
      'El nombre en la cadena no trae la marca del listado, o su tamaño no es el del formato del listado.',
    request: '#4 y #8',
    notify: 'summary',
    severity: 'info',
    alertType: 'data_quality',
    phases: ALL_PHASES,
  },
  evaluate(input, ctx) {
    const t = ctx.thresholds.nameMismatch;
    const verdicts = new Map<number, NameVerdict>();
    const byEan = new Map<string, ClientRow[]>();
    for (const row of input.rows) {
      const entry = input.catalog.get(row.ean);
      if (!entry || !row.siteName) continue;
      verdicts.set(row.id, judgeName(row, entry, t));
      const list = byEan.get(row.ean) ?? [];
      list.push(row);
      byEan.set(row.ean, list);
    }
    // Share of the other chains whose name agrees with the listado, per aspect.
    const peerAgreement = (row: ClientRow, aspect: 'brandOk' | 'sizeOk'): number | null => {
      const byChain = new Map<string, boolean>();
      for (const other of byEan.get(row.ean) ?? []) {
        if (other.supermarketId === row.supermarketId) continue;
        const ok = verdicts.get(other.id)?.[aspect];
        if (ok == null) continue;
        byChain.set(other.supermarketId, (byChain.get(other.supermarketId) ?? false) || ok);
      }
      if (byChain.size === 0) return null;
      return [...byChain.values()].filter(Boolean).length / byChain.size;
    };
    const peersAgree = (row: ClientRow, aspect: 'brandOk' | 'sizeOk') => {
      const share = peerAgreement(row, aspect);
      return share === null || share >= t.minPeerAgreement;
    };

    return perProduct('name_mismatch', input.rows, ctx, (row) => {
      const v = verdicts.get(row.id);
      if (!v) return null;
      const entry = input.catalog.get(row.ean)!;
      const problems: string[] = [];
      const values: Record<string, unknown> = {
        name: row.siteName,
        listado_brand: entry.brand || null,
        listado_format: entry.format || null,
      };
      if (v.brandOk === false && peersAgree(row, 'brandOk')) {
        problems.push(`no dice la marca ${entry.brand}`);
        values.brand_missing = true;
      }
      if (v.sizeOk === false && v.listadoSize && peersAgree(row, 'sizeOk')) {
        problems.push(`dice ${v.nameSizes.map(formatSize).join(' / ')} y el listado ${formatSize(v.listadoSize)}`);
        values.size_mismatch = true;
        values.name_sizes = v.nameSizes.map(formatSize);
      }
      if (problems.length === 0) return null;
      return {
        reason: `El nombre en la cadena (${quote(row.siteName!)}) ${problems.join(', y ')}.`,
        values,
      };
    });
  },
};

interface NameVerdict {
  /** Null: nothing to judge (no brand in the listado, or a flyer name). */
  brandOk: boolean | null;
  sizeOk: boolean | null;
  listadoSize: Size | null;
  /** The name's sizes in the listado's unit. */
  nameSizes: Size[];
}

/**
 * Flyer names come from the AI reading of a page whose brand is often a
 * heading ("Común, caja 15 bot. 1 lt." under ODEX): the brand is not judged
 * there, only the size.
 */
const FLYER_SOURCES = new Set(['revista', 'revista-carry-forward']);

function judgeName(
  row: ClientRow,
  entry: { brand: string; format: string },
  t: MonitorThresholds['nameMismatch'],
): NameVerdict {
  const name = row.siteName ?? '';
  const flyer = row.raw?.source ? FLYER_SOURCES.has(row.raw.source) : false;
  const brandOk = t.checkBrand && entry.brand && !flyer ? nameHasBrand(name, entry.brand) : null;
  const listadoSize = t.checkSize ? parseFormatSize(entry.format) : null;
  let sizeOk: boolean | null = null;
  let nameSizes: Size[] = [];
  if (listadoSize) {
    const sizes = parseNameSizes(name);
    sizeOk = sizeMatches(listadoSize, sizes, t.sizeTolerancePct);
    nameSizes = sizes.filter((s) => s.unit === listadoSize.unit);
  }
  return { brandOk, sizeOk, listadoSize, nameSizes };
}

/** Spelling the listado uses for each normalized brand / category, when it uses exactly one. */
function listadoSpellings(
  catalog: MonitorInput['catalog'],
  field: 'brand' | 'category',
): Map<string, string> {
  const seen = new Map<string, Set<string>>();
  for (const entry of catalog.values()) {
    const value = (entry[field] ?? '').trim();
    if (!value) continue;
    const key = normalizeText(value);
    let set = seen.get(key);
    if (!set) seen.set(key, (set = new Set()));
    set.add(value);
  }
  const out = new Map<string, string>();
  for (const [key, set] of seen) if (set.size === 1) out.set(key, [...set][0]!);
  return out;
}

const labels: MonitorRule = {
  meta: {
    id: 'labels',
    title: 'Etiquetas',
    group: 'listado',
    description: 'Marca o categoría vacías, o escritas de más de una manera ("Ayudin" y "AYUDÍN").',
    request: '#4',
    notify: 'summary',
    severity: 'info',
    alertType: 'data_quality',
    phases: ALL_PHASES,
  },
  evaluate(input, ctx) {
    // One label per EAN: it comes from the product, the same in every chain.
    const byEan = new Map<string, ClientRow>();
    for (const row of input.rows) if (!byEan.has(row.ean)) byEan.set(row.ean, row);

    const problems = new Map<string, { texts: string[]; values: Record<string, unknown> }>();
    const note = (ean: string, text: string, key: string, value: unknown) => {
      const p = problems.get(ean) ?? { texts: [], values: {} };
      p.texts.push(text);
      p.values[key] = value;
      problems.set(ean, p);
    };

    for (const field of ['brand', 'category'] as const) {
      const fieldName = field === 'brand' ? 'Marca' : 'Categoría';
      const listado = listadoSpellings(input.catalog, field);
      const groups = new Map<string, Map<string, string[]>>();
      for (const [ean, row] of byEan) {
        const value = (row[field] ?? '').trim();
        if (!value) {
          note(ean, `${fieldName} vacía`, `${field}_empty`, true);
          continue;
        }
        const key = normalizeText(value);
        let spellings = groups.get(key);
        if (!spellings) groups.set(key, (spellings = new Map()));
        const eans = spellings.get(value) ?? [];
        eans.push(ean);
        spellings.set(value, eans);
      }
      for (const [key, spellings] of groups) {
        const official = listado.get(key);
        if (spellings.size === 1 && (!official || spellings.has(official))) continue;
        const canonical =
          official ??
          [...spellings.entries()].sort(
            (a, b) => b[1].length - a[1].length || (a[0] === a[0].toUpperCase() ? -1 : 1),
          )[0]![0];
        const variants = Object.fromEntries([...spellings].map(([s, e]) => [s, e.length]));
        for (const [spelling, eans] of spellings) {
          if (spelling === canonical) continue;
          for (const ean of eans) {
            note(ean, `${fieldName} ${quote(spelling)} escrita distinto que ${quote(canonical)}`, `${field}_variant`, {
              value: spelling,
              canonical,
              variants,
            });
          }
        }
      }
    }

    return [...problems.entries()].map(([ean, p]) => {
      const row = byEan.get(ean)!;
      return {
        ruleId: 'labels',
        supermarketId: null,
        productId: row.productId,
        ean,
        subjectKey: row.productId ?? `ean:${ean}`,
        subjectLabel: ctx.productLabel(ean, row.siteName),
        reason: `${p.texts.join('; ')}.`,
        values: { ...p.values, brand: row.brand, category: row.category },
      };
    });
  },
};

// =============================================================================
// Rules: Filas repetidas
// =============================================================================

const duplicateRows: MonitorRule = {
  meta: {
    id: 'duplicate_rows',
    title: 'Dos filas',
    group: 'repetidas',
    description: 'Dos filas del mismo producto, cadena, día, zona y fuente en la vista del cliente.',
    request: '#3',
    notify: 'summary',
    severity: 'info',
    alertType: 'data_quality',
    phases: ALL_PHASES,
  },
  evaluate(input, ctx) {
    // Within a source: the client gets one row per product, chain, day, zone
    // and source (plan 3), so a web and an in-store row of a day are not a repeat.
    const groups = new Map<string, ClientRow[]>();
    for (const row of input.rows) {
      const key = `${row.supermarketId}|${row.ean}|${row.zone ?? ''}|${row.fuente}`;
      const list = groups.get(key) ?? [];
      list.push(row);
      groups.set(key, list);
    }
    const out = new Map<string, FindingDraft>();
    for (const rows of groups.values()) {
      if (rows.length < 2) continue;
      const first = rows[0]!;
      const key = seriesKey(first.supermarketId, first.ean);
      const zone = first.zone ?? 'sin zona';
      const where = `${zone} (${first.fuente || 'sin fuente'})`;
      const detail = {
        zone: first.zone,
        fuente: first.fuente,
        rows: rows.map((r) => ({
          snapshot_id: r.id,
          name: r.siteName,
          status: r.status,
          regular: r.regular,
          offer_1: r.offer1,
        })),
      };
      const existing = out.get(key);
      if (existing) {
        (existing.values.zones as unknown[]).push(detail);
        existing.reason += ` ${rows.length} en ${where}.`;
        continue;
      }
      out.set(key, {
        ruleId: 'duplicate_rows',
        supermarketId: first.supermarketId,
        productId: first.productId,
        ean: first.ean,
        subjectKey: first.productId ?? `ean:${first.ean}`,
        subjectLabel: ctx.productLabel(first.ean, first.siteName),
        reason: `${rows.length} filas el mismo día en ${where}: ${rows
          .map((r) => money(r.regular ?? r.lowest))
          .join(' y ')}.`,
        values: { zones: [detail] },
      });
    }
    return [...out.values()];
  },
};

/** A web mapping: not a synthetic in-store or flyer one (src/discovery/origins.ts). */
export function isWebMapping(externalId: string): boolean {
  return !externalId.startsWith('instore-') && !externalId.startsWith('revista-');
}

const duplicateMappings: MonitorRule = {
  meta: {
    id: 'duplicate_mappings',
    title: 'Dos mapeos',
    group: 'repetidas',
    description:
      'Dos mapeos web activos del mismo producto en una cadena. La base deja de admitirlos con la migración 042.',
    request: '#3',
    notify: 'summary',
    severity: 'info',
    alertType: 'data_quality',
    phases: ALL_PHASES,
  },
  evaluate(input, ctx) {
    if (input.mappings === null) return null;
    const dayEnd = `${input.day}T23:59:59.999Z`;
    const groups = new Map<string, MappingInfo[]>();
    for (const m of input.mappings) {
      if (!isWebMapping(m.externalId) || m.createdAt > dayEnd) continue;
      const key = `${m.supermarketId}|${m.productId}`;
      const list = groups.get(key) ?? [];
      list.push(m);
      groups.set(key, list);
    }
    const eanByProduct = new Map<string, string>();
    for (const row of [...input.history, ...input.rows]) {
      if (row.productId) eanByProduct.set(row.productId, row.ean);
    }
    for (const row of input.raw ?? []) if (row.ean) eanByProduct.set(row.productId, row.ean);

    const out: FindingDraft[] = [];
    for (const maps of groups.values()) {
      if (maps.length < 2) continue;
      const first = maps[0]!;
      const ean = eanByProduct.get(first.productId) ?? null;
      out.push({
        ruleId: 'duplicate_mappings',
        supermarketId: first.supermarketId,
        productId: first.productId,
        ean,
        subjectKey: first.productId,
        subjectLabel: ctx.productLabel(ean),
        reason: `${maps.length} mapeos web activos del mismo producto: ${maps
          .map((m) => m.externalId)
          .join(', ')}.`,
        values: {
          mappings: maps.map((m) => ({ id: m.id, external_id: m.externalId, url: m.externalUrl })),
        },
      });
    }
    return out;
  },
};

// =============================================================================
// Rules: Promociones
// =============================================================================

const promosDisappeared: MonitorRule = {
  meta: {
    id: 'promos_disappeared',
    title: 'Promociones que desaparecen',
    group: 'promociones',
    description:
      'Una cadena que suele tener ofertas y hoy no tiene ninguna, o muchas menos. Es el cálculo del recuadro de promociones por cadena de Publicación.',
    request: '#1 y #5',
    notify: 'immediate',
    severity: 'warning',
    alertType: 'data_quality',
    phases: ALL_PHASES,
  },
  evaluate(input, ctx) {
    if (input.promoObservations === null) return null;
    const { today, history } = input.promoObservations;
    const verdict = judgePromoHealth(input.day, today, history, ctx.thresholds.promosDisappeared);
    return verdict.chains.map((c) => ({
      ruleId: 'promos_disappeared',
      supermarketId: c.supermarket_id,
      productId: null,
      ean: null,
      subjectKey: 'chain',
      subjectLabel: c.name,
      reason:
        c.reason === 'none_today'
          ? `Suele tener ofertas en el ${c.share_baseline_pct} % de los productos y hoy no tiene ninguna (${c.priced_today} con precio).`
          : `Hoy tiene ofertas en el ${c.share_today_pct} % de los productos; lo habitual es ${c.share_baseline_pct} % (${c.drop_pct} % menos).`,
      values: { ...c },
    }));
  },
};

/** What kind of secondary promotion a Promoción_1 text is, or null for a product deal. */
function secondaryKind(text: string): 'tarjeta' | 'fidelidad' | null {
  const promo = { type: 'unknown' as const, description: text };
  // "Tarjeta Mi Carrefour" is a card first.
  if (isPaymentPromo(promo)) return 'tarjeta';
  if (isLoyaltyPromo(promo)) return 'fidelidad';
  return null;
}

/**
 * A secondary promotion (card, payment method or loyalty program) never goes
 * in Promoción_1: it goes in Promoción_2, and Promoción_1 stays empty when the
 * product has no deal of its own (src/adapters/promoOrder.ts). The id keeps
 * its first name so open findings and alert keys carry on.
 */
const cardInPromo1: MonitorRule = {
  meta: {
    id: 'card_in_promo1',
    title: 'Tarjeta o fidelidad en Promoción_1',
    group: 'promociones',
    description:
      'Promoción_1 trae una promoción de tarjeta, de medio de pago o de un programa de fidelidad (Mi Crf), que va en Promoción_2.',
    request: '#1',
    notify: 'summary',
    severity: 'info',
    alertType: 'data_quality',
    phases: ALL_PHASES,
  },
  evaluate(input, ctx) {
    return perProduct('card_in_promo1', input.rows, ctx, (row) => {
      const kind = row.promo1 ? secondaryKind(row.promo1) : null;
      if (!row.promo1 || kind === null) return null;
      const what = kind === 'tarjeta' ? 'de tarjeta o medio de pago' : 'de fidelidad';
      return {
        reason: `Promoción_1 trae una promoción ${what}: ${quote(row.promo1)}${
          row.promo2 ? `; Promoción_2: ${quote(row.promo2)}` : ''
        }.`,
        values: { promotion_1: row.promo1, promotion_2: row.promo2, kind, zone: row.zone },
      };
    });
  },
};

const promoWithoutPrice: MonitorRule = {
  meta: {
    id: 'promo_without_price',
    title: 'Promoción sin precio',
    group: 'promociones',
    description:
      'Promoción_1 o Promoción_2 con texto y su Precio_c/Oferta vacío: cada promoción va con su precio, también las de tarjeta y de clientes.',
    request: '#1',
    notify: 'summary',
    severity: 'info',
    alertType: 'data_quality',
    phases: ALL_PHASES,
  },
  evaluate(input, ctx) {
    return perProduct('promo_without_price', input.rows, ctx, (row) => {
      if (row.status !== 'ok') return null;
      const missing = [
        row.promo1 && row.offer1 == null ? { slot: 1, promo: row.promo1 } : null,
        row.promo2 && row.offer2 == null ? { slot: 2, promo: row.promo2 } : null,
      ].filter((m): m is { slot: number; promo: string } => m !== null);
      if (missing.length === 0) return null;
      return {
        reason: `${missing
          .map((m) => `Promoción_${m.slot} ${quote(m.promo)} va sin Precio_c/Oferta ${m.slot}`)
          .join('; ')} (regular ${money(row.regular)}).`,
        values: {
          promotion_1: row.promo1,
          promotion_2: row.promo2,
          slots: missing.map((m) => m.slot),
          regular: row.regular,
          zone: row.zone,
        },
      };
    });
  },
};

const unparsedOffer: MonitorRule = {
  meta: {
    id: 'unparsed_offer',
    title: 'Ofertas en La Reina o La Genovesa',
    group: 'promociones',
    description:
      'Alguna de las dos empieza a publicar ofertas: la web muestra una oferta que el adaptador todavía no lee.',
    request: '#5',
    notify: 'immediate',
    severity: 'warning',
    alertType: 'data_quality',
    phases: ALL_PHASES,
  },
  evaluate(input, ctx) {
    if (input.raw === null) return null;
    const out = new Map<string, FindingDraft>();
    for (const row of input.raw) {
      if (!row.unparsedOffer) continue;
      const key = `${row.supermarketId}|${row.productId}`;
      if (out.has(key)) continue;
      out.set(key, {
        ruleId: 'unparsed_offer',
        supermarketId: row.supermarketId,
        productId: row.productId,
        ean: row.ean,
        subjectKey: row.productId,
        subjectLabel: ctx.productLabel(row.ean, row.productName),
        reason: `${ctx.chain(row.supermarketId)?.name ?? row.supermarketId} publica una oferta que el adaptador no lee: ${row.unparsedOffer.detail || row.unparsedOffer.kind}.`,
        values: { kind: row.unparsedOffer.kind, detail: row.unparsedOffer.detail, snapshot_id: row.id },
      });
    }
    return [...out.values()];
  },
};

// =============================================================================
// Rules: Precios, decision 3 (from the raw_data marks of the evaluated day)
// =============================================================================

const REGULAR_REASON_TEXT: Record<string, string> = {
  flyer_single_price: 'el folleto trae un solo precio',
  offer_badge: 'la web muestra un cartel de oferta sin precio ni tachado',
  drop_without_struck: 'el precio bajó sin tachado ni promoción, y se revisó como oferta',
  page_unread: 'no se pudo leer la página con el precio tachado y el precio bajó',
  manual_offer: 'se cargó a mano solo el precio con oferta',
};

const regularFromHistory: MonitorRule = {
  meta: {
    id: 'regular_from_history',
    title: 'Regular de días atrás o vacío',
    group: 'precios',
    description:
      'La fuente mostró solo la oferta, y la fila lleva el último regular de los 30 días anteriores o va sin regular.',
    request: '#2',
    notify: 'summary',
    severity: 'info',
    alertType: 'data_quality',
    phases: ALL_PHASES,
  },
  evaluate(input, ctx) {
    if (input.raw === null) return null;
    return perProduct('regular_from_history', input.rows, ctx, (row) => {
      const raw = row.raw;
      if (!raw) return null;
      const offer = row.offer1 ?? row.lowest;
      if (raw.regularFromHistory) {
        const r = raw.regularFromHistory;
        const why = REGULAR_REASON_TEXT[r.reason] ?? r.reason;
        return {
          reason: `${why[0]!.toUpperCase()}${why.slice(1)} (${money(offer)}): Precio_Regular lleva el regular del ${shortDay(
            r.scraped_at.slice(0, 10),
          )} (${money(r.regular)}).`,
          values: { kind: 'from_history', regular_from_history: r, offer, source: raw.source },
        };
      }
      if (raw.regularMissing) {
        return {
          reason: `La fuente mostró solo la oferta (${money(offer)}) y no hay un regular de los últimos 30 días: Precio_Regular va vacío.`,
          values: { kind: 'missing', offer, source: raw.source },
        };
      }
      return null;
    });
  },
};

/** What a series rule returns for one product in one chain. */
export interface SeriesVerdict {
  reason: string;
  values: Record<string, unknown>;
}

export interface SeriesJudgeContext {
  day: string;
  supermarketId: string;
  ean: string;
  canal: string;
  /** Rows of the same EAN in the other chains on the evaluated day. */
  peers: ClientRow[];
  thresholds: MonitorThresholds;
}

/**
 * Build a rule that judges each product's daily series in each chain: the
 * previous `historyDays` of the client view plus the evaluated day. `judge`
 * gets the series oldest first; its last point is the evaluated day. Pure
 * functions over the series (src/shared/priceRules.ts) plug in here.
 */
export function seriesRule(
  meta: RuleMeta,
  judge: (series: DailyPoint[], ctx: SeriesJudgeContext) => SeriesVerdict | null,
): MonitorRule {
  return {
    meta,
    evaluate(input, ctx) {
      const out: FindingDraft[] = [];
      const seen = new Set<string>();
      for (const row of input.rows) {
        const key = seriesKey(row.supermarketId, row.ean);
        if (seen.has(key)) continue;
        seen.add(key);
        const series = ctx.seriesFor(row.supermarketId, row.ean);
        if (series.length === 0 || series[series.length - 1]!.day !== input.day) continue;
        const verdict = judge(series, {
          day: input.day,
          supermarketId: row.supermarketId,
          ean: row.ean,
          canal: row.canal,
          peers: ctx.rowsForEan(row.ean).filter((r) => r.supermarketId !== row.supermarketId),
          thresholds: ctx.thresholds,
        });
        if (!verdict) continue;
        out.push({
          ruleId: meta.id,
          supermarketId: row.supermarketId,
          productId: row.productId,
          ean: row.ean,
          subjectKey: row.productId ?? `ean:${row.ean}`,
          subjectLabel: ctx.productLabel(row.ean, row.siteName),
          reason: verdict.reason,
          values: verdict.values,
        });
      }
      return out;
    },
  };
}

// =============================================================================
// Catalog and evaluation
// =============================================================================

/** Every rule, in the order of the plan's table (3.3). */
// =============================================================================
// Rules: Precios shared with the price history (src/shared/priceRules.ts)
// =============================================================================

/** A client row as the price rules read it. History rows carry no raw_data marks. */
export function pricePointOf(row: ClientRow): PricePoint {
  return {
    date: row.day,
    available: row.status === 'ok',
    regular: row.regular,
    offer: row.offer1,
    offer2: row.offer2,
    lowest: row.lowest,
    source: priceSourceOf(row.raw?.source ?? null),
    promotions: [row.promo1, row.promo2],
    regularFromHistory: parseInferredRegular(row.raw?.regularFromHistory ?? null),
    regularMissing: row.raw?.regularMissing ?? false,
  };
}

/**
 * The series in the zone of the evaluated day's row, one point per day. An
 * in-store visit in another zone is another price, not a jump (the price
 * history splits its series by zone for the same reason).
 */
function sameZonePoints(series: DailyPoint[]): PricePoint[] {
  const zone = series[series.length - 1]!.row.zone ?? null;
  const points: PricePoint[] = [];
  for (const point of series) {
    let pick: ClientRow | null = null;
    for (const row of point.rows) {
      if ((row.zone ?? null) !== zone) continue;
      if (!pick || row.id > pick.id) pick = row;
    }
    if (pick) points.push(pricePointOf(pick));
  }
  return points;
}

function priceVerdict(flag: PriceFlag): SeriesVerdict {
  return {
    reason: describePriceFlag(flag),
    values: {
      value: flag.value,
      reference: flag.reference,
      change_pct: flag.changePct,
      reference_date: flag.referenceDate,
      ...(flag.detail ?? {}),
    },
  };
}

/** "20 %", "12,5 %": a threshold in a rule's description. */
function fmtThresholdPct(pct: number): string {
  return `${String(pct).replace('.', ',')} %`;
}

const CHAINS_IN_WORDS = ['una', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez'];

/** "una", "dos"…: a count of chains in words, digits past ten. */
function chainsInWords(n: number): string {
  return CHAINS_IN_WORDS[n - 1] ?? String(n);
}

/** A single-series price rule, judged on the evaluated day only. */
function priceSeriesRule(meta: RuleMeta, ruleId: PriceRuleId): MonitorRule {
  return seriesRule(meta, (series, ctx) => {
    const flag = evaluateSeries(sameZonePoints(series), ctx.thresholds.prices).find(
      (f) => f.rule === ruleId && f.date === ctx.day,
    );
    return flag ? priceVerdict(flag) : null;
  });
}

const regularJump = priceSeriesRule(
  {
    id: 'regular_jump',
    title: 'Salto del regular',
    group: 'precios',
    description: 'El regular cambia más de un 20 % contra el último día con regular, para arriba o para abajo.',
    describe: (t) =>
      `El regular cambia más de un ${fmtThresholdPct(t.prices.jumpPct)} contra el último día con regular, para arriba o para abajo.`,
    request: '#7',
    notify: 'summary',
    severity: 'info',
    alertType: 'data_quality',
    phases: ALL_PHASES,
  },
  'regular_jump',
);

const regularDropWithoutOffer = priceSeriesRule(
  {
    id: 'regular_drop_without_offer',
    title: 'Regular que baja sin oferta',
    group: 'precios',
    description:
      'El regular baja más de un 10 % sin precio tachado, oferta ni promoción del producto: puede ser una oferta que la fuente no muestra como tal.',
    describe: (t) =>
      `El regular baja más de un ${fmtThresholdPct(t.prices.dropPct)} sin precio tachado, oferta ni promoción del producto: puede ser una oferta que la fuente no muestra como tal.`,
    request: '#2',
    notify: 'summary',
    severity: 'info',
    alertType: 'data_quality',
    phases: ALL_PHASES,
  },
  'regular_drop_without_offer',
);

const offerNotBelowRegular = priceSeriesRule(
  {
    id: 'offer_not_below_regular',
    title: 'Oferta y regular invertidos',
    group: 'precios',
    description: 'Precio_c/Oferta 1 o 2 es igual al regular o mayor.',
    request: '#2',
    notify: 'summary',
    severity: 'info',
    alertType: 'data_quality',
    phases: ALL_PHASES,
  },
  'offer_not_below_regular',
);

const farFromPeers = seriesRule(
  {
    id: 'far_from_peers',
    title: 'Lejos de las otras cadenas',
    group: 'precios',
    description:
      'El regular (o el precio más bajo, si no hay regular) está a un 50 % o más de la mediana de las otras cadenas del mismo canal, con al menos dos para comparar.',
    describe: (t) =>
      `El regular (o el precio más bajo, si no hay regular) está a un ${fmtThresholdPct(t.prices.peerDeviationPct)} o más de la mediana de las otras cadenas del mismo canal, con al menos ${chainsInWords(t.prices.minPeers)} para comparar.`,
    request: '#7',
    notify: 'summary',
    severity: 'info',
    alertType: 'data_quality',
    phases: ALL_PHASES,
  },
  (series, ctx) => {
    const price = peerPrice(pricePointOf(series[series.length - 1]!.row));
    if (price === null) return null;
    const family = channelFamily(ctx.canal);
    // One vote per chain: its latest row of the day.
    const byChain = new Map<string, ClientRow>();
    for (const row of ctx.peers) {
      if (channelFamily(row.canal) !== family) continue;
      const current = byChain.get(row.supermarketId);
      if (!current || row.id > current.id) byChain.set(row.supermarketId, row);
    }
    const peers: number[] = [];
    for (const row of byChain.values()) {
      const p = peerPrice(pricePointOf(row));
      if (p !== null) peers.push(p);
    }
    const { peerDeviationPct, minPeers } = ctx.thresholds.prices;
    const flag = checkFarFromPeers(ctx.day, price, peers, { peerDeviationPct, minPeers });
    return flag ? priceVerdict(flag) : null;
  },
);

export const MONITOR_RULES: readonly MonitorRule[] = [
  dayNotClosed,
  priceGarbage,
  bankPromosZero,
  missing,
  offCatalog,
  nameMismatch,
  labels,
  duplicateRows,
  duplicateMappings,
  promosDisappeared,
  cardInPromo1,
  promoWithoutPrice,
  unparsedOffer,
  regularJump,
  regularDropWithoutOffer,
  regularFromHistory,
  offerNotBelowRegular,
  farFromPeers,
];

export function ruleMeta(id: string, rules: readonly MonitorRule[] = MONITOR_RULES): RuleMeta | undefined {
  return rules.find((r) => r.meta.id === id)?.meta;
}

/** What a rule marks, with the thresholds in use. */
export function ruleDescription(meta: RuleMeta, thresholds: MonitorThresholds = MONITOR_THRESHOLDS): string {
  return meta.describe ? meta.describe(thresholds) : meta.description;
}

function computeVersion(rules: readonly MonitorRule[], thresholds: MonitorThresholds): string {
  const hash = createHash('sha256')
    .update(JSON.stringify({ rules: rules.map((r) => r.meta.id), thresholds }))
    .digest('hex')
    .slice(0, 8);
  return `${RULES_LOGIC_VERSION}.${hash}`;
}

/**
 * The rules version of a pass with these thresholds: logic version + a hash
 * of the rule list and the thresholds. Stored on the pass and its findings,
 * so a threshold changed from the panel shows on what is marked after it.
 */
export function monitorRulesVersion(
  thresholds: MonitorThresholds,
  rules: readonly MonitorRule[] = MONITOR_RULES,
): string {
  return computeVersion(rules, thresholds);
}

/**
 * The version with the code defaults of thresholds.ts. A pass uses
 * monitorRulesVersion(effective thresholds): the same while monitor_settings
 * holds the seed values.
 */
export const MONITOR_RULES_VERSION = computeVersion(MONITOR_RULES, MONITOR_THRESHOLDS);

export interface EvaluationResult {
  version: string;
  /** Rules that ran: their open findings not in `findings` are resolved. */
  evaluated: string[];
  /** Rules not run in this pass (other phase, or their input was not loaded). */
  skipped: string[];
  /** Rules that threw: treated as skipped. */
  errors: Array<{ ruleId: string; message: string }>;
  findings: FindingDraft[];
}

export function findingKey(f: Pick<FindingDraft, 'ruleId' | 'supermarketId' | 'subjectKey'>): string {
  return `${f.ruleId}|${f.supermarketId ?? ''}|${f.subjectKey}`;
}

/** Run every rule of the phase over one day. One rule failing does not stop the others. */
export function evaluateRules(
  input: MonitorInput,
  opts: {
    phase: MonitorPhase;
    rules?: readonly MonitorRule[];
    thresholds?: MonitorThresholds;
    only?: ReadonlySet<string>;
  },
): EvaluationResult {
  const rules = opts.rules ?? MONITOR_RULES;
  const thresholds = opts.thresholds ?? MONITOR_THRESHOLDS;
  const ctx = buildContext(input, thresholds);
  const result: EvaluationResult = {
    version: computeVersion(rules, thresholds),
    evaluated: [],
    skipped: [],
    errors: [],
    findings: [],
  };
  const seen = new Set<string>();
  for (const rule of rules) {
    const { id } = rule.meta;
    if (!rule.meta.phases.includes(opts.phase) || (opts.only && !opts.only.has(id))) {
      result.skipped.push(id);
      continue;
    }
    let drafts: FindingDraft[] | null;
    try {
      drafts = rule.evaluate(input, ctx);
    } catch (err) {
      result.errors.push({ ruleId: id, message: err instanceof Error ? err.message : String(err) });
      result.skipped.push(id);
      continue;
    }
    if (drafts === null) {
      result.skipped.push(id);
      continue;
    }
    result.evaluated.push(id);
    for (const draft of drafts) {
      const key = findingKey(draft);
      if (seen.has(key)) continue;
      seen.add(key);
      result.findings.push(draft);
    }
  }
  return result;
}
