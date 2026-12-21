/**
 * The plan scripts/fix-mappings.ts reads: one entry per web mapping to change.
 * Pure: no DB.
 *
 *   remap    the mapping's product carries ean_actual; it moves to ean_nuevo.
 *   asignar  the mapping's product has no EAN (ean_actual null); it moves to
 *            ean_nuevo, like remap.
 *   pause    the mapping stops being scraped and leaves the client view.
 */

export type MappingAction = 'remap' | 'asignar' | 'pause';

export interface PlanEntry {
  supermarket_id: string;
  external_id: string;
  /** EAN the mapping's product carries today; null for `asignar`, whose product has none. */
  ean_actual: string | null;
  accion: MappingAction;
  /** EAN the mapping should carry: remap and asignar only. */
  ean_nuevo?: string;
  /** Short reference for the report. */
  motivo?: string;
}

const EAN_RE = /^\d{8,14}$/;
const ACTIONS: readonly MappingAction[] = ['remap', 'asignar', 'pause'];

/** Validate a parsed plan file. Throws on the first bad entry, naming it. */
export function parsePlan(parsed: unknown): PlanEntry[] {
  if (!Array.isArray(parsed)) throw new Error('the plan must be a JSON array');
  return parsed.map((raw, i) => parseEntry(raw, `plan entry ${i + 1}`));
}

function parseEntry(raw: unknown, where: string): PlanEntry {
  if (typeof raw !== 'object' || raw === null) throw new Error(`${where}: must be an object`);
  const e = raw as Record<string, unknown>;
  const text = (key: string): string | undefined => {
    const v = e[key];
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v !== 'string') throw new Error(`${where}: ${key} must be a string`);
    return v;
  };

  const supermarketId = text('supermarket_id');
  const externalId = text('external_id');
  if (!supermarketId || !externalId) throw new Error(`${where}: supermarket_id and external_id are required`);

  const accion = e.accion;
  if (typeof accion !== 'string' || !ACTIONS.includes(accion as MappingAction)) {
    throw new Error(`${where}: accion must be "remap", "asignar" or "pause"`);
  }
  const action = accion as MappingAction;

  const eanActual = text('ean_actual');
  if (action === 'asignar' && eanActual) {
    throw new Error(`${where}: asignar is for a mapping whose product has no EAN, so ean_actual must be null`);
  }
  if (action !== 'asignar' && !eanActual) throw new Error(`${where}: ${action} needs ean_actual`);

  const eanNuevo = text('ean_nuevo');
  if (action === 'pause' && eanNuevo) throw new Error(`${where}: pause takes no ean_nuevo`);
  if (action !== 'pause' && !eanNuevo) throw new Error(`${where}: ${action} needs ean_nuevo`);
  for (const [key, value] of [['ean_actual', eanActual], ['ean_nuevo', eanNuevo]] as const) {
    if (value !== undefined && !EAN_RE.test(value)) throw new Error(`${where}: ${key} must be 8 to 14 digits`);
  }

  return {
    supermarket_id: supermarketId,
    external_id: externalId,
    ean_actual: eanActual ?? null,
    accion: action,
    ...(eanNuevo ? { ean_nuevo: eanNuevo } : {}),
    ...(text('motivo') ? { motivo: text('motivo') } : {}),
  };
}

/** Whether the entry moves the mapping to another product (remap, asignar) or pauses it. */
export function movesMapping(entry: Pick<PlanEntry, 'accion'>): boolean {
  return entry.accion !== 'pause';
}

/** "A -> B", "(no EAN) -> B" or "A pause", for the report. */
export function describeChange(entry: PlanEntry): string {
  const from = entry.ean_actual ?? '(no EAN)';
  return movesMapping(entry) ? `${from} -> ${entry.ean_nuevo}` : `${from} pause`;
}

/** The change log's reason for the entry. */
export function changeReason(entry: Pick<PlanEntry, 'accion'>): 'remap_to_ean' | 'assign_ean' | 'pause' {
  if (entry.accion === 'remap') return 'remap_to_ean';
  if (entry.accion === 'asignar') return 'assign_ean';
  return 'pause';
}
