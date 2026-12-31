import { describe, expect, it } from 'vitest';
import type { Promotion } from '../adapters/types.js';
import {
  decideFlyerRegular,
  decideManualRegular,
  decideWebRegular,
  endOfBuenosAiresDay,
  flyerRegularWindow,
  isOfferBadge,
  isWebSource,
  pickFlyerRegular,
  pickLastRegular,
  provenRegular,
  storedOfferBadge,
  webDropFromHistory,
  webOfferSignal,
  type RegularCandidate,
} from './regularPolicy.js';

const row = (over: Partial<RegularCandidate>): RegularCandidate => ({
  id: 1,
  scraped_at: '2026-11-13T12:00:00Z',
  status: 'ok',
  price: 3229,
  list_price: null,
  promotion_1: null,
  raw_data: null,
  ...over,
});

const badge = (description: string, type: Promotion['type'] = 'discount'): Promotion => ({ type, description });
const history = { regular: 3229, snapshotId: 7, scrapedAt: '2026-11-13T12:00:00Z' };

describe('provenRegular', () => {
  it('takes a plain web price and a struck price', () => {
    expect(provenRegular(row({}))).toBe(3229);
    expect(provenRegular(row({ price: 2289, list_price: 2949 }))).toBe(2949);
  });

  it('does not take an offer as a regular', () => {
    expect(provenRegular(row({ price: 2199, promotion_1: 'Folleto Maxi' }))).toBeNull();
    expect(provenRegular(row({ raw_data: { source: 'revista' } }))).toBeNull();
    expect(provenRegular(row({ status: 'out_of_stock' }))).toBeNull();
  });

  it('does not take a price under any offer badge, in any chain', () => {
    // Átomo, La Coope en casa, Maxi Carrefour: a product promotion without an offer price.
    expect(provenRegular(row({ price: 2570, promotion_1: 'En oferta' }))).toBeNull();
    expect(provenRegular(row({ price: 1099, promotion_1: 'Promoción' }))).toBeNull();
    expect(provenRegular(row({ price: 1299, promotion_1: 'Oferta por Bulto', offer_price_1: null }))).toBeNull();
  });

  it('takes a price whose promotion has its own offer price, or is a card deal', () => {
    expect(provenRegular(row({ price: 3239, promotion_1: 'PROMO-2do al 70%', offer_price_1: 2105.35 }))).toBe(3239);
    expect(provenRegular(row({ price: 2900, promotion_1: 'Tarjeta Carrefour 15%' }))).toBe(2900);
  });

  it('a struck price under a badge still proves the struck one', () => {
    expect(provenRegular(row({ price: 2570, list_price: 3756, promotion_1: 'En oferta' }))).toBe(3756);
  });

  it('does not chain an inferred regular', () => {
    const inferred = { regular: 3229, snapshot_id: 1, scraped_at: 'x', reason: 'offer_badge' };
    expect(provenRegular(row({ list_price: 3229, price: 2199, raw_data: { regular_from_history: inferred } }))).toBeNull();
    expect(provenRegular(row({ raw_data: { regular_missing: true } }))).toBeNull();
  });

  it('takes a flyer price the operator confirmed as the regular in the review', () => {
    const review = { source: 'revista', regular_from_review: { regular: 1389, reason: 'flyer_price' } };
    expect(provenRegular(row({ price: 1389, raw_data: review }))).toBe(1389);
    expect(provenRegular(row({ price: 1389, raw_data: { source: 'revista-carry-forward', ...review } }))).toBe(1389);
  });

  it('takes the regular a flyer printed next to its offer, and an in-store regular', () => {
    expect(provenRegular(row({ price: 1416, list_price: 1915, raw_data: { source: 'revista' } }))).toBe(1915);
    expect(provenRegular(row({ price: 1915, raw_data: { source: 'instore' } }))).toBe(1915);
  });
});

describe('pickLastRegular', () => {
  const before = new Date('2026-11-20T12:00:00Z');

  it('picks the latest proven regular in the window', () => {
    const got = pickLastRegular(
      [
        row({ id: 1, scraped_at: '2026-11-10T12:00:00Z', price: 3100 }),
        row({ id: 2, scraped_at: '2026-11-19T12:00:00Z', price: 2189, promotion_1: 'Folleto Maxi' }),
        row({ id: 3, scraped_at: '2026-11-18T12:00:00Z', price: 3229 }),
      ],
      before,
    );
    expect(got).toEqual({ regular: 3229, snapshotId: 3, scrapedAt: '2026-11-18T12:00:00Z' });
  });

  it('ignores rows older than 30 days or not before the date', () => {
    expect(
      pickLastRegular(
        [
          row({ id: 1, scraped_at: '2026-10-20T11:59:00Z' }),
          row({ id: 2, scraped_at: '2026-11-20T12:00:00Z' }),
        ],
        before,
      ),
    ).toBeNull();
  });
});

describe('pickFlyerRegular (the day of the flyer first, F5.1)', () => {
  // A flyer approved at 10:20 in Buenos Aires; the store visit came at 14:50.
  const flyerAt = new Date('2026-08-24T13:20:00Z');
  const lastWeek = row({ id: 1, scraped_at: '2026-08-18T17:50:00Z', price: 3254, raw_data: { source: 'instore' } });
  const sameDayLater = row({ id: 2, scraped_at: '2026-08-24T17:50:00Z', price: 3350, raw_data: { source: 'instore' } });

  it('takes the store visit of the same day, also when it came after the flyer', () => {
    expect(pickFlyerRegular([lastWeek, sameDayLater], flyerAt)).toEqual({
      regular: 3350,
      snapshotId: 2,
      scrapedAt: '2026-08-24T17:50:00Z',
    });
  });

  it('without one that day, the last of the 30 days before', () => {
    expect(pickFlyerRegular([lastWeek], flyerAt)?.snapshotId).toBe(1);
  });

  it('not the next day: 21:30 in Buenos Aires is still the 24th, 03:30 UTC of the 25th is not', () => {
    const lateThatDay = row({ id: 3, scraped_at: '2026-08-25T00:30:00Z', price: 3400 });
    const nextDay = row({ id: 4, scraped_at: '2026-08-25T03:30:00Z', price: 3500 });
    expect(pickFlyerRegular([lastWeek, lateThatDay, nextDay], flyerAt)?.snapshotId).toBe(3);
  });

  it('the 30 days count back from the flyer, not from the end of its day', () => {
    const old = row({ id: 5, scraped_at: '2026-07-25T13:00:00Z', price: 3000 });
    expect(pickFlyerRegular([old], flyerAt)).toBeNull();
    expect(pickFlyerRegular([old], new Date('2026-08-24T12:59:00Z'))?.snapshotId).toBe(5);
  });

  it('the window ends with the Buenos Aires day', () => {
    expect(endOfBuenosAiresDay(flyerAt).toISOString()).toBe('2026-08-25T03:00:00.000Z');
    expect(endOfBuenosAiresDay(new Date('2026-08-25T02:59:00Z')).toISOString()).toBe('2026-08-25T03:00:00.000Z');
    const w = flyerRegularWindow(flyerAt);
    expect(w.before.getTime() - w.days * 86_400_000).toBe(flyerAt.getTime() - 30 * 86_400_000);
  });
});

describe('isOfferBadge', () => {
  it('is a product promotion that gives no price, percentage, amount or quantity', () => {
    expect(isOfferBadge(badge('En oferta', 'unknown'))).toBe(true);
    expect(isOfferBadge(badge('Folleto Maxi'))).toBe(true);
    expect(isOfferBadge(badge('Oferta por Bulto'))).toBe(true);
    expect(isOfferBadge(badge('Promoción'))).toBe(true);
    expect(isOfferBadge(badge('Un cartel que nadie vio antes'))).toBe(true);
  });

  it('is not a promotion with its own price, a quantity deal, or a card or loyalty deal', () => {
    expect(isOfferBadge({ type: 'discount', description: 'En oferta', offerPrice: 2570 })).toBe(false);
    expect(isOfferBadge({ type: 'discount', description: '15% off', discountPct: 15 })).toBe(false);
    expect(isOfferBadge({ type: 'discount', description: 'Ahorrá', discountAmount: 500 })).toBe(false);
    expect(isOfferBadge(badge('PROMO-2do al 50% Max 8 unidades', 'bundle'))).toBe(false);
    expect(isOfferBadge(badge('Llevá 3 pagá 2', 'bundle'))).toBe(false);
    expect(isOfferBadge(badge('3x2', 'bundle'))).toBe(false);
    expect(isOfferBadge(badge('Tarjeta Carrefour 15%', 'payment_method'))).toBe(false);
    expect(isOfferBadge(badge('PROMO-2do al 50% Mi Crf Max 8 unidades'))).toBe(false);
    expect(isOfferBadge(badge('  '))).toBe(false);
  });

  it('is not a promotion whose text gives a percentage it was not priced with', () => {
    expect(isOfferBadge(badge('25% — vigente 20/11 al 22/11'))).toBe(false);
  });

  it('reads the same off a stored row', () => {
    const stored = { price: 2570, list_price: null, promotion_1: 'En oferta', offer_price_1: null };
    expect(storedOfferBadge(stored)).toBe(true);
    expect(storedOfferBadge({ ...stored, offer_price_1: 2400 })).toBe(false);
    expect(storedOfferBadge({ ...stored, list_price: 3756 })).toBe(false);
    expect(storedOfferBadge({ ...stored, promotion_1: 'Tarjeta Coto 20%' })).toBe(false);
    expect(storedOfferBadge({ ...stored, promotion_1: null })).toBe(false);
    // A quantity deal stored before the export priced it is not a badge.
    expect(storedOfferBadge({ ...stored, promotion_1: 'PROMO-2do al 70% Max 8 unidades' })).toBe(false);
    expect(storedOfferBadge({ ...stored, promotion_1: '35% off' })).toBe(false);
  });

  it('web sources are the site and its readers, not flyers, visits or prices typed by hand', () => {
    expect(isWebSource(undefined)).toBe(true);
    expect(isWebSource('ecomodico_offer')).toBe(true);
    expect(isWebSource('revista')).toBe(false);
    expect(isWebSource('instore-carry-forward')).toBe(false);
    expect(isWebSource('manual')).toBe(false);
  });
});

describe('decideWebRegular, in any chain', () => {
  it('Átomo: the gel at 2570 under "En oferta" keeps the last regular, 3756', () => {
    const d = decideWebRegular({
      price: 2570,
      promotions: [badge('En oferta', 'unknown')],
      history: { regular: 3756, snapshotId: 11, scrapedAt: '2026-12-10T12:00:00Z' },
    });
    expect(d).toMatchObject({ kind: 'from_history', listPrice: 3756, mark: { reason: 'offer_badge', snapshot_id: 11 } });
  });

  it('Maxi Carrefour: "Folleto Maxi" at 2199 keeps the last regular, 3229', () => {
    const d = decideWebRegular({ price: 2199, promotions: [badge('Folleto Maxi')], history });
    expect(d).toMatchObject({ kind: 'from_history', listPrice: 3229, mark: { reason: 'offer_badge', snapshot_id: 7 } });
  });

  it('Maxi Carrefour: "Oferta por Bulto" is the unit price buying the box, an offer', () => {
    const d = decideWebRegular({
      price: 1299,
      promotions: [badge('Oferta por Bulto')],
      history: { regular: 2179, snapshotId: 8, scrapedAt: '2026-10-08T12:00:00Z' },
    });
    expect(d).toMatchObject({ kind: 'from_history', listPrice: 2179 });
  });

  it('La Coope en casa: "Promoción" without the struck price keeps the last regular', () => {
    const d = decideWebRegular({
      price: 1099,
      promotions: [badge('Promoción', 'unknown')],
      history: { regular: 1499, snapshotId: 9, scrapedAt: '2026-08-01T12:00:00Z' },
    });
    expect(d).toMatchObject({ kind: 'from_history', listPrice: 1499 });
  });

  it('a badge with no regular in 30 days leaves the regular empty', () => {
    expect(decideWebRegular({ price: 2199, promotions: [badge('Folleto Maxi')], history: null })).toEqual({
      kind: 'missing',
    });
  });

  it('a badge on a price that is not below the last regular leaves it as it is', () => {
    expect(decideWebRegular({ price: 3229, promotions: [badge('Ofertón - Solo por hoy')], history })).toEqual({
      kind: 'as_scraped',
    });
    expect(decideWebRegular({ price: 3400, promotions: [badge('En oferta', 'unknown')], history })).toEqual({
      kind: 'as_scraped',
    });
  });

  it('a struck price on the page wins', () => {
    expect(
      decideWebRegular({ price: 2289, listPrice: 2949, promotions: [badge('Folleto Maxi')], history }),
    ).toEqual({ kind: 'as_scraped' });
  });

  it('a promotion with its own price keeps the price as the regular, also with a badge behind it', () => {
    expect(decideWebRegular({ price: 2500, promotions: [badge('2do al 50%', 'bundle')], history })).toEqual({
      kind: 'as_scraped',
    });
    expect(
      decideWebRegular({ price: 2500, promotions: [badge('2do al 50%', 'bundle'), badge('En oferta', 'unknown')], history }),
    ).toEqual({ kind: 'as_scraped' });
  });

  it('a card deal is not a badge, and a drop with nothing else on the page stays as it is', () => {
    expect(
      decideWebRegular({ price: 2800, promotions: [badge('Tarjeta Carrefour 15%', 'payment_method')], history }),
    ).toEqual({ kind: 'as_scraped' });
    expect(decideWebRegular({ price: 2000, promotions: [], history })).toEqual({ kind: 'as_scraped' });
  });

  it('a card deal in front does not hide the badge', () => {
    const d = decideWebRegular({
      price: 2199,
      promotions: [badge('Tarjeta Carrefour 15%', 'payment_method'), badge('Folleto Maxi')],
      history,
    });
    expect(d).toMatchObject({ kind: 'from_history', listPrice: 3229 });
  });
});

describe('decideWebRegular, the page of the struck price unread (Super Mami)', () => {
  const last = { regular: 1990, snapshotId: 9, scrapedAt: '2026-11-27T12:00:00Z' };

  it('a page that was read is taken as it is, even with a lower price', () => {
    expect(decideWebRegular({ price: 1590, promotions: [], history: last })).toEqual({ kind: 'as_scraped' });
  });

  it('an unread page at the offer price keeps the last regular', () => {
    const d = decideWebRegular({ price: 1590, promotions: [], history: last, pageUnread: true });
    expect(d).toMatchObject({
      kind: 'from_history',
      listPrice: 1990,
      mark: { regular: 1990, snapshot_id: 9, reason: 'page_unread' },
    });
  });

  it('catches the small offers too (4 % off), but not the same price', () => {
    expect(decideWebRegular({ price: 1910, promotions: [], history: last, pageUnread: true })).toMatchObject({
      kind: 'from_history',
    });
    expect(decideWebRegular({ price: 1990, promotions: [], history: last, pageUnread: true })).toEqual({
      kind: 'as_scraped',
    });
  });

  it('without a regular in the last 30 days there is nothing to keep', () => {
    expect(decideWebRegular({ price: 1590, promotions: [], history: null, pageUnread: true })).toEqual({
      kind: 'as_scraped',
    });
  });

  it('a product promotion with its price explains the lower price', () => {
    expect(
      decideWebRegular({ price: 1590, promotions: [badge('2do al 50%', 'bundle')], history: last, pageUnread: true }),
    ).toEqual({ kind: 'as_scraped' });
  });
});

describe('webOfferSignal', () => {
  it('says when the history is worth loading', () => {
    expect(webOfferSignal({ price: 2570, promotions: [badge('En oferta', 'unknown')] })).toBe('offer_badge');
    expect(webOfferSignal({ price: 1590, promotions: [], pageUnread: true })).toBe('page_unread');
    expect(webOfferSignal({ price: 1590, promotions: [] })).toBeNull();
    expect(webOfferSignal({ price: 2289, listPrice: 2949, promotions: [badge('Folleto Maxi')] })).toBeNull();
    expect(webOfferSignal({ price: 0, promotions: [badge('Folleto Maxi')] })).toBeNull();
  });
});

describe('webDropFromHistory (only for review, never applied on its own)', () => {
  it('a drop of more than 10 % with nothing on the page', () => {
    expect(webDropFromHistory({ price: 2899, promotions: [], history })).toMatchObject({
      kind: 'from_history',
      listPrice: 3229,
      mark: { reason: 'drop_without_struck' },
    });
  });

  it('not a drop of 10 % or less, nor one a struck price or a product promotion explains', () => {
    expect(webDropFromHistory({ price: 2949, promotions: [], history })).toBeNull();
    expect(webDropFromHistory({ price: 2289, listPrice: 2949, promotions: [], history })).toBeNull();
    expect(webDropFromHistory({ price: 2500, promotions: [badge('2do al 50%', 'bundle')], history })).toBeNull();
    expect(webDropFromHistory({ price: 2500, promotions: [], history: null })).toBeNull();
  });

  it('a card deal does not explain it', () => {
    expect(
      webDropFromHistory({ price: 2500, promotions: [badge('Tarjeta Carrefour 15%', 'payment_method')], history }),
    ).toMatchObject({ kind: 'from_history' });
  });
});

describe('decideFlyerRegular', () => {
  const vital = { regular: 1915, snapshotId: 9, scrapedAt: '2026-11-16T12:00:00Z' };

  it('a single flyer price is the offer, with the last regular of the chain', () => {
    expect(decideFlyerRegular({ selling: 1389, listPrice: null, history: vital })).toMatchObject({
      kind: 'from_history',
      listPrice: 1915,
      mark: { reason: 'flyer_single_price' },
    });
  });

  it('with no regular in 30 days (Rosental) the regular is empty', () => {
    expect(decideFlyerRegular({ selling: 1389, listPrice: null, history: null })).toEqual({ kind: 'missing' });
  });

  it('the regular printed on the page wins', () => {
    expect(decideFlyerRegular({ selling: 5999, listPrice: 7406, history: vital })).toEqual({ kind: 'as_scraped' });
  });

  it('a known regular not above the flyer price leaves the flyer price as the regular', () => {
    expect(decideFlyerRegular({ selling: 2000, listPrice: null, history: vital })).toEqual({ kind: 'as_scraped' });
  });
});

describe('decideManualRegular', () => {
  // A Mercado Libre page with $3.418 struck on 19/12.
  const meli = { regular: 3418, snapshotId: 11, scrapedAt: '2026-12-19T09:31:00Z' };

  it('an offer typed alone takes the last regular when it is higher', () => {
    expect(decideManualRegular({ offer: 2900, history: meli })).toEqual({
      kind: 'from_history',
      listPrice: 3418,
      mark: { regular: 3418, snapshot_id: 11, scraped_at: '2026-12-19T09:31:00Z', reason: 'manual_offer' },
    });
  });

  it('with no regular in 30 days the regular is empty', () => {
    expect(decideManualRegular({ offer: 2900, history: null })).toEqual({ kind: 'missing' });
  });

  it('a last regular not above the typed price makes that price the regular', () => {
    expect(decideManualRegular({ offer: 3418, history: meli })).toEqual({ kind: 'as_scraped' });
    expect(decideManualRegular({ offer: 3500, history: meli })).toEqual({ kind: 'as_scraped' });
  });
});
