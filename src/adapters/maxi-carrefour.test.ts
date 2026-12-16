/**
 * Maxi Carrefour price split: today's price stays `price`, the crossed-out
 * regular becomes `listPrice`, and the offer badge becomes the promotion name.
 *
 * And what a scrape says when no session shows a price: only sessions whose
 * canary still shows one count, a hidden price is price_missing, an empty
 * fragment is product_not_found, and no verifiable session is auth_required.
 * Fragments follow the shape of the saved ones (cart button with data-ean,
 * data-limit, data-price); network is a stubbed `fetch`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearMaxiCanaryCache,
  maxiCarrefourAdapter,
  parseMaxiCarrefourFragment,
} from './maxi-carrefour.js';
import type { Logger } from '../shared/logger.js';
import type { ScrapeContext } from './types.js';

function card(opts: {
  dataPrice: string;
  saleName?: string;
  struck?: string;
  relatedStruck?: string;
}): string {
  const struck = opts.struck
    ? `<div class="p_item_card_discounted_number_price"><s>${opts.struck}</s></div>`
    : '';
  const related = opts.relatedStruck
    ? `<div class="p_header">Productos Relacionados: </div>
       <div class="p_item_card_discounted_number_price"><s>${opts.relatedStruck}</s></div>
       <div class="cart_button" data-price="1" data-saleName="Otra oferta" data-ean="1" data-description="otro">`
    : '';
  return `
    <div class="sale_name">${opts.saleName ?? ''}</div>
    <div class="p_item_card_number_price">$ ${opts.dataPrice}</div>
    ${struck}
    <div class="cart_button" data-ean="7791813888468"
         data-description="gaseosa"
         data-saleName="${opts.saleName ?? ''}"
         data-price="${opts.dataPrice}"
         data-sector="bebidas" data-section="Gaseosas" data-category="Gaseosas cola">
    </div>
    ${related}
  `;
}

describe('parseMaxiCarrefourFragment offers', () => {
  it('keeps the selling price and stores the crossed-out regular plus the badge', () => {
    const parsed = parseMaxiCarrefourFragment(
      card({
        dataPrice: '2,990.00',
        saleName: 'Ahorro al Máximo',
        struck: '$ 3.737,50',
      }),
      { externalId: '7791813888468' },
      { hasSession: true },
    );
    expect(parsed.kind).toBe('ok');
    if (parsed.kind !== 'ok') return;
    expect(parsed.result.price).toBe(2990);
    expect(parsed.result.listPrice).toBe(3737.5);
    expect(parsed.result.promotions).toEqual([
      { type: 'discount', description: 'Ahorro al Máximo' },
    ]);
  });

  it('leaves list price empty when the product is not on offer', () => {
    const parsed = parseMaxiCarrefourFragment(
      card({ dataPrice: '1455' }),
      { externalId: '7790132098459' },
      { hasSession: true },
    );
    expect(parsed.kind).toBe('ok');
    if (parsed.kind !== 'ok') return;
    expect(parsed.result.price).toBe(1455);
    expect(parsed.result.listPrice).toBeUndefined();
    expect(parsed.result.promotions).toEqual([]);
  });

  it('ignores a strikethrough that belongs to a related product', () => {
    const parsed = parseMaxiCarrefourFragment(
      card({ dataPrice: '1455', relatedStruck: '$ 9.999,00' }),
      { externalId: '7790132098459' },
      { hasSession: true },
    );
    expect(parsed.kind).toBe('ok');
    if (parsed.kind !== 'ok') return;
    expect(parsed.result.listPrice).toBeUndefined();
    expect(parsed.result.promotions).toEqual([]);
  });

  it('drops a list price more than 10× the selling price', () => {
    const parsed = parseMaxiCarrefourFragment(
      card({ dataPrice: '100', struck: '$ 5.000,00' }),
      { externalId: '1' },
      { hasSession: true },
    );
    expect(parsed.kind).toBe('ok');
    if (parsed.kind !== 'ok') return;
    expect(parsed.result.listPrice).toBeUndefined();
  });
});

describe('parseMaxiCarrefourFragment stock and related cards', () => {
  it('reads a shown price with data-limit 0 as out of stock', () => {
    const html = card({ dataPrice: '1455' }).replace('data-ean=', 'data-limit="0" data-ean=');
    const parsed = parseMaxiCarrefourFragment(html, { externalId: '7790132098459' }, { hasSession: true });
    expect(parsed.kind).toBe('ok');
    if (parsed.kind !== 'ok') return;
    expect(parsed.result.inStock).toBe(false);
    expect(parsed.result.rawData?.['dataLimit']).toBe(0);
  });

  it('keeps a shown price with units left in stock', () => {
    const html = card({ dataPrice: '1455' }).replace('data-ean=', 'data-limit="40" data-ean=');
    const parsed = parseMaxiCarrefourFragment(html, { externalId: '7790132098459' }, { hasSession: true });
    expect(parsed.kind === 'ok' && parsed.result.inStock).toBe(true);
  });

  it('never takes the price of a related product when the main card has no cart button', () => {
    const html = `
      <div class="p_item_card_number_price">$ -</div>
      <div class="p_header">Productos Relacionados: </div>
      <div class="cart_button" data-ean="7798033333778" data-limit="34" data-price="3,690.00" data-description="otro">
    `;
    const parsed = parseMaxiCarrefourFragment(html, { externalId: '7790520997654' }, { hasSession: true });
    expect(parsed.kind).toBe('private');
  });
});

// -----------------------------------------------------------------------------
// scrape(): the sessions
// -----------------------------------------------------------------------------

const log = {
  info: () => undefined,
  debug: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => log,
} as unknown as Logger;

const PRODUCT = '7790520997654';
const CANARY_A = '7791290000011';
const CANARY_B = '7791290000028';

/** Main product card, as the saved fragments show it. */
function fragment(ean: string, dataPrice: string, dataLimit?: number): string {
  const limit = dataLimit === undefined ? '' : ` data-limit="${dataLimit}"`;
  return `
    <div class="p_item_card_number_price">$ ${dataPrice}</div>
    <div class="cart_button p_item_card_cart_button" data-ean="${ean}" data-description="producto"${limit}
         data-saleName="" data-um="3" data-package="12" data-price="${dataPrice}" data-sector="Limpieza">
    </div>`;
}

/** What each cookie answers for each EAN: a fragment, '' (empty) or an HTTP status. */
type Answers = Record<string, Record<string, string | number>>;

function stubMaxi(answers: Answers) {
  const calls: Array<{ cookie: string; ean: string }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const ean = /currentUrl=p\/([^&]+)/.exec(url)?.[1] ?? '';
      const cookie = ((init?.headers as Record<string, string>)['Cookie'] ?? '').replace('PHPSESSID=', '');
      calls.push({ cookie, ean });
      const answer = answers[cookie]?.[ean] ?? '';
      const status = typeof answer === 'number' ? answer : 200;
      const body = typeof answer === 'number' ? '' : answer;
      return { ok: status === 200, status, text: async () => body } as Response;
    }),
  );
  return calls;
}

function ctxWith(config: Record<string, unknown>, externalId = PRODUCT): ScrapeContext {
  return {
    supermarketProductId: 'sp-1',
    externalId,
    externalUrl: `https://comerciante.carrefour.com.ar/p/${externalId}`,
    config: { id: 'maxi-carrefour', name: 'Maxi', baseUrl: null, rateLimitMs: 0, concurrency: 1, config },
    logger: log,
  };
}

const TWO_SESSIONS = {
  phpSessId: 'A',
  canaryEan: CANARY_A,
  maxiSessions: [{ phpSessId: 'B', canaryEan: CANARY_B, seller: '217' }],
};

describe('maxiCarrefourAdapter.scrape across sessions', () => {
  beforeEach(() => clearMaxiCanaryCache());
  afterEach(() => vi.unstubAllGlobals());

  it('takes the price from the next session when the first hides it', async () => {
    stubMaxi({
      A: { [PRODUCT]: fragment(PRODUCT, 'private'), [CANARY_A]: fragment(CANARY_A, '1000') },
      B: { [PRODUCT]: fragment(PRODUCT, '5,449.00', 141) },
    });
    const r = await maxiCarrefourAdapter.scrape(ctxWith(TWO_SESSIONS));
    expect(r).toMatchObject({ price: 5449, inStock: true });
  });

  it('is price_missing, not product_not_found, when every live session hides the price', async () => {
    stubMaxi({
      A: { [PRODUCT]: fragment(PRODUCT, 'private', 0), [CANARY_A]: fragment(CANARY_A, '1000') },
      B: { [PRODUCT]: fragment(PRODUCT, 'private'), [CANARY_B]: fragment(CANARY_B, '2000') },
    });
    const err = await maxiCarrefourAdapter.scrape(ctxWith(TWO_SESSIONS)).catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'price_missing' });
    expect((err as Error).message).toContain('hidden in 2 of 2 live session(s) (data-limit 0)');
  });

  it('is product_not_found when no live session has it in its catalog', async () => {
    stubMaxi({
      A: { [PRODUCT]: '', [CANARY_A]: fragment(CANARY_A, '1000') },
      B: { [PRODUCT]: '', [CANARY_B]: fragment(CANARY_B, '2000') },
    });
    await expect(maxiCarrefourAdapter.scrape(ctxWith(TWO_SESSIONS))).rejects.toMatchObject({
      type: 'product_not_found',
    });
  });

  it('only counts the sessions whose canary shows a price', async () => {
    stubMaxi({
      // A is dead: its canary is hidden too, so its empty answer says nothing.
      A: { [PRODUCT]: '', [CANARY_A]: fragment(CANARY_A, 'private') },
      B: { [PRODUCT]: fragment(PRODUCT, 'private'), [CANARY_B]: fragment(CANARY_B, '2000') },
    });
    const err = await maxiCarrefourAdapter.scrape(ctxWith(TWO_SESSIONS)).catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'price_missing' });
    expect((err as Error).message).toContain('hidden in 1 of 1 live session(s)');
  });

  it('does not count a session without a canary: auth_required when none is left', async () => {
    stubMaxi({ N: { [PRODUCT]: fragment(PRODUCT, 'private') } });
    const err = await maxiCarrefourAdapter.scrape(ctxWith({ phpSessId: 'N' })).catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'auth_required' });
    expect((err as Error).message).toContain('1 without canaryEan');
  });

  it('is auth_required when every canary shows no price', async () => {
    stubMaxi({
      A: { [PRODUCT]: fragment(PRODUCT, 'private'), [CANARY_A]: fragment(CANARY_A, 'private') },
      B: { [PRODUCT]: fragment(PRODUCT, 'private'), [CANARY_B]: '' },
    });
    const err = await maxiCarrefourAdapter.scrape(ctxWith(TWO_SESSIONS)).catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'auth_required' });
    expect((err as Error).message).toContain('2 with a canary that shows no price');
  });

  it('does not take a hidden canary as proof that its own session is alive', async () => {
    stubMaxi({ A: { [CANARY_A]: fragment(CANARY_A, 'private') } });
    const err = await maxiCarrefourAdapter
      .scrape(ctxWith({ phpSessId: 'A', canaryEan: CANARY_A }, CANARY_A))
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'auth_required' });
  });

  it('reports a failed canary load as the load failure it is', async () => {
    stubMaxi({ A: { [PRODUCT]: fragment(PRODUCT, 'private'), [CANARY_A]: 429 } });
    await expect(
      maxiCarrefourAdapter.scrape(ctxWith({ phpSessId: 'A', canaryEan: CANARY_A })),
    ).rejects.toMatchObject({ type: 'rate_limited' });
  });

  it('probes each session canary once for a batch of hidden products', async () => {
    const calls = stubMaxi({
      A: { [PRODUCT]: fragment(PRODUCT, 'private'), '7790000000001': '', [CANARY_A]: fragment(CANARY_A, '1000') },
      B: { [PRODUCT]: fragment(PRODUCT, 'private'), '7790000000001': '', [CANARY_B]: fragment(CANARY_B, '2000') },
    });
    await maxiCarrefourAdapter.scrape(ctxWith(TWO_SESSIONS)).catch(() => undefined);
    await maxiCarrefourAdapter.scrape(ctxWith(TWO_SESSIONS, '7790000000001')).catch(() => undefined);
    expect(calls.filter((c) => c.ean === CANARY_A)).toHaveLength(1);
    expect(calls.filter((c) => c.ean === CANARY_B)).toHaveLength(1);
  });
});
