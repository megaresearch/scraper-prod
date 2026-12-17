/**
 * La Reina offer check: the product page doesn't carry the offer, so each
 * scrape asks ProductoOfertaDet.asp (with the page's session) and keeps
 * anything it returns as an unparsed offer, never as a price.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { laReinaAdapter, readLaReinaOfferFragment } from './la-reina.js';
import type { Logger } from '../shared/logger.js';
import type { ScrapeContext } from './types.js';

const EAN = '7790000000017';
const PRODUCT_URL = `https://www.lareinaonline.com.ar/productosdet.asp?Pr=${EAN}`;
const OFFER_URL = `https://www.lareinaonline.com.ar/ProductoOfertaDet.asp?Prod=${EAN}`;
const LOGIN_REDIRECT = "\r\n\t<script>\r\n\t\ttop.location.href = 'login.asp';\r\n\t</script>\r\n";

const PRODUCT_HTML =
  "<h1 class='seo-title'>Lavandina 1 L</h1>" +
  "<div class='TotPreTik'><b>$</b>4.006,<b>00</b></div>" +
  `<div id="AhOfertaDet${EAN}">&nbsp;</div>`;

function makeCtx(): ScrapeContext & { logger: { warn: ReturnType<typeof vi.fn> } } {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return {
    supermarketProductId: 'sp-1',
    externalId: EAN,
    externalUrl: PRODUCT_URL,
    config: { id: 'la-reina', name: 'La Reina', baseUrl: null, rateLimitMs: 0, concurrency: 1, config: {} },
    logger: logger as unknown as Logger & { warn: ReturnType<typeof vi.fn> },
  };
}

/** Stub fetch: the product page sets a session cookie; the offer fragment answers `offer`. */
function stubSite(offer: () => Promise<Response>): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string) => {
    if (url === PRODUCT_URL) {
      return new Response(PRODUCT_HTML, {
        status: 200,
        headers: { 'Set-Cookie': 'ASPSESSIONIDTEST=abc123; secure; path=/' },
      });
    }
    if (url === OFFER_URL) return offer();
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('readLaReinaOfferFragment', () => {
  it('reads the empty slot every product has today as no offer', () => {
    expect(readLaReinaOfferFragment('&nbsp;')).toEqual({ kind: 'none' });
    expect(readLaReinaOfferFragment('')).toEqual({ kind: 'none' });
    expect(readLaReinaOfferFragment('\r\n <div> &#160; </div> <!-- vacío -->')).toEqual({ kind: 'none' });
  });

  it('reads the login redirect (no session) apart from an offer', () => {
    expect(readLaReinaOfferFragment(LOGIN_REDIRECT)).toEqual({ kind: 'no_session' });
  });

  it('keeps a short text excerpt of anything else', () => {
    expect(
      readLaReinaOfferFragment("<div class='OfertaDet'>Llevando 2 <b>25% off</b> en la 2da unidad</div>"),
    ).toEqual({ kind: 'offer', detail: 'Llevando 2 25% off en la 2da unidad' });
  });

  it('counts an image-only badge as an offer', () => {
    const r = readLaReinaOfferFragment("<img src='Imagenes/Oferta.png'>");
    expect(r).toEqual({ kind: 'offer', detail: "<img src='Imagenes/Oferta.png'>" });
  });

  it('caps the excerpt at 200 characters', () => {
    const r = readLaReinaOfferFragment(`<div>${'x'.repeat(500)}</div>`);
    expect(r.kind === 'offer' && r.detail.length).toBe(200);
  });
});

describe('laReinaAdapter.scrape offer check', () => {
  it('without an offer, returns the price and no mark, asking with the page session', async () => {
    const fetchMock = stubSite(async () => new Response('&nbsp;', { status: 200 }));
    const ctx = makeCtx();
    const r = await laReinaAdapter.scrape(ctx);

    expect(r).toMatchObject({ price: 4006, inStock: true });
    expect(r.unparsedOffer).toBeUndefined();
    expect(r.promotions).toEqual([]);
    const offerCall = fetchMock.mock.calls.find(([url]) => url === OFFER_URL);
    expect((offerCall?.[1] as RequestInit).headers).toMatchObject({ Cookie: 'ASPSESSIONIDTEST=abc123' });
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  });

  it('with an offer, keeps the price as is and marks the offer', async () => {
    stubSite(async () => new Response("<div class='OfertaDet'>2x1 en Lavandinas</div>", { status: 200 }));
    const ctx = makeCtx();
    const r = await laReinaAdapter.scrape(ctx);

    expect(r).toMatchObject({ price: 4006, promotions: [] });
    expect(r.listPrice).toBeUndefined();
    expect(r.unparsedOffer).toEqual({ kind: 'la-reina-oferta-det', detail: '2x1 en Lavandinas' });
  });

  it('when the offer request fails, keeps the price with a warning and no mark', async () => {
    stubSite(async () => {
      throw new TypeError('fetch failed');
    });
    const ctx = makeCtx();
    const r = await laReinaAdapter.scrape(ctx);

    expect(r.price).toBe(4006);
    expect(r.unparsedOffer).toBeUndefined();
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1);
  });

  it('when the offer service errors, keeps the price with a warning and no mark', async () => {
    stubSite(async () => new Response('Server Error', { status: 500 }));
    const ctx = makeCtx();
    const r = await laReinaAdapter.scrape(ctx);

    expect(r.price).toBe(4006);
    expect(r.unparsedOffer).toBeUndefined();
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1);
  });

  it('when the session is missing (login redirect), keeps the price with a warning and no mark', async () => {
    stubSite(async () => new Response(LOGIN_REDIRECT, { status: 200 }));
    const ctx = makeCtx();
    const r = await laReinaAdapter.scrape(ctx);

    expect(r.price).toBe(4006);
    expect(r.unparsedOffer).toBeUndefined();
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1);
  });
});
