import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetch as undiciFetch } from 'undici';
import { ScrapeError } from '../shared/errors.js';
import {
  MAMI_NOT_FOUND_DISTRUST_MS,
  applyMamiPriceBlock,
  createMamiNotFoundGuard,
  extractMamiPrices,
  isMamiProductMissing,
  mamiAdapter,
  parseMamiResponse,
  readMamiPriceBlock,
} from './mami.js';
import type { Logger } from '../shared/logger.js';
import { marksUnreadPriceBlock, unreadPriceBlockMarkedSince } from './registry.js';
import type { ScrapeContext, ScrapeResult } from './types.js';

vi.mock('undici', () => ({
  fetch: vi.fn(),
  Agent: class {},
}));

const fetchMock = vi.mocked(undiciFetch);

const log = {
  info: () => undefined,
  debug: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => log,
} as unknown as Logger;

afterEach(() => {
  fetchMock.mockReset();
});

// A product page's main price block, as Super Mami renders it (trimmed).
const page = (current: string, antes?: string): string => `
  <div class="related"><span class="precio-unidad">$999.00</span></div>
  <!-- INICIO PRECIO LISTA Y DE REFERENCIA -->
  <span style="font-size:25px">$${current}</span> x un.
  <p>Precio s/Imp.Nac. $1,300.00</p>
  ${antes ? `<p class="precio-anterior">antes <span>$${antes}</span> x un.</p>` : ''}
  <!-- FIN PRECIO LISTA Y DE REFERENCIA -->`;

const json: ScrapeResult = {
  price: 1590,
  inStock: true,
  currency: 'ARS',
  tierUsed: 'api',
  rawData: { attributes: { 'sku.activePrice': ['1590.000000'] } },
};

describe('extractMamiPrices', () => {
  it('reads the current price and the "antes" from the main block only', () => {
    expect(extractMamiPrices(page('1,590.00', '1,990.00'))).toEqual({ current: 1590, regular: 1990 });
    expect(extractMamiPrices(page('1,990.00'))).toEqual({ current: 1990, regular: undefined });
    expect(extractMamiPrices('<html>challenge</html>')).toEqual({});
  });
});

describe('readMamiPriceBlock', () => {
  it('reads the page on the first try', async () => {
    const block = await readMamiPriceBlock(async () => page('1,590.00', '1,990.00'), 2, 0);
    expect(block).toEqual({ read: true, current: 1590, regular: 1990, attempts: 1 });
  });

  it('tries again when the fetch fails', async () => {
    const replies = [
      () => Promise.reject(new ScrapeError('network_timeout', 'Super Mami request timed out after 15000ms')),
      () => Promise.resolve(page('1,590.00', '1,990.00')),
    ];
    let n = 0;
    expect(await readMamiPriceBlock(() => replies[n++]!(), 2, 0)).toMatchObject({ read: true, regular: 1990, attempts: 2 });
  });

  it('tries again when the page comes without the price block', async () => {
    const bodies = ['<html>challenge</html>', page('1,590.00', '1,990.00')];
    let n = 0;
    expect(await readMamiPriceBlock(async () => bodies[n++]!, 2, 0)).toMatchObject({ read: true, regular: 1990, attempts: 2 });
  });

  it('gives up after the attempts, without throwing', async () => {
    let calls = 0;
    const block = await readMamiPriceBlock(async () => {
      calls++;
      return '<html>challenge</html>';
    }, 2, 0);
    expect(block).toEqual({ read: false, error: 'price block not found', attempts: 2 });
    expect(calls).toBe(2);
  });

  it('does not retry a page that is gone (404)', async () => {
    let calls = 0;
    const block = await readMamiPriceBlock(async () => {
      calls++;
      throw new ScrapeError('product_not_found', 'Super Mami returned 404');
    }, 2, 0);
    expect(block).toEqual({ read: false, error: 'Super Mami returned 404', attempts: 1 });
    expect(calls).toBe(1);
  });
});

describe('applyMamiPriceBlock', () => {
  it('the page wins: its price, and the "antes" as the regular', () => {
    const out = applyMamiPriceBlock(json, 1590, { read: true, current: 1590, regular: 1990, attempts: 1 });
    expect(out).toMatchObject({ price: 1590, listPrice: 1990 });
    expect(out.rawData).not.toHaveProperty('price_block');
  });

  it('a JSON price above the page is a stale regular hiding a sale', () => {
    const out = applyMamiPriceBlock({ ...json, price: 6190 }, 6190, { read: true, current: 3990, attempts: 1 });
    expect(out).toMatchObject({ price: 3990, listPrice: 6190 });
  });

  it('no regular when the page shows no offer', () => {
    const out = applyMamiPriceBlock(json, 1590, { read: true, current: 1590, attempts: 1 });
    expect(out.price).toBe(1590);
    expect(out.listPrice).toBeUndefined();
  });

  it('without the page, the JSON price stays and the row is marked unread', () => {
    const out = applyMamiPriceBlock(json, 1590, { read: false, error: 'price block not found', attempts: 2 });
    expect(out.price).toBe(1590);
    expect(out.listPrice).toBeUndefined();
    expect(out.rawData).toMatchObject({
      attributes: { 'sku.activePrice': ['1590.000000'] },
      price_block: 'unread',
      price_block_error: 'price block not found',
    });
  });

  it('the adapter declares that it marks unread pages, for the history scripts', () => {
    expect(mamiAdapter.marksUnreadPriceBlock).toBe(true);
    expect(marksUnreadPriceBlock('mami')).toBe(true);
    expect(marksUnreadPriceBlock('carrefour')).toBe(false);
    expect(marksUnreadPriceBlock('rosental')).toBe(false);
    expect(unreadPriceBlockMarkedSince('mami')).toBe('2026-12-17T01:45:00Z');
    expect(unreadPriceBlockMarkedSince('carrefour')).toBeNull();
  });
});

const SKU = '3020216-3020216-s';
const PDP = `https://www.supermami.com.ar/super/producto/harpic-bano-doy-pack-x-420-ml/_/A-${SKU}`;

/** `?format=json` of a product page, trimmed: the landing template and its product slot. */
function landing(productDetail: unknown[], recordState = `/_/A-${SKU}`): Record<string, unknown> {
  return {
    contents: [
      {
        '@type': 'NeticelS_ProductLandingPage',
        name: 'Neticel Product Landing Page',
        ProductDetailN: productDetail,
        ProductImageN: [{ '@type': 'NeticelT_ProductImage', name: 'Neticel Product Image' }],
      },
    ],
    canonicalLink: { recordState, contentPath: '/producto' },
    'endeca:siteState': { contentPath: `/producto/harpic-bano-doy-pack-x-420-ml${recordState}` },
  };
}

/** A product record as the slot carries it. */
function record(disponible?: string): Record<string, unknown> {
  return {
    attributes: {
      'product.displayName': ['Harpic Baño Doy Pack x 420 ml'],
      'product.ean': ['7791130000000'],
      'sku.activePrice': ['3590.000000'],
      ...(disponible !== undefined ? { 'product.disponible': [disponible] } : {}),
    },
  };
}

describe('parseMamiResponse — stock', () => {
  const ctx = { externalId: SKU, logger: log };

  it('only "Disponible" is in stock', () => {
    expect(parseMamiResponse(landing([record('Disponible')]), ctx).inStock).toBe(true);
    expect(parseMamiResponse(landing([record('Agotado')]), ctx).inStock).toBe(false);
    expect(parseMamiResponse(landing([record('No disponible')]), ctx).inStock).toBe(false);
  });

  it('without the flag, the listed product is in stock', () => {
    expect(parseMamiResponse(landing([record()]), ctx).inStock).toBe(true);
  });
});

describe('parseMamiResponse — a page without the product', () => {
  const ctx = { externalId: SKU, logger: log };

  it('is product_not_found when our record page comes with an empty product slot', () => {
    expect(isMamiProductMissing(landing([]), SKU)).toBe(true);
    expect(() => parseMamiResponse(landing([]), ctx)).toThrow(
      expect.objectContaining({ type: 'product_not_found' }),
    );
  });

  it('stays selector_failed when the page is for another record', () => {
    expect(isMamiProductMissing(landing([], '/_/A-9999999-9999999-s'), SKU)).toBe(false);
    expect(() => parseMamiResponse(landing([], '/_/A-9999999-9999999-s'), ctx)).toThrow(
      expect.objectContaining({ type: 'selector_failed' }),
    );
  });

  it('stays selector_failed when the product slot is not there at all', () => {
    expect(() => parseMamiResponse({ contents: [{ '@type': 'Other' }] }, ctx)).toThrow(
      expect.objectContaining({ type: 'selector_failed' }),
    );
  });
});

describe('createMamiNotFoundGuard', () => {
  const t0 = 1_800_000_000_000;

  it('a 404 with no recent 5xx is product_not_found', () => {
    const guard = createMamiNotFoundGuard();
    expect(guard.notFound('Super Mami returned 404', 404, t0).type).toBe('product_not_found');
  });

  it('a 404 soon after a 5xx is site_server_error', () => {
    const guard = createMamiNotFoundGuard();
    guard.noteServerError(t0);
    const err = guard.notFound('Super Mami returned 404', 404, t0 + 10 * 60_000);
    expect(err.type).toBe('site_server_error');
    expect(err.httpStatus).toBe(404);
    expect(err.retryable).toBe(true);
  });

  it('is believed again once the window has passed', () => {
    const guard = createMamiNotFoundGuard();
    guard.noteServerError(t0);
    expect(guard.notFound('x', 404, t0 + MAMI_NOT_FOUND_DISTRUST_MS + 1).type).toBe('product_not_found');
  });
});

// These share the adapter's own clock, so they run in this order.
describe('mamiAdapter.scrape — "not found" during a 5xx episode', () => {
  const ctx = (): ScrapeContext => ({
    supermarketProductId: 'test',
    externalId: SKU,
    externalUrl: PDP,
    config: { id: 'mami', name: 'Super Mami', baseUrl: null, rateLimitMs: 0, concurrency: 1, config: {} },
    logger: log,
  });
  const status = (code: number): Response =>
    ({ status: code, ok: code >= 200 && code < 300, text: async () => '' }) as unknown as Response;
  const json = (body: unknown): Response =>
    ({ status: 200, ok: true, text: async () => JSON.stringify(body) }) as unknown as Response;
  const errorOf = async (p: Promise<unknown>): Promise<ScrapeError> => {
    const err = await p.then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(ScrapeError);
    return err as ScrapeError;
  };

  it('with no 5xx before, a 404 is product_not_found', async () => {
    fetchMock.mockResolvedValue(status(404));
    expect((await errorOf(mamiAdapter.scrape(ctx()))).type).toBe('product_not_found');
  });

  it('a 404 right after a 503 is site_server_error', async () => {
    fetchMock.mockResolvedValueOnce(status(503));
    expect((await errorOf(mamiAdapter.scrape(ctx()))).type).toBe('site_server_error');

    fetchMock.mockResolvedValueOnce(status(404));
    const err = await errorOf(mamiAdapter.scrape(ctx()));
    expect(err.type).toBe('site_server_error');
    expect(err.message).toMatch(/404/);
  });

  it('so is a page without the product right after a 503', async () => {
    fetchMock.mockResolvedValueOnce(json(landing([])));
    expect((await errorOf(mamiAdapter.scrape(ctx()))).type).toBe('site_server_error');
  });
});
