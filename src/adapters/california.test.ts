/**
 * California error types: a missing external_id is our configuration, not the
 * product (`unknown`, not retried); "not found" is only the Store API's 404; a
 * 200 without a product is a body we can't read (`parse_failed`).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { californiaAdapter } from './california.js';
import { ScrapeError } from '../shared/errors.js';
import type { Logger } from '../shared/logger.js';
import type { ScrapeContext } from './types.js';

const PRODUCT_URL = 'https://www.californiasa.com.ar/wp-json/wc/store/v1/products/4242';

function makeCtx(externalId: string | null): ScrapeContext {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return {
    supermarketProductId: 'sp-1',
    externalId,
    externalUrl: null,
    config: { id: 'california', name: 'California', baseUrl: null, rateLimitMs: 0, concurrency: 1, config: {} },
    logger: logger as unknown as Logger,
  };
}

function stubApi(res: () => Response): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string) => {
    if (url === PRODUCT_URL) return res();
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function scrapeError(ctx: ScrapeContext): Promise<ScrapeError> {
  const err = await californiaAdapter.scrape(ctx).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ScrapeError);
  return err as ScrapeError;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('californiaAdapter.scrape error types', () => {
  it('an empty external_id is a configuration error, not a missing product, and is not retried', async () => {
    const fetchMock = stubApi(() => new Response('{}'));
    const err = await scrapeError(makeCtx('  '));

    expect(err.type).toBe('unknown');
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/configuration error/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a 404 from the Store API is product_not_found', async () => {
    stubApi(() => new Response('{"code":"woocommerce_rest_product_invalid_id"}', { status: 404 }));
    const err = await scrapeError(makeCtx('4242'));

    expect(err.type).toBe('product_not_found');
    expect(err.httpStatus).toBe(404);
  });

  it('a 200 without a product id is parse_failed, not product_not_found', async () => {
    stubApi(() => new Response('[]', { status: 200 }));
    const err = await scrapeError(makeCtx('4242'));

    expect(err.type).toBe('parse_failed');
  });

  it('a product with a price is scraped', async () => {
    stubApi(
      () =>
        new Response(
          JSON.stringify({
            id: 4242,
            name: 'Lavandina 1 L',
            sku: '7790000000031',
            is_in_stock: true,
            prices: { price: '288000', regular_price: '288000', currency_code: 'ARS', currency_minor_unit: 2 },
          }),
          { status: 200 },
        ),
    );
    const r = await californiaAdapter.scrape(makeCtx('4242'));

    expect(r).toMatchObject({ price: 2880, inStock: true });
  });
});
