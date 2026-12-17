/**
 * Átomo reuses a PrestaShop id in two different ways:
 *   - the same listing gets a new barcode (Lysoform 1800 ml → 1760 ml);
 *   - the id is taken over by a different catalog SKU (lavandina fragancia →
 *     lavandina regular) while the original EAN moves to a new id.
 * Follow the first. Reject the second, then recover the original EAN by search.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetch as undiciFetch } from 'undici';
import { ScrapeError } from '../shared/errors.js';
import { atomoAdapter, atomoInStock, classifyAtomoRedirect, isAtomoListingUrl } from './atomo.js';
import type { Logger } from '../shared/logger.js';
import type { ScrapeContext } from './types.js';

vi.mock('undici', () => ({
  fetch: vi.fn(),
}));

const fetchMock = vi.mocked(undiciFetch);

const log = {
  info: () => undefined,
  debug: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => log,
} as unknown as Logger;

const FRAG_OLD =
  'https://atomoconviene.com/atomo-ecommerce/lavandina/43284-lavandina-ayudin-tradcional-1000-cc---7793253003715.html';
const FRAG_NEW =
  'https://atomoconviene.com/atomo-ecommerce/lavandina/19148-lavandina-frag-ayudin-lav-triple-pod--1000-ml---7793253003715.html';
const REGULAR =
  'https://atomoconviene.com/atomo-ecommerce/lavandina/43284-lavandina-ayudin-original-1000-ml---7790132098459.html';
const LYSO_OLD =
  'https://atomoconviene.com/atomo-ecommerce/limpiadores-de-pisos/84103-limpiad--piso-lysoform-c-lavanda-1800-ml---7790520995209.html';
const LYSO_NEW =
  'https://atomoconviene.com/atomo-ecommerce/limpiadores-de-pisos/84103-limpiad--piso-lysoform-c-lavanda-1760-ml---7790520028440.html';

function productHtml(name: string, ean: string, price: string): string {
  return `<!doctype html><html><head>
<script type="application/ld+json">
{"@context":"https://schema.org","@type":"Product","name":"${name}","gtin13":"${ean}","offers":{"@type":"Offer","price":"${price}","priceCurrency":"ARS","availability":"https://schema.org/InStock"}}
</script></head><body></body></html>`;
}

function resp(opts: { status: number; location?: string; body?: string }): Response {
  return {
    status: opts.status,
    ok: opts.status >= 200 && opts.status < 300,
    headers: { get: (name: string) => (name.toLowerCase() === 'location' ? opts.location ?? null : null) },
    text: async () => opts.body ?? '',
  } as unknown as Response;
}

function ctxFor(url: string): ScrapeContext {
  return {
    supermarketProductId: 'test',
    externalId: '1',
    externalUrl: url,
    config: { id: 'atomo', name: 'Átomo', baseUrl: null, rateLimitMs: 0, concurrency: 1, config: {} },
    logger: log,
  };
}

afterEach(() => {
  fetchMock.mockReset();
});

describe('classifyAtomoRedirect', () => {
  it('follows a same-EAN slug rename', () => {
    expect(
      classifyAtomoRedirect({
        fromUrl: FRAG_OLD,
        destUrl: FRAG_NEW,
        destIsOtherCatalogProduct: false,
      }),
    ).toBe('follow');
  });

  it('follows a same-id relabel whose new barcode is not another catalog product', () => {
    expect(
      classifyAtomoRedirect({
        fromUrl: LYSO_OLD,
        destUrl: LYSO_NEW,
        destIsOtherCatalogProduct: false,
      }),
    ).toBe('follow');
  });

  it('rejects a same-id redirect onto a different catalog SKU', () => {
    expect(
      classifyAtomoRedirect({
        fromUrl: FRAG_OLD,
        destUrl: REGULAR,
        destIsOtherCatalogProduct: true,
      }),
    ).toBe('reject');
  });

  it('rejects a redirect to the home page', () => {
    expect(
      classifyAtomoRedirect({
        fromUrl: FRAG_OLD,
        destUrl: 'https://atomoconviene.com/',
        destIsOtherCatalogProduct: false,
      }),
    ).toBe('reject');
  });
});

describe('atomo adapter — moved listings', () => {
  it('scrapes the relabeled Lysoform page and asks to store the new URL', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === LYSO_OLD) return resp({ status: 301, location: LYSO_NEW });
      if (url === LYSO_NEW) {
        return resp({
          status: 200,
          body: productHtml('LIMPIAD. PISO LYSOFORM C.LAVANDA 1760 ML.', '7790520028440', '6451'),
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const result = await atomoAdapter.scrape(ctxFor(LYSO_OLD));
    expect(result.price).toBe(6451);
    expect(result.canonicalUrl).toBe(LYSO_NEW);
    expect(result.productInfo?.ean).toBe('7790520028440');
  });

  it('does not take the regular lavandina price; it recovers the fragancia EAN by search', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === FRAG_OLD) return resp({ status: 301, location: REGULAR });
      if (url.includes('/busqueda?')) {
        return resp({
          status: 200,
          body: `<a href="${FRAG_NEW}">lavandina</a>`,
        });
      }
      if (url === FRAG_NEW) {
        return resp({
          status: 200,
          body: productHtml('LAVANDINA FRAG AYUDIN LAV TRIPLE POD. 1000 ML.', '7793253003715', '1890'),
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const result = await atomoAdapter.scrape(ctxFor(FRAG_OLD));
    expect(result.price).toBe(1890);
    expect(result.productInfo?.ean).toBe('7793253003715');
    expect(result.canonicalUrl).toBe(FRAG_NEW);
    const called = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(called.some((u) => u === REGULAR)).toBe(false);
  });
});

// A rename chain: the old `--<EAN>` URL, its `---<EAN>` form, and a later slug.
const CIF_OLD =
  'https://atomoconviene.com/atomo-ecommerce/desodorantes-y-desinfectantes/40035-desinfectante-de-ambiente-cif-aerosol-lavanda-360-cc--7791290795785.html';
const CIF_MID =
  'https://atomoconviene.com/atomo-ecommerce/desodorantes-y-desinfectantes/40035-desinf-ambiente-cif-aer-lavanda-360-cc---7791290795785.html';
const CIF_NEW =
  'https://atomoconviene.com/atomo-ecommerce/desodorantes-y-desinfectantes/40035-desinf-ambiente-cif-aerosol-lavanda-360-ml---7791290795785.html';
const LAVANDINAS = 'https://atomoconviene.com/atomo-ecommerce/191-lavandina';
const AYUDIN_4L =
  'https://atomoconviene.com/atomo-ecommerce/lavandina/63215-lavandina-ayudin-original-4000-ml---7793253006716.html';
const AYUDIN_4L_MOVED =
  'https://atomoconviene.com/atomo-ecommerce/lavandina/70001-lavandina-ayudin-original-4000-ml---7793253006716.html';
const NO_RESULTS = '<html><body><section id="products"><p>No hay productos</p></section></body></html>';

async function scrapeError(url: string): Promise<ScrapeError> {
  const err = await atomoAdapter.scrape(ctxFor(url)).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ScrapeError);
  return err as ScrapeError;
}

describe('isAtomoListingUrl', () => {
  it('is true for a category and for the shop home', () => {
    expect(isAtomoListingUrl(LAVANDINAS)).toBe(true);
    expect(isAtomoListingUrl('https://atomoconviene.com/atomo-ecommerce/')).toBe(true);
    expect(isAtomoListingUrl('https://atomoconviene.com/')).toBe(true);
  });

  it('is false for a product page', () => {
    expect(isAtomoListingUrl(AYUDIN_4L)).toBe(false);
    expect(isAtomoListingUrl(CIF_MID)).toBe(false);
  });
});

describe('atomo adapter — redirects', () => {
  it('follows a rename chain while it is still the same product', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === CIF_OLD) return resp({ status: 301, location: CIF_MID });
      if (url === CIF_MID) return resp({ status: 301, location: CIF_NEW });
      if (url === CIF_NEW) {
        return resp({ status: 200, body: productHtml('DESINF.AMBIENTE CIF AER LAVANDA 360 CC.', '7791290795785', '4640') });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const result = await atomoAdapter.scrape(ctxFor(CIF_OLD));
    expect(result.price).toBe(4640);
    expect(result.canonicalUrl).toBe(CIF_NEW);
  });

  it('a redirect to a category is region_unavailable, after a search that finds nothing', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === AYUDIN_4L) return resp({ status: 301, location: '/atomo-ecommerce/191-lavandina' });
      if (url.includes('/busqueda?')) return resp({ status: 200, body: NO_RESULTS });
      throw new Error(`unexpected fetch: ${url}`);
    });

    const err = await scrapeError(AYUDIN_4L);
    expect(err.type).toBe('region_unavailable');
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/busqueda?'))).toBe(true);
  });

  it('a rename that ends in a category is region_unavailable too', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === CIF_OLD) return resp({ status: 301, location: CIF_MID });
      if (url === CIF_MID) return resp({ status: 301, location: 'https://atomoconviene.com/atomo-ecommerce/189-desodorantes-y-desinfectantes' });
      if (url.includes('/busqueda?')) return resp({ status: 200, body: NO_RESULTS });
      throw new Error(`unexpected fetch: ${url}`);
    });

    expect((await scrapeError(CIF_OLD)).type).toBe('region_unavailable');
  });

  it('scrapes the EAN under its new id when the old one went to a category', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === AYUDIN_4L) return resp({ status: 301, location: LAVANDINAS });
      if (url.includes('/busqueda?')) return resp({ status: 200, body: `<a href="${AYUDIN_4L_MOVED}">lavandina</a>` });
      if (url === AYUDIN_4L_MOVED) {
        return resp({ status: 200, body: productHtml('LAVANDINA AYUDIN ORIGINAL 4000 ML.', '7793253006716', '5290') });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const result = await atomoAdapter.scrape(ctxFor(AYUDIN_4L));
    expect(result.price).toBe(5290);
    expect(result.canonicalUrl).toBe(AYUDIN_4L_MOVED);
  });

  it('a 404 is still product_not_found', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === LYSO_NEW) return resp({ status: 404 });
      if (url.includes('/busqueda?')) return resp({ status: 200, body: NO_RESULTS });
      throw new Error(`unexpected fetch: ${url}`);
    });

    expect((await scrapeError(LYSO_NEW)).type).toBe('product_not_found');
  });

  it('a redirect without a Location is a load failure, not "does not exist"', async () => {
    fetchMock.mockImplementation(async () => resp({ status: 301 }));
    expect((await scrapeError(AYUDIN_4L)).type).toBe('unknown');
  });
});

describe('atomoInStock', () => {
  const dataProduct = (availability: string): string =>
    `<div data-product="{&quot;id_product&quot;:40035,&quot;availability&quot;:&quot;${availability}&quot;,&quot;availability_message&quot;:&quot;&quot;}"></div>`;

  it('reads the JSON-LD availability when present', () => {
    expect(atomoInStock('http://schema.org/InStock', '')).toBe(true);
    expect(atomoInStock('http://schema.org/OutOfStock', dataProduct('available'))).toBe(false);
  });

  it("without it, reads PrestaShop's availability from data-product", () => {
    expect(atomoInStock(undefined, dataProduct('last_remaining_items'))).toBe(true);
    expect(atomoInStock(undefined, dataProduct('available'))).toBe(true);
    expect(atomoInStock(undefined, dataProduct('unavailable'))).toBe(false);
  });

  it('with no signal at all, the listed product is in stock', () => {
    expect(atomoInStock(undefined, '<html></html>')).toBe(true);
  });
});
