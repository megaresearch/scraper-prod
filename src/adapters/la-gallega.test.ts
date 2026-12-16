/**
 * La Gallega error types: a missing external_id is our configuration, not the
 * product (`unknown`, not retried); "not found" is only the site's 404.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { laGallegaAdapter } from './la-gallega.js';
import { ScrapeError } from '../shared/errors.js';
import type { Logger } from '../shared/logger.js';
import type { ScrapeContext } from './types.js';

const PRODUCT_URL = 'https://www.lagallega.com.ar/productosdet.asp?Pr=10355';

const DETAIL_HTML =
  '<div class="tile" data-image="Fotos/Articulos/10355.jpg" alt="7790000000048 - lavandina x 1 l"></div>' +
  `<div class="DetallPrec"><div class='izq'>$5.207,2</div></div>`;

function makeCtx(externalId: string | null): ScrapeContext {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return {
    supermarketProductId: 'sp-1',
    externalId,
    externalUrl: null,
    config: { id: 'la-gallega', name: 'La Gallega', baseUrl: null, rateLimitMs: 0, concurrency: 1, config: {} },
    logger: logger as unknown as Logger,
  };
}

function stubSite(res: () => Response): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string) => {
    if (url === PRODUCT_URL) return res();
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function scrapeError(ctx: ScrapeContext): Promise<ScrapeError> {
  const err = await laGallegaAdapter.scrape(ctx).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ScrapeError);
  return err as ScrapeError;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('laGallegaAdapter.scrape error types', () => {
  it('an empty external_id is a configuration error, not a missing product, and is not retried', async () => {
    const fetchMock = stubSite(() => new Response(DETAIL_HTML));
    const err = await scrapeError(makeCtx(null));

    expect(err.type).toBe('unknown');
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/configuration error/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a 404 is product_not_found', async () => {
    stubSite(() => new Response('', { status: 404 }));
    const err = await scrapeError(makeCtx('10355'));

    expect(err.type).toBe('product_not_found');
  });

  it('a product page with a price is scraped', async () => {
    stubSite(() => new Response(DETAIL_HTML, { status: 200 }));
    const r = await laGallegaAdapter.scrape(makeCtx('10355'));

    expect(r).toMatchObject({ price: 5207.2, inStock: true, productInfo: { ean: '7790000000048' } });
  });
});
