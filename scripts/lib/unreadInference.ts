/**
 * Which rows of a chain that marks unread pages (`marksUnreadPriceBlock`,
 * today Super Mami) count as unread when correcting the history.
 *
 * A row with `raw_data.price_block = 'unread'` is unread. A row without the
 * mark is inferred unread only if it was written before the adapter marked
 * its rows in production (`marksUnreadPriceBlockSince`): it carries, without
 * a struck price, the price that was the offer on the previous row, at most
 * {@link UNREAD_CARRY_DAYS} days before. From that instant on, a row without
 * the mark had its page read: a price with no struck price is what the page
 * showed, and stays as it is (a drop without signal, task 2.11).
 */

/** The product's previous web row with a price, as the backfill leaves it (its regular may be inferred). */
export interface PrevPrice {
  scrapedAt: string;
  price: number;
  regular: number | null;
}

export const UNREAD_CARRY_DAYS = 3;

export function countsAsUnread(args: {
  /** `raw_data.price_block` of the row. */
  priceBlock: string | null;
  scrapedAt: string;
  price: number;
  listPrice: number | null;
  prev: PrevPrice | null;
  /** Whether the chain's adapter marks unread pages. */
  marksUnread: boolean;
  /** Since when its rows carry the mark in production (ISO instant), or null if unknown. */
  markedSince: string | null;
}): boolean {
  const { priceBlock, scrapedAt, price, listPrice, prev, marksUnread, markedSince } = args;
  if (priceBlock === 'unread') return true;
  if (!marksUnread) return false;
  if (markedSince !== null && Date.parse(scrapedAt) >= Date.parse(markedSince)) return false;
  if (listPrice != null || !prev || prev.regular == null || !(prev.regular > prev.price + 0.005)) return false;
  if (Math.abs(prev.price - price) > 0.005) return false;
  const days = (Date.parse(scrapedAt) - Date.parse(prev.scrapedAt)) / 86_400_000;
  return days > 0 && days <= UNREAD_CARRY_DAYS;
}
