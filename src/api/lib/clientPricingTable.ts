/**
 * `GET /v1/data/pricing` read from client_pricing (migration 053, plan 3):
 * every row the client got or can get, with `Fuente`, `fl_borrado` and the
 * real `Fecha_Modificacion`, plus the `modificados_desde` filter.
 *
 * Switched on by {@link CLIENT_PRICING_READ}, in the code and not in the
 * server's .env, so it changes with a deploy announced to the client
 * (decision 11). Until then the endpoint reads the client_base view.
 */

import { db } from '../../shared/db.js';
import {
  CLIENT_DATA_FLOOR_DATE,
  servedRow,
  type ServedClientRow,
  type StoredClientPricing,
} from '../../shared/clientPricingRows.js';

/**
 * Where `GET /v1/data/pricing` reads: 'view' is client_base, as before plan 3;
 * 'table' is client_pricing. Change it only with the deploy the client was told
 * about (decision 11), after the baseline is loaded.
 */
export const CLIENT_PRICING_READ: 'view' | 'table' = 'table';

export interface PricingTableArgs {
  page: number;
  limit: number;
  from?: string | undefined;
  to?: string | undefined;
  /** Cadena labels from resolveCadenaFilter. */
  cadenas?: readonly string[] | undefined;
  canal?: string | undefined;
  ean?: string | undefined;
  /** ISO instant: rows created, modified or deleted from then on (cambiado_en). */
  modificadosDesde?: string | undefined;
}

/**
 * One page of client_pricing, newest Fecha_Relevamiento first, then Pricing_Id
 * descending, the same order as the view. Dates never go below
 * CLIENT_DATA_FLOOR_DATE, except a read by `modificados_desde` alone: that is
 * how the rows before the floor reach the client, with fl_borrado = 1
 * (decision 12).
 */
export async function loadPricingTablePage(
  args: PricingTableArgs,
): Promise<{ rows: ServedClientRow[]; total: number }> {
  const offset = (args.page - 1) * args.limit;
  let query = db
    .from('client_pricing')
    .select('pricing_id, fecha_creacion, fecha_modificacion, fl_borrado, fila', { count: 'exact' })
    .order('fecha_relevamiento', { ascending: false })
    .order('pricing_id', { ascending: false })
    .range(offset, offset + args.limit - 1);
  const onlyChanges = args.modificadosDesde !== undefined && !args.from && !args.to;
  if (!onlyChanges) query = query.gte('fecha_relevamiento', CLIENT_DATA_FLOOR_DATE);
  if (args.from) query = query.gte('fecha_relevamiento', args.from);
  if (args.to) query = query.lte('fecha_relevamiento', args.to);
  if (args.canal) query = query.eq('canal', args.canal);
  if (args.ean) query = query.eq('ean', args.ean);
  const cadenas = args.cadenas ?? [];
  if (cadenas.length === 1) query = query.eq('cadena', cadenas[0]!);
  else if (cadenas.length > 1) query = query.in('cadena', [...cadenas]);
  if (args.modificadosDesde) query = query.gte('cambiado_en', args.modificadosDesde);
  const { data, error, count } = await query;
  if (error) throw error;
  return {
    rows: ((data ?? []) as StoredClientPricing[]).map(servedRow),
    total: count ?? 0,
  };
}

const LOCAL_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?$/;
const ZONED_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * `modificados_desde` as an ISO instant, or null when it is not a date and
 * time. Without a zone it is Argentina time (UTC-3, no DST), the one the
 * client works in.
 */
export function parseModificadosDesde(value: string): string | null {
  const v = value.trim();
  let candidate: string;
  if (ZONED_DATETIME.test(v)) candidate = v;
  else if (LOCAL_DATETIME.test(v)) candidate = `${v}-03:00`;
  else return null;
  const d = new Date(candidate);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
