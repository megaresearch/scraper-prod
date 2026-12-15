import { describe, expect, it } from 'vitest';
import {
  decideFlyerRegular,
  decideWebRegular,
  pickLastRegular,
  provenRegular,
  WEB_REGULAR_POLICIES,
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

const maxi = WEB_REGULAR_POLICIES['maxi-carrefour']!;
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

describe('decideWebRegular (Maxi Carrefour)', () => {
  it('Poett aerosol: "Folleto Maxi" at 2199 keeps the last regular, 3229', () => {
    const d = decideWebRegular({
      price: 2199,
      promotions: [{ type: 'discount', description: 'Folleto Maxi' }],
      policy: maxi,
      history,
    });
    expect(d).toMatchObject({ kind: 'from_history', listPrice: 3229, mark: { reason: 'offer_badge', snapshot_id: 7 } });
  });

  it('a flyer badge with no regular in 30 days leaves the regular empty', () => {
    const d = decideWebRegular({
      price: 2199,
      promotions: [{ type: 'discount', description: 'Folleto Maxi' }],
      policy: maxi,
      history: null,
    });
    expect(d).toEqual({ kind: 'missing' });
  });

  it('a drop of more than 10% with nothing on the page is an offer', () => {
    expect(decideWebRegular({ price: 2899, promotions: [], policy: maxi, history })).toMatchObject({
      kind: 'from_history',
      listPrice: 3229,
      mark: { reason: 'drop_without_struck' },
    });
  });

  it('a drop of 10% or less is a new regular', () => {
    expect(decideWebRegular({ price: 2949, promotions: [], policy: maxi, history })).toEqual({ kind: 'as_scraped' });
  });

  it('a struck price on the page wins', () => {
    expect(
      decideWebRegular({ price: 2289, listPrice: 2949, promotions: [{ type: 'discount', description: 'Folleto Maxi' }], policy: maxi, history }),
    ).toEqual({ kind: 'as_scraped' });
  });

  it('another product promo keeps the price as the regular', () => {
    expect(
      decideWebRegular({ price: 2500, promotions: [{ type: 'bundle', description: '2do al 50%' }], policy: maxi, history }),
    ).toEqual({ kind: 'as_scraped' });
  });

  it('a card promo does not count as a product promo', () => {
    expect(
      decideWebRegular({
        price: 2800,
        promotions: [{ type: 'payment_method', description: 'Tarjeta Carrefour 15%' }],
        policy: maxi,
        history,
      }),
    ).toMatchObject({ kind: 'from_history' });
  });
});

describe('decideWebRegular (Super Mami: only when the page was not read)', () => {
  const mami = WEB_REGULAR_POLICIES.mami!;
  const last = { regular: 1990, snapshotId: 9, scrapedAt: '2026-11-27T12:00:00Z' };

  it('a page that was read is taken as it is, even with a lower price', () => {
    expect(decideWebRegular({ price: 1590, promotions: [], policy: mami, history: last })).toEqual({
      kind: 'as_scraped',
    });
  });

  it('an unread page at the offer price keeps the last regular', () => {
    const d = decideWebRegular({ price: 1590, promotions: [], policy: mami, history: last, pageUnread: true });
    expect(d).toMatchObject({
      kind: 'from_history',
      listPrice: 1990,
      mark: { regular: 1990, snapshot_id: 9, reason: 'page_unread' },
    });
  });

  it('catches the small offers too (4 % off), but not the same price', () => {
    expect(
      decideWebRegular({ price: 1910, promotions: [], policy: mami, history: last, pageUnread: true }),
    ).toMatchObject({ kind: 'from_history' });
    expect(
      decideWebRegular({ price: 1990, promotions: [], policy: mami, history: last, pageUnread: true }),
    ).toEqual({ kind: 'as_scraped' });
  });

  it('without a regular in the last 30 days there is nothing to keep', () => {
    expect(
      decideWebRegular({ price: 1590, promotions: [], policy: mami, history: null, pageUnread: true }),
    ).toEqual({ kind: 'as_scraped' });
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
