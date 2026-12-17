/**
 * Corrects the states that the scraper's errors left in stored data (review of
 * the scraper's errors, December 2026). Each action can be picked alone:
 *
 *   a  Lifecycle: mappings with lifecycle 'out_of_stock' / 'delisted' that the
 *      scraper found with a price after the lifecycle was set → 'active'
 *      (what the finalizer now does per run: src/orchestrator/lifecycle.ts).
 *   b  Publish markers: 'out_of_stock' / 'not_found' / 'delisted' rows written
 *      at publish (raw_data.source = 'publish_reconcile') over a load failure
 *      → 'scrape_failed'. Before the fix the mapping's lifecycle won over any
 *      error, so a block or a captcha came out as "Sin stock".
 *   c  Operator flags: 'not_found' rows flagged by hand (raw_data.source =
 *      'operator_flag') whose original error is a network failure or a block
 *      (scripts/lib/errorStates.ts) → 'scrape_failed'. The original error is
 *      the product's last failed attempt of the day, in the flagged run or a
 *      recovery under it (as the flag endpoint now stores it). Not
 *      selector_failed: on Super Mami that is a product really gone.
 *   d  Recoveries: recoveries still pending (at any depth) whose day's run is
 *      published → published, with the publication's logic (publishRun: the
 *      day's run and every recovery under it). The day was already published,
 *      so its gaps were accepted then: publishing again forces, and a gap the
 *      new logic still sees (a product fixed only by a recovery of another
 *      day) gets its marker on the day, with the new marker rules.
 *   e  Marker dates: operator flags and publish markers written on another
 *      day than their run's (a weekend run flagged on Monday) → moved to the
 *      last instant of the run's day (its root's UTC day), as the flag
 *      endpoint now dates them. Before, the client saw Saturday's
 *      "No encontrado" on Monday, next to Monday's own, and nothing on
 *      Saturday.
 *   f  Hidden products: 'not_found' / 'out_of_stock' markers (by hand or at
 *      publish) whose original error is of a product the chain hides without
 *      taking it down (region_unavailable, price_missing, and the old 404s
 *      that were the same thing; not the old messages of those types that
 *      meant something else: scripts/lib/errorStates.ts) → 'scrape_failed'.
 *      Decided 16/12/2026: a hidden product gets no row that day, and the
 *      history is corrected too. 'delisted' stays, and so does a flag that
 *      stores its error (forced on purpose with the new flag dialog).
 *
 *   npx tsx --env-file=.env scripts/fix-error-states.ts [--apply]
 *     [--acciones=a,b,c,d,e,f] [--desde=AAAA-MM-DD] [--hasta=AAAA-MM-DD]
 *
 * Without --apply nothing is written. --desde / --hasta (UTC days, inclusive)
 * bound b, c, e and f by the row's day and d by the day of the run; a takes
 * no dates. b, c and f keep the old status in raw_data.status_before_fix, and
 * e the old date in raw_data.scraped_at_before_fix.
 *
 * Every row it changes goes to the change log, before and after
 * (correcciones/, gitignored: client data). The output only has counts.
 */
import { db, fetchAllPages, fetchInChunks } from '../src/shared/db.js';
import {
  computeRunReview,
  latestFailureByProduct,
  loadFamilyFailedAttempts,
  publishRun,
  RUN_MARKER_SOURCES,
  shortErrorMessage,
  type FailedAttempt,
} from '../src/orchestrator/publish.js';
import {
  REACTIVABLE_LIFECYCLES,
  mappingsToReactivate,
  reactivateMappings,
  type PricedRow,
} from '../src/orchestrator/lifecycle.js';
import { isWithinDay, loadRunFamily, resolveRootRun, utcDayOf, type RunFamily, type UtcDay } from '../src/shared/runFamily.js';
import { openChangeLog } from './lib/changeLog.js';
import { argVal, forEachLimit, withRetry } from './lib/retry.js';
import {
  countBy,
  HIDDEN_PRODUCT_MARKER_STATUSES,
  isFalsePublishMarker,
  isFlagOverNetworkFailure,
  isMarkerOverHiddenProduct,
  isNetworkOrBlock,
  isWithinBounds,
  parseActions,
  parseDayBounds,
  PUBLISH_MARKER_STATUSES,
  redatedMarkerAt,
  type DayBounds,
  type StoredError,
} from './lib/errorStates.js';

const SCRIPT = 'fix-error-states';
const apply = process.argv.includes('--apply');
const actions = parseActions(argVal('acciones'));
const bounds = parseDayBounds(argVal('desde'), argVal('hasta'));
const changeLog = openChangeLog(SCRIPT, { apply });

function print(label: string, value: unknown): void {
  console.log(`${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}

/** mapping id → chain, for the counts. */
async function chainsOf(mappingIds: string[]): Promise<Map<string, string>> {
  const rows = await fetchInChunks<{ id: string; supermarket_id: string }>(
    [...new Set(mappingIds)],
    (chunk) => db.from('supermarket_products').select('id, supermarket_id').in('id', chunk),
  );
  return new Map(rows.map((r) => [r.id, r.supermarket_id]));
}

function boundScrapedAt<T extends { gte: (c: string, v: string) => T; lt: (c: string, v: string) => T }>(
  query: T,
  b: DayBounds,
): T {
  let q = query;
  if (b.from) q = q.gte('scraped_at', b.from);
  if (b.to) q = q.lt('scraped_at', b.to);
  return q;
}

// =============================================================================
// a. Lifecycle back to active
// =============================================================================

interface LifecycleRow {
  id: string;
  supermarket_id: string;
  is_active: boolean;
  lifecycle_status: string;
  lifecycle_note: string | null;
  lifecycle_changed_at: string | null;
}

async function actionLifecycle(): Promise<void> {
  console.log('\n== a. Ciclo de vida "sin stock" / "discontinuado" con precio posterior → activo');
  const mappings = await fetchAllPages<LifecycleRow>((from, to) =>
    db
      .from('supermarket_products')
      .select('id, supermarket_id, is_active, lifecycle_status, lifecycle_note, lifecycle_changed_at')
      .in('lifecycle_status', [...REACTIVABLE_LIFECYCLES])
      .order('id', { ascending: true })
      .range(from, to),
  );
  print('mapeos con ciclo de vida', countBy(mappings, (m) => `${m.lifecycle_status}${m.is_active ? '' : ' (pausados)'}`));
  print(
    'activos con "sin stock", por cadena',
    countBy(
      mappings.filter((m) => m.is_active && m.lifecycle_status === 'out_of_stock'),
      (m) => m.supermarket_id,
    ),
  );

  // The latest scraped price after the lifecycle was set, per mapping.
  const latest: PricedRow[] = [];
  await forEachLimit(mappings, 8, async (m) => {
    const rows = await withRetry(`a ${m.id}`, () => {
      let q = db
        .from('price_snapshots')
        .select('supermarket_product_id, scraped_at, status, price, tier_used')
        .eq('supermarket_product_id', m.id)
        .eq('status', 'ok')
        .gt('price', 0)
        .not('scrape_run_id', 'is', null)
        .not('tier_used', 'in', '(manual,marker,phantom)');
      if (m.lifecycle_changed_at) q = q.gt('scraped_at', m.lifecycle_changed_at);
      return q.order('scraped_at', { ascending: false }).limit(1);
    });
    latest.push(...((rows ?? []) as PricedRow[]));
  });

  const ids = new Set(mappingsToReactivate(mappings, latest));
  const chosen = mappings.filter((m) => ids.has(m.id));
  const pricedAt = new Map(latest.map((r) => [r.supermarket_product_id, r.scraped_at]));
  print('a activo', chosen.length);
  print('a activo, por ciclo de vida', countBy(chosen, (m) => `${m.lifecycle_status}${m.is_active ? '' : ' (pausados)'}`));
  print('a activo, por cadena', countBy(chosen, (m) => m.supermarket_id));
  print('quedan con ciclo de vida (sin precio posterior)', mappings.length - chosen.length);

  const note = 'Automático: volvió a tener precio (corrección de estados)';
  const changedAt = new Date().toISOString();
  for (const m of chosen) {
    changeLog.write({
      table: 'supermarket_products',
      id: m.id,
      before: {
        lifecycle_status: m.lifecycle_status,
        lifecycle_note: m.lifecycle_note,
        lifecycle_changed_at: m.lifecycle_changed_at,
      },
      after: { lifecycle_status: 'active', lifecycle_note: note, lifecycle_changed_at: changedAt },
      reason: 'lifecycle_priced_after',
      context: { supermarket_id: m.supermarket_id, priced_at: pricedAt.get(m.id) ?? null },
    });
  }
  if (apply && chosen.length > 0) {
    print('a activo (escritos)', await reactivateMappings([...ids], note));
  }
}

// =============================================================================
// b / c. Markers over load failures
// =============================================================================

interface MarkerSnapshot {
  id: number;
  supermarket_product_id: string;
  scrape_run_id: string | null;
  scraped_at: string;
  status: string;
  raw_data: Record<string, unknown> | null;
}

async function loadMarkers(source: string, statuses: readonly string[]): Promise<MarkerSnapshot[]> {
  const rows = await fetchAllPages<MarkerSnapshot>((from, to) =>
    withRetry(`markers ${source} ${from}`, () =>
      boundScrapedAt(
        db
          .from('price_snapshots')
          .select('id, supermarket_product_id, scrape_run_id, scraped_at, status, raw_data')
          .eq('raw_data->>source', source)
          .in('status', [...statuses]),
        bounds,
      )
        .order('id', { ascending: true })
        .range(from, to),
    ).then((data) => ({ data: data as MarkerSnapshot[] | null, error: null })),
  );
  return rows.filter((r) => isWithinBounds(r.scraped_at, bounds));
}

function stringField(raw: Record<string, unknown> | null, key: string): string | null {
  const v = raw?.[key];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** Update one marker to scrape_failed, keeping its old status in raw_data. */
async function toScrapeFailed(
  row: MarkerSnapshot,
  extra: Record<string, unknown>,
  reason: string,
  chain: string | undefined,
): Promise<void> {
  const rawData = { ...(row.raw_data ?? {}), ...extra, status_before_fix: row.status, fixed_by: SCRIPT };
  changeLog.write({
    table: 'price_snapshots',
    id: row.id,
    before: { status: row.status },
    after: { status: 'scrape_failed', raw_data: { ...extra, status_before_fix: row.status, fixed_by: SCRIPT } },
    reason,
    context: { supermarket_id: chain ?? null, day: row.scraped_at.slice(0, 10), scrape_run_id: row.scrape_run_id },
  });
  if (!apply) return;
  await withRetry(`update ${row.id}`, () =>
    db
      .from('price_snapshots')
      .update({ status: 'scrape_failed', raw_data: rawData })
      .eq('id', row.id)
      .eq('status', row.status),
  );
}

async function actionPublishMarkers(): Promise<void> {
  console.log('\n== b. Marcas de la publicación con estado para el cliente sobre una falla de carga → scrape_failed');
  const rows = await loadMarkers('publish_reconcile', PUBLISH_MARKER_STATUSES);
  const chains = await chainsOf(rows.map((r) => r.supermarket_product_id));
  print('marcas de la publicación con estado visible', countBy(rows, (r) => r.status));
  const chosen = rows.filter((r) => isFalsePublishMarker({ status: r.status, source: 'publish_reconcile' }, stringField(r.raw_data, 'error_type')));
  print('b scrape_failed', chosen.length);
  print('b, por estado', countBy(chosen, (r) => r.status));
  print('b, por cadena', countBy(chosen, (r) => chains.get(r.supermarket_product_id) ?? '?'));
  print('b, por error', countBy(chosen, (r) => stringField(r.raw_data, 'error_type') ?? '(sin tipo)'));
  print('b, por cadena y estado', countBy(chosen, (r) => `${chains.get(r.supermarket_product_id) ?? '?'} ${r.status}`));
  for (const r of chosen) {
    await toScrapeFailed(r, {}, 'publish_marker_over_load_failure', chains.get(r.supermarket_product_id));
  }
}

interface OriginalErrors {
  /** The marker's original error: the one it stores, or the product's last failed attempt of the day before it. */
  errorOf: Map<number, StoredError>;
  /** Every error of the product's failed attempts of the day before the marker. */
  dayErrorsOf: Map<number, StoredError[]>;
  withoutRun: number;
}

/**
 * The error behind each marker, as the flag endpoint now stores it: the one
 * on the marker (flags written from now on; publish markers keep the type
 * only, and the message comes from the attempt), or the product's last
 * failed attempt of the day in the marked run's family, among the attempts
 * that had started by the mark (a recovery after the mark doesn't change what
 * the operator was looking at).
 */
async function loadOriginalErrors(rows: MarkerSnapshot[]): Promise<OriginalErrors> {
  const errorOf = new Map<number, StoredError>();
  const dayErrorsOf = new Map<number, StoredError[]>();
  const toLookUp = new Map<string, MarkerSnapshot[]>();
  let withoutRun = 0;
  for (const r of rows) {
    if (r.scrape_run_id) {
      const list = toLookUp.get(r.scrape_run_id) ?? [];
      list.push(r);
      toLookUp.set(r.scrape_run_id, list);
    } else {
      withoutRun++;
    }
  }
  await forEachLimit([...toLookUp.entries()], 4, async ([runId, list]) => {
    const family = await loadRunFamily(runId);
    if (!family) return;
    const attempts = await loadFamilyFailedAttempts(family, [...new Set(list.map((r) => r.supermarket_product_id))]);
    const byMapping = new Map<string, FailedAttempt[]>();
    for (const a of attempts) {
      const own = byMapping.get(a.supermarket_product_id) ?? [];
      own.push(a);
      byMapping.set(a.supermarket_product_id, own);
    }
    for (const r of list) {
      const markedAt = Date.parse(r.scraped_at);
      const before = (byMapping.get(r.supermarket_product_id) ?? []).filter(
        (a) => Date.parse(a.started_at) < markedAt,
      );
      dayErrorsOf.set(
        r.id,
        before
          .filter((a) => isWithinDay(a.started_at, family.day))
          .map((a) => ({ type: a.error_type, message: a.error_message })),
      );
      const last = latestFailureByProduct(before, family.day).get(r.supermarket_product_id);
      const storedType = stringField(r.raw_data, 'error_type');
      if (storedType) {
        errorOf.set(r.id, {
          type: storedType,
          message:
            stringField(r.raw_data, 'error_message') ??
            (last?.error_type === storedType ? (last.error_message ?? null) : null),
        });
      } else {
        errorOf.set(r.id, { type: last?.error_type ?? null, message: last?.error_message ?? null });
      }
    }
  });
  // Markers without a run (or whose run is gone) keep only what they store.
  for (const r of rows) {
    if (errorOf.has(r.id)) continue;
    const storedType = stringField(r.raw_data, 'error_type');
    if (storedType) errorOf.set(r.id, { type: storedType, message: stringField(r.raw_data, 'error_message') });
  }
  return { errorOf, dayErrorsOf, withoutRun };
}

async function actionOperatorFlags(): Promise<void> {
  console.log('\n== c. "No encontrado" a mano sobre una falla de red o un bloqueo → scrape_failed');
  const rows = await loadMarkers('operator_flag', ['not_found']);
  const chains = await chainsOf(rows.map((r) => r.supermarket_product_id));
  print('marcas "No encontrado" a mano', rows.length);

  const { errorOf, dayErrorsOf, withoutRun } = await loadOriginalErrors(rows);
  if (withoutRun > 0) print('sin corrida (no se pueden cruzar)', withoutRun);
  print(
    'error original de las marcas',
    countBy(rows, (r) => (errorOf.has(r.id) ? (errorOf.get(r.id)!.type ?? '(sin intento fallido)') : '(sin cruzar)')),
  );

  const onNetwork = rows.filter((r) => isNetworkOrBlock(errorOf.get(r.id)?.type));
  const chosen = onNetwork.filter((r) =>
    isFlagOverNetworkFailure(
      { status: r.status, source: 'operator_flag' },
      errorOf.get(r.id)?.type,
      (dayErrorsOf.get(r.id) ?? []).map((e) => e.type),
    ),
  );
  print('con error original de red o bloqueo', onNetwork.length);
  print(
    'quedan: un intento del día leyó la página (404, sin zona, página vacía)',
    countBy(
      onNetwork.filter((r) => !chosen.includes(r)),
      (r) => chains.get(r.supermarket_product_id) ?? '?',
    ),
  );
  print('c scrape_failed', chosen.length);
  print('c, por cadena', countBy(chosen, (r) => chains.get(r.supermarket_product_id) ?? '?'));
  print('c, por error', countBy(chosen, (r) => errorOf.get(r.id)?.type ?? '?'));
  for (const r of chosen) {
    const error = errorOf.get(r.id);
    await toScrapeFailed(
      r,
      { error_type: error?.type ?? null, error_message: shortErrorMessage(error?.message) },
      'operator_flag_over_network_failure',
      chains.get(r.supermarket_product_id),
    );
  }
}

// =============================================================================
// f. Markers over a product the chain hides
// =============================================================================

async function actionHiddenProducts(): Promise<void> {
  console.log('\n== f. "No encontrado" y "Sin stock" de productos que la cadena esconde → scrape_failed');
  for (const source of RUN_MARKER_SOURCES) {
    const rows = await loadMarkers(source, HIDDEN_PRODUCT_MARKER_STATUSES);
    const chains = await chainsOf(rows.map((r) => r.supermarket_product_id));
    const { errorOf, dayErrorsOf, withoutRun } = await loadOriginalErrors(rows);
    const chainOf = (r: MarkerSnapshot) => chains.get(r.supermarket_product_id) ?? '?';
    const chosen = rows.filter((r) =>
      isMarkerOverHiddenProduct(
        { status: r.status, source, storedErrorType: stringField(r.raw_data, 'error_type') },
        chains.get(r.supermarket_product_id),
        errorOf.get(r.id),
        dayErrorsOf.get(r.id) ?? [],
      ),
    );
    print(`f ${source}: marcas`, rows.length);
    if (withoutRun > 0) print(`f ${source}: sin corrida`, withoutRun);
    print(`f ${source}: scrape_failed`, chosen.length);
    print(`f ${source}: por cadena y estado`, countBy(chosen, (r) => `${chainOf(r)} ${r.status}`));
    print(`f ${source}: por error`, countBy(chosen, (r) => errorOf.get(r.id)?.type ?? '?'));
    for (const r of chosen) {
      const error = errorOf.get(r.id);
      await toScrapeFailed(
        r,
        { error_type: error?.type ?? null, error_message: shortErrorMessage(error?.message) },
        'marker_over_hidden_product',
        chains.get(r.supermarket_product_id),
      );
    }
  }
}

// =============================================================================
// d. Pending recoveries of a published day
// =============================================================================

async function actionRecoveries(): Promise<void> {
  console.log('\n== d. Recuperaciones pendientes de un día ya publicado → publicadas');
  const pending = await fetchAllPages<{ id: string }>((from, to) =>
    db
      .from('scrape_runs')
      .select('id')
      .eq('review_status', 'pending_review')
      .not('metadata->>source_run_id', 'is', null)
      .order('started_at', { ascending: true })
      .range(from, to),
  );
  print('recuperaciones pendientes', pending.length);

  const families = new Map<string, RunFamily>();
  const skipped: Record<string, number> = {};
  const skip = (why: string) => (skipped[why] = (skipped[why] ?? 0) + 1);
  for (const { id } of pending) {
    const root = await resolveRootRun(id);
    if (!root || root.id === id) {
      skip('sin corrida del día');
      continue;
    }
    if (root.review_status !== 'published') {
      skip('el día no está publicado');
      continue;
    }
    if (!isWithinBounds(root.started_at, bounds)) {
      skip('fuera de las fechas');
      continue;
    }
    if (!families.has(root.id)) {
      const family = await loadRunFamily(root.id);
      if (family) families.set(root.id, family);
    }
  }
  if (Object.keys(skipped).length > 0) print('pendientes que no entran', skipped);

  let runsToPublish = 0;
  let markers = 0;
  let okRows = 0;
  let okMappings = 0;
  for (const family of [...families.values()].sort((a, b) => a.day.date.localeCompare(b.day.date))) {
    const pendingRuns = family.recoveries.filter((r) => r.review_status !== 'published');
    const label = `${family.day.date} ${family.root.id.slice(0, 8)}`;
    if (pendingRuns.some((r) => r.status === 'running')) {
      print(label, 'una recuperación sigue corriendo: no se toca');
      continue;
    }
    const ok = await fetchAllPages<{ supermarket_product_id: string; scraped_at: string }>((from, to) =>
      db
        .from('price_snapshots')
        .select('supermarket_product_id, scraped_at')
        .in('scrape_run_id', pendingRuns.map((r) => r.id))
        .eq('status', 'ok')
        .order('id', { ascending: true })
        .range(from, to),
    );
    const sameDay = ok.filter((s) => isWithinDay(s.scraped_at, family.day));
    const review = await computeRunReview(family.root.id);
    const chained = pendingRuns.filter((r) => r.metadata?.source_run_id !== family.root.id).length;
    print(label, {
      recuperaciones_pendientes: pendingRuns.length,
      de_otra_recuperacion: chained,
      precios_ok: ok.length,
      precios_ok_del_dia: sameDay.length,
      productos_con_precio_del_dia: new Set(sameDay.map((s) => s.supermarket_product_id)).size,
      huecos_nuevos: review.gaps.length,
      ...(review.gaps.length > 0
        ? { marca_de_cada_hueco: countBy(review.gaps, (g) => `${g.resolved_status} (${g.error_type ?? 'sin tipo'})`) }
        : {}),
    });
    markers += review.gaps.length;
    runsToPublish += pendingRuns.length;
    okRows += sameDay.length;
    okMappings += new Set(sameDay.map((s) => s.supermarket_product_id)).size;
    for (const r of pendingRuns) {
      changeLog.write({
        table: 'scrape_runs',
        id: r.id,
        before: { review_status: r.review_status },
        after: { review_status: 'published' },
        reason: 'recovery_of_published_day',
        context: { day: family.day.date, root_run_id: family.root.id, source_run_id: r.metadata?.source_run_id ?? null },
      });
    }
    for (const g of review.gaps) {
      changeLog.write({
        table: 'price_snapshots',
        id: `nuevo:${g.supermarket_product_id}`,
        before: {},
        after: { status: g.resolved_status, source: 'publish_reconcile', error_type: g.error_type },
        reason: 'gap_of_published_day',
        context: { day: family.day.date, root_run_id: family.root.id, supermarket_id: g.supermarket_id },
      });
    }
    if (apply) {
      const result = await publishRun({ runId: family.root.id, publishedBy: SCRIPT, force: true });
      if (result.published) print(label, { publicadas: pendingRuns.length, marcas_nuevas: result.markers_inserted });
    }
  }
  print('d publicadas', runsToPublish);
  print('d marcas nuevas (huecos que la lógica nueva ve en esos días)', markers);
  print('d precios ok que llegan al cliente (del día)', okRows);
  print('d productos con precio (del día)', okMappings);
}

// =============================================================================
// e. Markers dated on another day than their run's
// =============================================================================

const ANY_MARKER_STATUS = ['out_of_stock', 'not_found', 'delisted', 'no_price', 'scrape_failed'] as const;

async function actionMarkerDates(): Promise<void> {
  console.log('\n== e. Marcas fechadas en otro día que su corrida → el día de la corrida');
  const rootDays = new Map<string, UtcDay | null>();
  const dayOfRun = async (runId: string): Promise<UtcDay | null> => {
    if (!rootDays.has(runId)) {
      const root = await resolveRootRun(runId);
      rootDays.set(runId, root ? utcDayOf(root.started_at) : null);
    }
    return rootDays.get(runId)!;
  };

  for (const source of RUN_MARKER_SOURCES) {
    const rows = await loadMarkers(source, ANY_MARKER_STATUS);
    const chains = await chainsOf(rows.map((r) => r.supermarket_product_id));
    const moved: { row: MarkerSnapshot; to: string; day: string }[] = [];
    for (const row of rows) {
      if (!row.scrape_run_id) continue;
      const day = await dayOfRun(row.scrape_run_id);
      if (!day) continue;
      const to = redatedMarkerAt(row.scraped_at, day);
      if (to) moved.push({ row, to, day: day.date });
    }
    print(`e ${source}: marcas`, rows.length);
    print(`e ${source}: en otro día`, moved.length);
    print(`e ${source}: por estado`, countBy(moved, (m) => m.row.status));
    print(`e ${source}: por cadena`, countBy(moved, (m) => chains.get(m.row.supermarket_product_id) ?? '?'));
    for (const { row, to, day } of moved) {
      const rawData = { ...(row.raw_data ?? {}), scraped_at_before_fix: row.scraped_at, fixed_by: SCRIPT };
      changeLog.write({
        table: 'price_snapshots',
        id: row.id,
        before: { scraped_at: row.scraped_at },
        after: { scraped_at: to, raw_data: { scraped_at_before_fix: row.scraped_at, fixed_by: SCRIPT } },
        reason: 'marker_dated_on_another_day',
        context: {
          supermarket_id: chains.get(row.supermarket_product_id) ?? null,
          status: row.status,
          run_day: day,
          scrape_run_id: row.scrape_run_id,
        },
      });
      if (!apply) continue;
      await withRetry(`redate ${row.id}`, () =>
        db
          .from('price_snapshots')
          .update({ scraped_at: to, raw_data: rawData })
          .eq('id', row.id)
          .eq('scraped_at', row.scraped_at),
      );
    }
  }
}

async function main(): Promise<void> {
  console.log(`${apply ? 'APPLY' : 'prueba (sin --apply no se escribe nada)'} · acciones ${[...actions].join(',')}`);
  if (bounds.from || bounds.to) print('fechas (UTC)', { desde: bounds.from ?? null, hasta_excl: bounds.to ?? null });
  if (actions.has('a')) await actionLifecycle();
  if (actions.has('b')) await actionPublishMarkers();
  if (actions.has('c')) await actionOperatorFlags();
  if (actions.has('f')) await actionHiddenProducts();
  if (actions.has('d')) await actionRecoveries();
  if (actions.has('e')) await actionMarkerDates();
  await changeLog.close();
  console.log(`\nregistro de cambios: ${changeLog.path} (${changeLog.count} filas)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
