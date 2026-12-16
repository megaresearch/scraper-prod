/**
 * La Anónima hides an article a sucursal does not offer by redirecting its page
 * to the homepage. A redirect in every sucursal is "hidden" (region_unavailable),
 * not "does not exist": the search still lists the article, and most of them
 * come back with a price under the same art id.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetch as undiciFetch } from 'undici';
import { ScrapeError } from '../shared/errors.js';
import { laAnonimaAdapter, laAnonimaSweepError } from './la-anonima.js';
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

const HOME = 'https://www.laanonima.com.ar/';
const PDP = 'https://www.laanonima.com.ar/repelente-aerosol-selton-x-165-cc/art_3344113/';

// The page's Product JSON-LD, trimmed to the fields the parser reads.
const PRODUCT_HTML = `<html><head><script type="application/ld+json">
{"@context":"https://schema.org","@type":"Product","name":"Repelente Aerosol Selton x 165 cc.","sku":"3344113","gtin":"7793253006792",
 "brand":{"@type":"Brand","name":"Selton"},
 "offers":{"@type":"Offer","availability":"https://schema.org/InStock","priceCurrency":"ARS","price":5000}}
</script></head><body></body></html>`;

/** What undici hands back after following redirects: the final URL and the body. */
function resp(opts: { status?: number; url: string; body?: string }): Response {
  const status = opts.status ?? 200;
  return {
    status,
    ok: status >= 200 && status < 300,
    url: opts.url,
    text: async () => opts.body ?? '',
  } as unknown as Response;
}

function ctx(): ScrapeContext {
  return {
    supermarketProductId: 'test',
    externalId: '3344113',
    externalUrl: PDP,
    config: { id: 'la-anonima', name: 'La Anónima', baseUrl: null, rateLimitMs: 0, concurrency: 1, config: {} },
    logger: log,
  };
}

/** The Cookie header of a mocked call, i.e. which sucursal it asked for. */
function sucursalOf(call: unknown[]): string | undefined {
  const init = call[1] as { headers?: Record<string, string> } | undefined;
  return init?.headers?.Cookie?.match(/Id-Sucursal-Super=(\d+)/)?.[1];
}

afterEach(() => {
  fetchMock.mockReset();
});

describe('la-anonima scrape — articles hidden by a home redirect', () => {
  it('is region_unavailable when every sucursal redirects to the homepage', async () => {
    fetchMock.mockImplementation(async () => resp({ url: HOME, body: '<html>portada</html>' }));

    const err = await laAnonimaAdapter.scrape(ctx()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ScrapeError);
    expect((err as ScrapeError).type).toBe('region_unavailable');
    expect((err as ScrapeError).message).toMatch(/in all \d+ super sucursales/);
    // It swept the whole list before giving up.
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
  });

  it('takes the price from the first sucursal that still shows the article', async () => {
    fetchMock.mockImplementation(async (_input, init) => {
      const cookie = (init as { headers?: Record<string, string> }).headers?.Cookie ?? '';
      if (cookie.includes('Id-Sucursal-Super=182;')) return resp({ url: PDP, body: PRODUCT_HTML });
      return resp({ url: HOME, body: '<html>portada</html>' });
    });

    const result = await laAnonimaAdapter.scrape(ctx());
    expect(result.price).toBe(5000);
    expect(result.inStock).toBe(true);
    expect(result.rawData).toMatchObject({ laAnonimaSucursal: 182 });
    expect(fetchMock.mock.calls.map(sucursalOf).slice(0, 2)).toEqual(['179', '182']);
  });

  it('is still product_not_found when every sucursal answers 404', async () => {
    fetchMock.mockImplementation(async () => resp({ status: 404, url: PDP }));

    const err = await laAnonimaAdapter.scrape(ctx()).catch((e: unknown) => e);
    expect((err as ScrapeError).type).toBe('product_not_found');
  });

  it('does not sweep on a WAF block', async () => {
    fetchMock.mockImplementation(async () => resp({ status: 403, url: PDP }));

    const err = await laAnonimaAdapter.scrape(ctx()).catch((e: unknown) => e);
    expect((err as ScrapeError).type).toBe('network_error');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('laAnonimaSweepError', () => {
  const hidden = (): ScrapeError =>
    new ScrapeError('region_unavailable', 'La Anónima redirected … to the homepage (article hidden in this sucursal)');

  it('reports a page it could not read before a hidden article', () => {
    const err = laAnonimaSweepError(
      [hidden(), new ScrapeError('selector_failed', 'no JSON-LD'), hidden()],
      PDP,
    );
    expect(err.type).toBe('selector_failed');
  });

  it('reports a listing without a price before a hidden article', () => {
    const err = laAnonimaSweepError([hidden(), new ScrapeError('price_missing', 'no price')], PDP);
    expect(err.type).toBe('price_missing');
  });

  it('reports a hidden article before a 404', () => {
    const err = laAnonimaSweepError([new ScrapeError('product_not_found', '404'), hidden()], PDP);
    expect(err.type).toBe('region_unavailable');
  });
});
