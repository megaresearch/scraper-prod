/**
 * The VTEX factory: stock is read before price, an empty catalog answer is
 * asked again before the product is called missing, a zone that can't be
 * checked doesn't count as "not found", and Cencosud doesn't sweep zones.
 *
 * Network is a stubbed global `fetch` routed by URL. The catalog fixture is
 * Carrefour's 2 l lavandina as the public API returned it on 2026-12-16
 * (productId 219731): listed, Price 0, AvailableQuantity 0.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVtexAdapter, parseVtexResponse } from './vtex.js';
import { veaAdapter } from './vea.js';
import { clearRegionCache } from './vtex-region.js';
import { ScrapeError } from '../shared/errors.js';
import type { Logger } from '../shared/logger.js';
import type { ScrapeContext, ScrapeResult, SupermarketAdapter } from './types.js';

const log = {
  info: () => undefined,
  debug: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => log,
} as unknown as Logger;

interface Offer {
  Price?: number;
  ListPrice?: number;
  PriceWithoutDiscount?: number;
  IsAvailable?: boolean;
  AvailableQuantity?: number;
}

/** One catalog product with a single default seller carrying `offer`. */
function catalog(offer: Offer) {
  return [
    {
      productId: '219731',
      productName: 'Lavandina X.5 2 l.',
      brand: 'X-5',
      linkText: 'lavandina-x5-2-l',
      categories: ['/Limpieza/Lavandinas/', '/Limpieza/'],
      items: [
        {
          itemId: '7496',
          ean: '7792389001510',
          sellers: [
            {
              sellerId: '1',
              sellerName: 'CARREFOUR',
              sellerDefault: true,
              commertialOffer: { PromotionTeasers: [], ...offer },
            },
          ],
        },
      ],
    },
  ];
}

/** As returned live: listed, nothing to sell. */
const SIN_STOCK = { Price: 0, ListPrice: 0, PriceWithoutDiscount: 0, IsAvailable: false, AvailableQuantity: 0 };
const EN_STOCK = { Price: 1890, ListPrice: 1890, PriceWithoutDiscount: 1890, IsAvailable: true, AvailableQuantity: 40 };

type Route = { status: number; body: unknown };

/** Stub fetch: each URL substring maps to a queue of answers (the last one repeats). */
function stubFetch(routes: Record<string, Route[]>) {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: string | URL) => {
    const url = String(input);
    calls.push(url);
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) throw new Error(`unexpected fetch ${url}`);
    const queue = routes[key]!;
    const answer = queue.length > 1 ? queue.shift()! : queue[0]!;
    return {
      ok: answer.status >= 200 && answer.status < 300,
      status: answer.status,
      text: async () => JSON.stringify(answer.body),
      json: async () => answer.body,
    } as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

function ctxFor(adapterConfig: Record<string, unknown> = {}): ScrapeContext {
  return {
    supermarketProductId: 'sp-1',
    externalId: '219731',
    externalUrl: null,
    config: { id: 'x', name: 'X', baseUrl: null, rateLimitMs: 0, concurrency: 1, config: adapterConfig },
    logger: log,
  };
}

/** Run a scrape while fake timers let the 1 s empty-answer pause go by. */
async function scrapeWithTimers(adapter: SupermarketAdapter, ctx: ScrapeContext): Promise<ScrapeResult> {
  const pending = adapter.scrape(ctx);
  pending.catch(() => undefined);
  await vi.runAllTimersAsync();
  return pending;
}

const TWO_ZONES = {
  zones: [
    { id: 'caba', postalCode: '1414' },
    { id: 'cordoba', postalCode: '5000' },
  ],
};

beforeEach(() => {
  clearRegionCache();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('parseVtexResponse: stock before price', () => {
  const ctx = { externalId: '219731', logger: log };

  it('reads a listed offer with price 0 and quantity 0 as out of stock', () => {
    const r = parseVtexResponse(catalog(SIN_STOCK), ctx, 'Carrefour');
    expect(r.inStock).toBe(false);
    expect(r.price).toBe(0);
    expect(r.listPrice).toBeUndefined();
    expect(r.promotions).toEqual([]);
    expect(r.productInfo?.ean).toBe('7792389001510');
  });

  it('is out of stock when only the quantity says so', () => {
    const r = parseVtexResponse(catalog({ Price: 0, IsAvailable: true, AvailableQuantity: 0 }), ctx, 'Dia');
    expect(r.inStock).toBe(false);
  });

  it('is out of stock when only the flag says so and the price is missing', () => {
    const r = parseVtexResponse(catalog({ IsAvailable: false }), ctx, 'Dia');
    expect(r.inStock).toBe(false);
  });

  it('keeps the price of an out-of-stock offer that has one', () => {
    const r = parseVtexResponse(catalog({ ...EN_STOCK, IsAvailable: false, AvailableQuantity: 0 }), ctx, 'Vea');
    expect(r).toMatchObject({ inStock: false, price: 1890 });
  });

  it('is still price_missing when the offer is sellable but has no price', () => {
    expect(() =>
      parseVtexResponse(catalog({ Price: 0, IsAvailable: true, AvailableQuantity: 5 }), ctx, 'Dia'),
    ).toThrow(expect.objectContaining({ type: 'price_missing' }));
  });

  it('is price_missing when neither the stock nor the price is given', () => {
    expect(() => parseVtexResponse(catalog({}), ctx, 'Dia')).toThrow(
      expect.objectContaining({ type: 'price_missing' }),
    );
  });

  it('reads an in-stock offer as before', () => {
    expect(parseVtexResponse(catalog(EN_STOCK), ctx, 'Dia')).toMatchObject({ inStock: true, price: 1890 });
  });
});

describe('createVtexAdapter with the zone sweep', () => {
  const dia = createVtexAdapter({ id: 'dia', name: 'Dia', host: 'diaonline.example' });

  it('asks the catalog once more after an empty answer, then uses the product', async () => {
    const calls = stubFetch({
      'products/search': [
        { status: 200, body: [] },
        { status: 200, body: catalog(EN_STOCK) },
      ],
    });
    const r = await scrapeWithTimers(dia, ctxFor(TWO_ZONES));
    expect(r).toMatchObject({ inStock: true, price: 1890 });
    expect(calls).toHaveLength(2);
  });

  it('is product_not_found when no zone can be checked (regions lookup 500)', async () => {
    const calls = stubFetch({
      'checkout/pub/regions': [{ status: 500, body: { error: { code: 'ORD021.6' } } }],
      'products/search': [{ status: 200, body: [] }],
    });
    const err = await scrapeWithTimers(dia, ctxFor(TWO_ZONES)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ScrapeError);
    expect(err).toMatchObject({ type: 'product_not_found' });
    expect((err as Error).message).toContain('2 unchecked (site_server_error x2)');
    expect((err as Error).cause).toMatchObject({ type: 'product_not_found' });
    // default catalog twice (the empty-answer retry), no zone catalog call
    expect(calls.filter((u) => u.includes('products/search'))).toHaveLength(2);
  });

  it('is region_unavailable when a zone lists the product without stock', async () => {
    stubFetch({
      'checkout/pub/regions': [{ status: 200, body: [{ id: 'REGION_X' }] }],
      'regionId=REGION_X': [{ status: 200, body: catalog(SIN_STOCK) }],
      'products/search': [{ status: 200, body: [] }],
    });
    const err = await scrapeWithTimers(dia, ctxFor(TWO_ZONES)).catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'region_unavailable' });
  });

  it('keeps the default out-of-stock result when no zone has stock', async () => {
    stubFetch({
      'checkout/pub/regions': [{ status: 200, body: [{ id: 'REGION_X' }] }],
      'products/search': [{ status: 200, body: catalog(SIN_STOCK) }],
    });
    const r = await scrapeWithTimers(dia, ctxFor(TWO_ZONES));
    expect(r).toMatchObject({ inStock: false, price: 0 });
    expect(r.zoneUsed).toBeUndefined();
  });

  it('does not call a CP with no region "not found": it is a config problem', async () => {
    stubFetch({
      'checkout/pub/regions': [{ status: 200, body: [] }],
      'products/search': [{ status: 200, body: [] }],
    });
    const err = await scrapeWithTimers(dia, ctxFor(TWO_ZONES)).catch((e: unknown) => e);
    expect((err as Error).message).toContain('2 unchecked (unknown x2)');
  });
});

describe('Cencosud (Vea, Jumbo, Disco) does not sweep zones', () => {
  it('reports product_not_found after the retry and never asks for regions', async () => {
    const calls = stubFetch({ 'products/search': [{ status: 200, body: [] }] });
    const err = await scrapeWithTimers(veaAdapter, ctxFor(TWO_ZONES)).catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'product_not_found' });
    expect(calls).toHaveLength(2);
    expect(calls.some((u) => u.includes('regions'))).toBe(false);
  });

  it('keeps price_missing as price_missing', async () => {
    stubFetch({
      'products/search': [{ status: 200, body: catalog({ Price: 0, IsAvailable: true, AvailableQuantity: 3 }) }],
    });
    const err = await scrapeWithTimers(veaAdapter, ctxFor()).catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'price_missing' });
  });
});

describe('createVtexAdapter with a sales-channel sweep', () => {
  const abastecedor = createVtexAdapter({
    id: 'el-abastecedor',
    name: 'El Abastecedor',
    host: 'abastecedor.example',
    salesChannels: [2, 3],
  });

  it('asks the default channel once more when no channel listed the product', async () => {
    const calls = stubFetch({
      'sc=2': [{ status: 200, body: [] }],
      'sc=3': [{ status: 200, body: [] }],
      'products/search': [
        { status: 200, body: [] },
        { status: 200, body: catalog(EN_STOCK) },
      ],
    });
    const r = await scrapeWithTimers(abastecedor, ctxFor());
    expect(r).toMatchObject({ inStock: true, price: 1890 });
    expect(calls).toHaveLength(4);
  });

  it('does not ask again when a fallback channel carries it', async () => {
    const calls = stubFetch({
      'sc=2': [{ status: 200, body: catalog(EN_STOCK) }],
      'products/search': [{ status: 200, body: [] }],
    });
    const r = await scrapeWithTimers(abastecedor, ctxFor());
    expect(r.zoneUsed).toBe('sc=2');
    expect(calls).toHaveLength(2);
  });

  it('is product_not_found when the second ask is empty too', async () => {
    stubFetch({ 'products/search': [{ status: 200, body: [] }] });
    const err = await scrapeWithTimers(abastecedor, ctxFor()).catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'product_not_found' });
  });

  it('returns out of stock instead of price_missing for a listed offer without stock', async () => {
    stubFetch({ 'products/search': [{ status: 200, body: catalog(SIN_STOCK) }] });
    const r = await scrapeWithTimers(abastecedor, ctxFor());
    expect(r.inStock).toBe(false);
  });
});

describe('createVtexAdapter with the branch-seller fallback (ChangoMas)', () => {
  const changomas = createVtexAdapter({
    id: 'changomas',
    name: 'ChangoMas',
    host: 'masonline.example',
    storeSellerFallback: { postalCode: '1414' },
  });

  it('asks the catalog once more after an empty answer', async () => {
    const calls = stubFetch({
      'products/search': [
        { status: 200, body: [] },
        { status: 200, body: catalog(EN_STOCK) },
      ],
    });
    const r = await scrapeWithTimers(changomas, ctxFor());
    expect(r).toMatchObject({ inStock: true, price: 1890 });
    expect(calls).toHaveLength(2);
  });

  it('is product_not_found when both answers are empty', async () => {
    stubFetch({ 'products/search': [{ status: 200, body: [] }] });
    const err = await scrapeWithTimers(changomas, ctxFor()).catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'product_not_found' });
  });
});
