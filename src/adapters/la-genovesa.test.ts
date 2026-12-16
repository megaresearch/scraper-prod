/**
 * La Genovesa promo type: the external_id freezes the tipo/promo seen at
 * discovery, so each scrape re-reads them from the barcode resolver. A tipo
 * 1-3 is kept as an unparsed offer, never as a price.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetch as undiciFetch } from 'undici';
import { externalIdToKey, genovesaUnparsedOffer, laGenovesaAdapter } from './la-genovesa.js';
import { ScrapeError } from '../shared/errors.js';
import type { Logger } from '../shared/logger.js';
import type { ScrapeContext } from './types.js';

vi.mock('undici', () => ({
  fetch: vi.fn(),
  Agent: class {},
}));

const fetchMock = vi.mocked(undiciFetch);

const EAN = '7790000000024';

const DETAIL_HTML = `
<p class="titulo">Lavandina Original 1 L</p>
<div class="col textDescripcionDetalle" style="text-align:center"> ${EAN} </div>
<div class="textPrecioUnitario" style="color:#295BA7"> $ 3300,00</div>
<div>( $3300,00 x 1 l )</div>`;

function resolverHit(tipo: number, promo: number): string {
  return JSON.stringify({ msj: 'OK', articulo: 66000001, promo, tipo, cliente: -1, dom: 1, idpres: 3 });
}

const RESOLVER_MISS = JSON.stringify({
  ClassName: 'System.ArgumentException',
  Message: "Column 'IDPres' does not belong to table .",
});

/** Route the stubbed site: session bootstrap, product page, and the resolver. */
function stubSite(resolver: () => Promise<Response>): void {
  fetchMock.mockImplementation((async (input: unknown) => {
    const url = String(input);
    if (url.includes('/Home')) {
      return new Response('<html></html>', {
        status: 200,
        headers: { 'Set-Cookie': '.AspNetCore.Session=s1; path=/' },
      });
    }
    if (url.includes('/DetalleProducto')) return new Response(DETAIL_HTML, { status: 200 });
    if (url.includes('/LectorQR/')) {
      expect(url).toContain(`SCANNER=${EAN}`);
      return resolver();
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof undiciFetch);
}

function makeCtx(): ScrapeContext & { logger: { warn: ReturnType<typeof vi.fn> } } {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return {
    supermarketProductId: 'sp-1',
    externalId: '66000001_4_3_0',
    externalUrl: null,
    config: { id: 'la-genovesa', name: 'La Genovesa', baseUrl: null, rateLimitMs: 0, concurrency: 1, config: {} },
    logger: logger as unknown as Logger & { warn: ReturnType<typeof vi.fn> },
  };
}

afterEach(() => {
  fetchMock.mockReset();
});

describe('genovesaUnparsedOffer', () => {
  it('ignores a plain product (tipo 4, promo 0)', () => {
    expect(genovesaUnparsedOffer({ msj: 'OK', tipo: 4, promo: 0 })).toBeNull();
  });

  it('marks the "oferta" (1, 2) and "descuento" (3) types with their code', () => {
    expect(genovesaUnparsedOffer({ tipo: 1, promo: 812 })).toEqual({
      kind: 'la-genovesa-promo-type',
      detail: 'tipo=1 promo=812',
    });
    expect(genovesaUnparsedOffer({ tipo: '2', promo: '0' })?.detail).toBe('tipo=2 promo=0');
    expect(genovesaUnparsedOffer({ tipo: 3, promo: 77 })?.detail).toBe('tipo=3 promo=77');
  });
});

describe('laGenovesaAdapter.scrape promo type check', () => {
  it('without an offer, returns the price and no mark', async () => {
    stubSite(async () => new Response(resolverHit(4, 0), { status: 200 }));
    const ctx = makeCtx();
    const r = await laGenovesaAdapter.scrape(ctx);

    expect(r).toMatchObject({ price: 3300, inStock: true, promotions: [] });
    expect(r.unparsedOffer).toBeUndefined();
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  });

  it('with tipo 1, keeps the price as is and marks the type and code', async () => {
    stubSite(async () => new Response(resolverHit(1, 812), { status: 200 }));
    const ctx = makeCtx();
    const r = await laGenovesaAdapter.scrape(ctx);

    expect(r).toMatchObject({ price: 3300, promotions: [] });
    expect(r.listPrice).toBeUndefined();
    expect(r.unparsedOffer).toEqual({ kind: 'la-genovesa-promo-type', detail: 'tipo=1 promo=812' });
  });

  it('when the resolver request fails, keeps the price with a warning and no mark', async () => {
    stubSite(async () => {
      throw new TypeError('fetch failed');
    });
    const ctx = makeCtx();
    const r = await laGenovesaAdapter.scrape(ctx);

    expect(r.price).toBe(3300);
    expect(r.unparsedOffer).toBeUndefined();
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1);
  });

  it('when the resolver does not find the EAN, keeps the price with a warning and no mark', async () => {
    stubSite(async () => new Response(RESOLVER_MISS, { status: 200 }));
    const ctx = makeCtx();
    const r = await laGenovesaAdapter.scrape(ctx);

    expect(r.price).toBe(3300);
    expect(r.unparsedOffer).toBeUndefined();
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe('La Genovesa configuration errors', () => {
  it('a malformed external_id is a configuration error, not a missing product, and is not retried', () => {
    let err: unknown;
    try {
      externalIdToKey('66000001');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ScrapeError);
    expect((err as ScrapeError).type).toBe('unknown');
    expect((err as ScrapeError).retryable).toBe(false);
    expect((err as ScrapeError).message).toMatch(/configuration error/);
  });

  it('a well-formed external_id unpacks into its parts', () => {
    expect(externalIdToKey('66000001_4_3_0')).toMatchObject({ articuloId: '66000001', tipo: '4' });
  });

  it('an empty external_id is a configuration error and makes no request', async () => {
    const ctx = { ...makeCtx(), externalId: ' ' };
    const err = await laGenovesaAdapter.scrape(ctx).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ScrapeError);
    expect((err as ScrapeError).type).toBe('unknown');
    expect((err as ScrapeError).retryable).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
