import { describe, expect, it } from 'vitest';
import { countsAsUnread, type PrevPrice } from './unreadInference.js';

// Yesterday: regular 5880, offer 4990 (the page showed the struck price).
const prev: PrevPrice = { scrapedAt: '2026-12-16T09:00:00Z', price: 4990, regular: 5880 };
const since = '2026-12-17T01:45:00Z';

const row = (over: Partial<Parameters<typeof countsAsUnread>[0]> = {}) =>
  countsAsUnread({
    priceBlock: null,
    scrapedAt: '2026-12-15T09:00:00Z',
    price: 4990,
    listPrice: null,
    prev: { ...prev, scrapedAt: '2026-12-14T09:00:00Z' },
    marksUnread: true,
    markedSince: since,
    ...over,
  });

describe('countsAsUnread', () => {
  it('a row the adapter marked is unread, before or after the mark started', () => {
    expect(row({ priceBlock: 'unread' })).toBe(true);
    expect(row({ priceBlock: 'unread', scrapedAt: '2026-12-17T09:00:00Z', prev })).toBe(true);
  });

  it('before the adapter marked rows: the previous offer price without a struck price is inferred unread', () => {
    expect(row()).toBe(true);
  });

  it('after the adapter marked rows: a row without the mark had its page read, and stays as scraped', () => {
    // 17/12 in production: the page showed 4990 alone, no "antes".
    expect(row({ scrapedAt: '2026-12-17T09:00:12Z', prev })).toBe(false);
    expect(row({ scrapedAt: since, prev: { ...prev, scrapedAt: '2026-12-16T09:00:00Z' } })).toBe(false);
  });

  it('without the instant the mark started, every unmarked row may be inferred', () => {
    expect(row({ scrapedAt: '2026-12-17T09:00:12Z', prev, markedSince: null })).toBe(true);
  });

  it('a chain that does not mark unread pages infers nothing', () => {
    expect(row({ marksUnread: false })).toBe(false);
  });

  it('needs the previous offer price, no struck price, and at most 3 days between rows', () => {
    expect(row({ price: 4890 })).toBe(false);
    expect(row({ listPrice: 5880 })).toBe(false);
    expect(row({ prev: { ...prev, scrapedAt: '2026-12-14T09:00:00Z', regular: null } })).toBe(false);
    expect(row({ prev: { ...prev, scrapedAt: '2026-12-11T09:00:00Z' } })).toBe(false);
  });
});
