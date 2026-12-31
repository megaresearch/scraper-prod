/**
 * Client-facing pricing contract.
 *
 * The external client integrates against `GET /v1/data/pricing` and expects a
 * specific envelope:
 *
 *   { ProcesadoOk, Error, PriceData[], Paginacion }
 *
 * This module owns that contract: the field mapping from the `client_base` SQL
 * view to the client's exact field names, value stringification (every value is
 * delivered as text), and the success/error envelope builders.
 *
 * It is shared by:
 *   - src/api/routes/data.ts            (success responses)
 *   - src/api/middleware/errorHandler.ts (error responses for this path, so auth
 *                                         and unexpected errors keep the same shape)
 */

import { idxVsCompetencia } from '../../shared/priceIndicators.js';
import {
  clientRowValues,
  str,
  type ClientRowValues,
  type ServedClientRow,
} from '../../shared/clientPricingRows.js';

/** Path of the client pricing endpoint, used to route error formatting. */
export const CLIENT_PRICING_PATH = '/v1/data/pricing';

/** Pagination metadata block included alongside the data. */
export interface Paginacion {
  Pagina: number;
  Limite: number;
  TotalRegistros: number;
  TotalPaginas: number;
}

/** A single pricing record, exactly as the client expects it (all strings). */
export interface PriceDataItem extends ClientRowValues {
  Pricing_Id: string;
  Fecha_Creacion: string;
  Fecha_Modificacion: string;
}

/**
 * A record of the new read (client_pricing, plan 3): the same fields plus
 * Fuente and fl_borrado at the end.
 */
export type PriceDataItemConFlag = ServedClientRow;

/** Full client response envelope. */
export interface ClientPricingResponse {
  ProcesadoOk: boolean;
  Error: string;
  PriceData: Array<PriceDataItem | PriceDataItemConFlag>;
  Paginacion: Paginacion;
}

/**
 * Map one `client_base` view row to the client's PriceData item.
 * Note the deliberate renames (e.g. ID -> Pricing_Id, Fecha_Actualizacion ->
 * Fecha_Modificacion, Precio_MasBajo -> Precio_Mas_Bajo) and the two competitor
 * fields that are intentionally left empty until their logic is defined.
 */
export function toPriceData(
  row: Record<string, unknown>,
  /**
   * Prebuilt Ayudín price reference for IDX_VS_COMPETENCIA. Required to fill the
   * index (it needs cross-row context); when omitted, IDX_VS_COMPETENCIA is
   * left empty. The caller builds it once per request via `loadAyudinPriceRef`.
   */
  idxRef?: Map<string, number>,
): PriceDataItem {
  return {
    Pricing_Id: str(row['ID']),
    Fecha_Creacion: str(row['Fecha_Creacion']),
    Fecha_Modificacion: str(row['Fecha_Actualizacion']),
    ...clientRowValues(row, idxRef ? idxVsCompetencia(row, idxRef) : ''),
  };
}

/** Build the Paginacion block from page/limit and the total row count. */
export function buildPaginacion(page: number, limit: number, total: number): Paginacion {
  return {
    Pagina: page,
    Limite: limit,
    TotalRegistros: total,
    TotalPaginas: limit > 0 && total > 0 ? Math.ceil(total / limit) : 0,
  };
}

/** Build a successful client envelope. */
export function clientPricingSuccess(
  priceData: Array<PriceDataItem | PriceDataItemConFlag>,
  paginacion: Paginacion,
): ClientPricingResponse {
  return { ProcesadoOk: true, Error: '', PriceData: priceData, Paginacion: paginacion };
}

/** Build an error client envelope (empty data, descriptive message). */
export function clientPricingError(message: string, limit = 100): ClientPricingResponse {
  return {
    ProcesadoOk: false,
    Error: message,
    PriceData: [],
    Paginacion: { Pagina: 1, Limite: limit, TotalRegistros: 0, TotalPaginas: 0 },
  };
}
