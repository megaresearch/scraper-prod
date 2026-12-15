import { describe, expect, it } from 'vitest';
import { ScrapeError } from '../shared/errors.js';
import { applyMamiPriceBlock, extractMamiPrices, readMamiPriceBlock } from './mami.js';
import type { ScrapeResult } from './types.js';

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
});
