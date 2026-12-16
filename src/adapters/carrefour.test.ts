/**
 * Carrefour (its own VTEX copy, see carrefour.ts): stock before price, the
 * regions lookup with a browser User-Agent, and an empty answer asked again.
 *
 * The catalog fixture is the 2 l lavandina (`/lavandina-x5-2-l/p`, productId
 * 219731) as the public API returned it on 2026-12-16: listed with Price 0,
 * ListPrice 0, IsAvailable false and AvailableQuantity 0. Operators had
 * flagged it "No encontrado"; it is out of stock.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { carrefourAdapter, parseCarrefourResponse } from './carrefour.js';
import { BROWSER_USER_AGENT, clearRegionCache } from './vtex-region.js';
import type { Logger } from '../shared/logger.js';
import type { ScrapeContext, ScrapeResult } from './types.js';

const log = {
  info: () => undefined,
  debug: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => log,
} as unknown as Logger;

function lavandina(offer: Record<string, unknown>) {
  return [
    {
      productId: '219731',
      productName: 'Lavandina X.5 2 l.',
      brand: 'X-5',
      linkText: 'lavandina-x5-2-l',
      categories: ['/Limpieza/Lavandinas/', '/Limpieza/'],
      pricePerUnit: ['0'],
      items: [
        {
          itemId: '7496',
          ean: '7792389001510',
          sellers: [
            {
              sellerId: '1',
              sellerName: 'CARREFOUR',
              sellerDefault: true,
              commertialOffer: {
                Price: 0,
                ListPrice: 0,
                PriceWithoutDiscount: 0,
                IsAvailable: false,
                AvailableQuantity: 0,
                PromotionTeasers: [{ Name: 'Tarjeta Carrefour 10%' }],
                ...offer,
              },
            },
          ],
        },
      ],
    },
  ];
}

const ctx = { externalId: '219731', logger: log };

describe('parseCarrefourResponse: stock before price', () => {
  it('reads the listed lavandina with price 0 and quantity 0 as out of stock', () => {
    const r = parseCarrefourResponse(lavandina({}), ctx);
    expect(r.inStock).toBe(false);
    expect(r.price).toBe(0);
    expect(r.listPrice).toBeUndefined();
    expect(r.unitPrice).toBeUndefined();
    expect(r.promotions).toEqual([]);
    expect(r.productInfo?.name).toBe('Lavandina X.5 2 l.');
  });

  it('is still price_missing when the offer is sellable without a price', () => {
    expect(() =>
      parseCarrefourResponse(lavandina({ IsAvailable: true, AvailableQuantity: 12 }), ctx),
    ).toThrow(expect.objectContaining({ type: 'price_missing' }));
  });

  it('keeps reading an in-stock offer with its price and list price', () => {
    const r = parseCarrefourResponse(
      lavandina({ Price: 1500, ListPrice: 1800, IsAvailable: true, AvailableQuantity: 9 }),
      ctx,
    );
    expect(r).toMatchObject({ inStock: true, price: 1500, listPrice: 1800 });
  });
});

describe('carrefourAdapter.scrape', () => {
  const calls: Array<{ url: string; userAgent: string | undefined }> = [];

  function stubFetch(answer: (url: string) => { status: number; body: unknown }) {
    calls.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, userAgent: (init?.headers as Record<string, string> | undefined)?.['User-Agent'] });
        const { status, body } = answer(url);
        return {
          ok: status >= 200 && status < 300,
          status,
          text: async () => JSON.stringify(body),
          json: async () => body,
        } as Response;
      }),
    );
  }

  function scrapeCtx(): ScrapeContext {
    return {
      supermarketProductId: 'sp-1',
      externalId: '219731',
      externalUrl: 'https://www.carrefour.com.ar/lavandina-x5-2-l/p',
      config: {
        id: 'carrefour',
        name: 'Carrefour',
        baseUrl: null,
        rateLimitMs: 0,
        concurrency: 1,
        config: { zones: [{ id: 'caba', postalCode: '1414' }] },
      },
      logger: log,
    };
  }

  async function run(): Promise<ScrapeResult> {
    const pending = carrefourAdapter.scrape(scrapeCtx());
    pending.catch(() => undefined);
    await vi.runAllTimersAsync();
    return pending;
  }

  beforeEach(() => {
    clearRegionCache();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('asks for regions with a browser User-Agent and calls a product only another zone sells region_unavailable', async () => {
    stubFetch((url) => {
      if (url.includes('/checkout/pub/regions')) return { status: 200, body: [{ id: 'REG_CABA' }] };
      if (url.includes('regionId=REG_CABA')) {
        return { status: 200, body: lavandina({ Price: 2100, IsAvailable: true, AvailableQuantity: 4 }) };
      }
      return { status: 200, body: [] };
    });
    const err = await run().catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'region_unavailable' });
    const regions = calls.find((c) => c.url.includes('/checkout/pub/regions'));
    expect(regions?.userAgent).toBe(BROWSER_USER_AGENT);
  });

  it('never takes another zone\'s price: out of stock here stays out of stock', async () => {
    stubFetch((url) => {
      if (url.includes('/checkout/pub/regions')) return { status: 200, body: [{ id: 'REG_CABA' }] };
      if (url.includes('regionId=REG_CABA')) {
        return { status: 200, body: lavandina({ Price: 2100, IsAvailable: true, AvailableQuantity: 4 }) };
      }
      return { status: 200, body: lavandina({}) };
    });
    const r = await run();
    expect(r).toMatchObject({ inStock: false, price: 0 });
    expect(r.zoneUsed).toBeUndefined();
    expect(calls.some((c) => c.url.includes('/checkout/pub/regions'))).toBe(false);
  });

  it('keeps the lavandina out of stock when no zone has it', async () => {
    stubFetch((url) =>
      url.includes('/checkout/pub/regions')
        ? { status: 200, body: [{ id: 'REG_CABA' }] }
        : { status: 200, body: lavandina({}) },
    );
    const r = await run();
    expect(r).toMatchObject({ inStock: false, price: 0 });
  });

  it('is product_not_found, not region_unavailable, when the regions lookup is refused', async () => {
    stubFetch((url) =>
      url.includes('/checkout/pub/regions') ? { status: 429, body: {} } : { status: 200, body: [] },
    );
    const err = await run().catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'product_not_found' });
    expect((err as Error).message).toContain('1 unchecked (rate_limited x1)');
    // default catalog asked twice (empty answer), never the zone catalog
    expect(calls.filter((c) => c.url.includes('products/search'))).toHaveLength(2);
  });
});
