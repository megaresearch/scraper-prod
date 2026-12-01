/**
 * Átomo reuses a PrestaShop id in two different ways:
 *   - the same listing gets a new barcode (Lysoform 1800 ml → 1760 ml);
 *   - the id is taken over by a different catalog SKU (lavandina fragancia →
 *     lavandina regular) while the original EAN moves to a new id.
 * Follow the first. Reject the second, then recover the original EAN by search.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetch as undiciFetch } from 'undici';
import { atomoAdapter, classifyAtomoRedirect } from './atomo.js';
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
