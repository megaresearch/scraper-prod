/**
 * The row the client is served, built from a client view row (plan 3).
 *
 * Pure: no env, no database. One mapping from the view's columns to the
 * client's field names and values (all strings), shared by:
 *   - src/api/lib/clientPricing.ts       (GET /v1/data/pricing from the views)
 *   - src/shared/clientPricingSync.ts    (client_pricing, from client_base_all)
 *   - scripts/client-pricing-baseline.ts (the first load of client_pricing)
 *
 * client_pricing stores the row as `fila` (jsonb, which does not keep key
 * order); {@link FILA_KEYS} and {@link SERVED_KEYS} put the keys back in the
 * order the client gets them, and {@link filaHash} hashes them in that order.
 */

import { createHash } from 'node:crypto';
import { suplenciaFor } from './suplencias.js';
import { pesoEnCategoriaFor } from './pesoEnCategoria.js';
import { nuevaCategorizacionFor } from './nuevaCategorizacion.js';
import { ixTargetVsCompetenciaFor } from './ixTargetVsCompetencia.js';
import { diffVsEdp } from './priceIndicators.js';

/**
 * Client-facing data floor. The client only wants to see data from this date
 * onward: GET /v1/data/pricing and the export never serve an earlier
 * Fecha_Relevamiento by date. In client_pricing the rows the client got before
 * it are deleted logically (motivo antes_del_corte, decision 12) and only reach
 * it through modificados_desde.
 */
export const CLIENT_DATA_FLOOR_DATE = '2026-07-31';

/** Every served field but the id, the two dates and the flag (all strings). */
export interface ClientRowValues {
  /** Date the price was captured (scraped_at::date). Usually same day as creation. */
  Fecha_Relevamiento: string;
  Provincia: string;
  Zona: string;
  Mes: string;
  Semana: string;
  Canal: string;
  Cadena: string;
  Categoria: string;
  Subcategoria: string;
  Fabricante: string;
  Marca: string;
  Formato: string;
  Variedad: string;
  /**
   * Client "SUPLENCIAS" flag for this EAN: 'TITULAR' (primary/reference item),
   * 'SUPLENTE' (stand-in), or '' when the client didn't tag the product.
   * Hardcoded reference data keyed by EAN (see src/shared/suplencias.ts).
   */
  Suplencias: string;
  Descripcion_Para_Forms: string;
  EAN: string;
  Desc_Sku_Sitio: string;
  /**
   * Real-world situation of the record: 'ok' (a real price), 'out_of_stock',
   * 'not_found', or 'delisted'. When not 'ok', the price fields come back empty.
   * The internal 'scrape_failed' marker never reaches the client as a visible
   * row (client_base hides it; client_base_all marks it falla_lectura).
   */
  Estado: string;
  Precio_Regular: string;
  /**
   * Price under Promocion_1, or the selling price under a struck price (even
   * with Promocion_1 empty). Empty when there is neither.
   */
  Precio_c_Oferta_1: string;
  /**
   * Price under Promocion_2, whatever its kind: a card or loyalty percentage off
   * the selling price, interest-free installments at the selling price. Empty
   * only when Promocion_2 is.
   */
  Precio_c_Oferta_2: string;
  /**
   * The product's own promo. Empty when it has none, even with a card or
   * loyalty promo (slot rule: src/adapters/promoOrder.ts).
   */
  Promocion_1: string;
  /** A 2nd product promo or, failing that, the first card / payment / loyalty promo. */
  Promocion_2: string;
  /** Effective unit discount (0..1) derived from list vs. offer price. */
  Descuento_Unitario: string;
  URL: string;
  Precio_Mas_Bajo: string;
  /** Precio objetivo EDP del cliente para SUPERMERCADOS (canal SPM). Vacío en otras filas. */
  PRECIO_TGT_SPM: string;
  /**
   * Precio objetivo EDP del cliente para MAYORISTAS NACIONALES (canal MAY).
   * Antes se llamaba PRECIO_TGT_MAY. Vacío en supermercados y en mayoristas
   * regionales (ver PRECIO_TGT_WHS_REG).
   */
  PRECIO_TGT_WHS: string;
  /**
   * Precio objetivo EDP del cliente para MAYORISTAS REGIONALES (canal MAY REG).
   * Sólo se completa en filas de mayoristas regionales; vacío en el resto.
   */
  PRECIO_TGT_WHS_REG: string;
  /**
   * Precio_Regular vs. el precio objetivo EDP del cliente, como porcentaje
   * entero ("23%", "-5%"). Se toma el target del canal de la fila
   * (PRECIO_TGT_SPM | PRECIO_TGT_WHS | PRECIO_TGT_WHS_REG). Vacío si no hay
   * precio o no hay target (ver priceIndicators.ts).
   */
  DIFF_VS_EDP: string;
  /**
   * Índice de precio del competidor vs. el producto Ayudín equivalente, como
   * porcentaje entero. Se completa sólo en las filas de competidor
   * (NUEVA_CATEGORIZACION termina en "A1"), dividiendo por el precio del producto
   * Ayudín ("…A") en el MISMO supermercado y MISMA fecha. Vacío en los demás
   * casos (ver priceIndicators.ts).
   */
  IDX_VS_COMPETENCIA: string;
  /**
   * Índice "IX TARGET vs COMPETENCIA" provisto por el cliente, hardcodeado y
   * matcheado por EAN (ver src/shared/ixTargetVsCompetencia.ts). Vacío para los
   * EAN que el cliente no clasificó.
   */
  IX_TARGET_VS_COMPETENCIA: string;
  /**
   * Peso (participación) del producto dentro de su categoría (ratio 0..1).
   * Dato de referencia del cliente, hardcodeado y matcheado por EAN
   * (ver src/shared/pesoEnCategoria.ts). Vacío para EANs no clasificados.
   */
  PESO_PRODUCTO_EN_CATEGORIA: string;
  /**
   * Código de "nueva categorización" analítica del cliente (ej.
   * "LAVANDINAS_REG_1L_A1"). Dato de referencia hardcodeado y matcheado por EAN
   * (ver src/shared/nuevaCategorizacion.ts). Vacío para EANs no clasificados.
   */
  NUEVA_CATEGORIZACION: string;
  /** Legacy — reemplazado por IDX_VS_COMPETENCIA. Se mantiene vacío por compatibilidad. */
  Index_Competencia: string;
  /** Legacy — pendiente de definición. Se mantiene vacío por compatibilidad. */
  Marca_Competencia: string;
}

/** The row as client_pricing serves it: the values, the source and the flag. */
export interface ServedClientRow extends ClientRowValues {
  Pricing_Id: string;
  Fecha_Creacion: string;
  Fecha_Modificacion: string;
  /** Web, Folleto or Local (decision 5). */
  Fuente: string;
  /** '0' visible, '1' deleted logically (decision 4). */
  fl_borrado: string;
}

/** What client_pricing.fila holds: the values and the source. */
export type Fila = ClientRowValues & { Fuente: string };

/** Coerce any view value to a string; null/undefined become an empty string. */
export function str(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

/**
 * The served values of one view row (client_base, client_base_all or their
 * previews). `idx` is IDX_VS_COMPETENCIA, computed by the caller because it
 * needs the other rows of the day.
 */
export function clientRowValues(row: Record<string, unknown>, idx: string): ClientRowValues {
  const ean = str(row['EAN']);
  const peso = pesoEnCategoriaFor(ean);
  return {
    Fecha_Relevamiento: str(row['Fecha_Relevamiento']),
    Provincia: str(row['Provincia']),
    Zona: str(row['Zona']),
    Mes: str(row['Mes']),
    Semana: str(row['Semana']),
    Canal: str(row['Canal']),
    Cadena: str(row['Cadena']),
    Categoria: str(row['Categoria']),
    Subcategoria: str(row['Subcategoria']),
    Fabricante: str(row['Fabricante']),
    Marca: str(row['Marca']),
    Formato: str(row['Formato']),
    Variedad: str(row['Variedad']),
    // Hardcoded client reference data, matched by EAN (not a view column).
    Suplencias: suplenciaFor(ean),
    Descripcion_Para_Forms: str(row['Descripcion_para_Forms']),
    EAN: ean,
    Desc_Sku_Sitio: str(row['Desc_Sku_Sitio']),
    Estado: str(row['Estado']),
    Precio_Regular: str(row['Precio_Regular']),
    Precio_c_Oferta_1: str(row['Precio_c_Oferta_1']),
    Precio_c_Oferta_2: str(row['Precio_c_Oferta_2']),
    Promocion_1: str(row['Promocion_1']),
    Promocion_2: str(row['Promocion_2']),
    Descuento_Unitario: str(row['Descuento_Unitario']),
    URL: str(row['URL']),
    Precio_Mas_Bajo: str(row['Precio_MasBajo']),
    // Target prices come straight from the view (price_targets); the two
    // derived indicators are computed here (they depend on the hardcoded
    // NUEVA_CATEGORIZACION map, not on a view column).
    PRECIO_TGT_SPM: str(row['PRECIO_TGT_SPM']),
    PRECIO_TGT_WHS: str(row['PRECIO_TGT_WHS']),
    PRECIO_TGT_WHS_REG: str(row['PRECIO_TGT_WHS_REG']),
    DIFF_VS_EDP: diffVsEdp(
      row['Precio_Regular'],
      row['PRECIO_TGT_SPM'],
      row['PRECIO_TGT_WHS'],
      row['PRECIO_TGT_WHS_REG'],
    ),
    IDX_VS_COMPETENCIA: idx,
    IX_TARGET_VS_COMPETENCIA: ixTargetVsCompetenciaFor(ean),
    PESO_PRODUCTO_EN_CATEGORIA: peso === null ? '' : String(peso),
    NUEVA_CATEGORIZACION: nuevaCategorizacionFor(ean),
    // Legacy fields kept for backward compatibility; always empty.
    Index_Competencia: '',
    Marca_Competencia: '',
  };
}

/** Keys of {@link Fila}, in the order the client gets them. */
export const FILA_KEYS = [
  ...(Object.keys(clientRowValues({}, '')) as Array<keyof ClientRowValues>),
  'Fuente',
] as const satisfies ReadonlyArray<keyof Fila>;

/** Keys of {@link ServedClientRow}, in the order the client gets them. */
export const SERVED_KEYS = [
  'Pricing_Id',
  'Fecha_Creacion',
  'Fecha_Modificacion',
  ...FILA_KEYS,
  'fl_borrado',
] as const satisfies ReadonlyArray<keyof ServedClientRow>;

/** client_pricing.fila of one client_base_all row. */
export function buildFila(row: Record<string, unknown>, idx: string): Fila {
  return { ...clientRowValues(row, idx), Fuente: str(row['Fuente']) };
}

/** md5 of the fila values in {@link FILA_KEYS} order; what the sync compares. */
export function filaHash(fila: Fila | Partial<Record<string, unknown>>): string {
  const values = fila as Partial<Record<string, unknown>>;
  return createHash('md5')
    .update(JSON.stringify(FILA_KEYS.map((k) => str(values[k]))))
    .digest('hex');
}

/** One client_pricing row as the API reads it. */
export interface StoredClientPricing {
  pricing_id: number | string;
  fecha_creacion: string;
  fecha_modificacion: string;
  fl_borrado: number | string;
  fila: Partial<Record<string, unknown>>;
}

/** The served row of a client_pricing row, with its keys in the client's order. */
export function servedRow(stored: StoredClientPricing): ServedClientRow {
  const out: Record<string, string> = {};
  for (const key of SERVED_KEYS) {
    if (key === 'Pricing_Id') out[key] = str(stored.pricing_id);
    else if (key === 'Fecha_Creacion') out[key] = str(stored.fecha_creacion);
    else if (key === 'Fecha_Modificacion') out[key] = str(stored.fecha_modificacion);
    else if (key === 'fl_borrado') out[key] = str(stored.fl_borrado);
    else out[key] = str(stored.fila[key]);
  }
  return out as unknown as ServedClientRow;
}
