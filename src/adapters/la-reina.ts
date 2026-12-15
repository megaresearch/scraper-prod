/**
 * La Reina Online adapter (bespoke ASP storefront).
 *
 * La Reina (lareinaonline.com.ar, Rosario - Santa Fe) is a classic server-
 * rendered ASP site. Product pages are addressed directly by EAN:
 *
 *   /productosdet.asp?Pr=<EAN>&P=1&producto=<slug>
 *
 * The `Pr` query param IS the product's EAN, which makes EAN discovery trivial:
 * we build the URL from the barcode and verify the product renders. There is no
 * JSON/JSON-LD — we parse the server HTML:
 *   - price: `<div class="TotPreTik">$4.006,<b>00</b></div>` (split across nodes)
 *   - name:  `<h1 class="seo-title">...</h1>`
 * A non-existent EAN renders the page WITHOUT a price/title block, which we use
 * as the "not found" signal.
 *
 * Offers: the product page doesn't carry them. Its `AhOfertaDet<EAN>` slot is
 * filled by a separate fragment, `ProductoOfertaDet.asp?Prod=<EAN>`, which needs
 * the ASP session cookie the product page sets (without it the fragment is a
 * redirect to login.asp). As of December 2026 the fragment is just `&nbsp;` for
 * every product. Anything else is kept as `unparsedOffer` (not priced) so the
 * monitoring flags the first real offer.
 */

import { ScrapeError } from '../shared/errors.js';
import type {
  EanSearchResult,
  ProductInfo,
  Promotion,
  ScrapeContext,
  ScrapeResult,
  SupermarketAdapter,
  UnparsedOffer,
} from './types.js';

const REQUEST_TIMEOUT_MS = 20_000;
const SEARCH_TIMEOUT_MS = 20_000;
const OFFER_TIMEOUT_MS = 10_000;
/** Longest excerpt of an offer fragment kept in `unparsedOffer.detail`. */
const OFFER_DETAIL_MAX = 200;
const LA_REINA_HOST = 'lareinaonline.com.ar';
const LA_REINA_BASE_URL = 'https://www.lareinaonline.com.ar';

// La Reina's ASP front-end / WAF serves an empty page to non-browser UAs, so
// we present a realistic Chrome UA (a plain bot UA yields no price block).
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// =============================================================================
// URL helpers
// =============================================================================

/** Extract the `Pr` (EAN) query param from any La Reina product URL. */
function extractPrParam(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).searchParams.get('Pr');
  } catch {
    return null;
  }
}

/**
 * Canonical form keeps ONLY the `Pr` (EAN) param — it alone identifies the
 * product. The `P` (pagination) and `producto` (slug) params are decorative.
 */
function canonicalizeUrl(rawUrl: string): string {
  const ean = extractPrParam(rawUrl);
  if (ean) return buildProductUrl(ean);
  return rawUrl;
}

/** Build the canonical product URL for a given EAN. */
function buildProductUrl(ean: string): string {
  return `${LA_REINA_BASE_URL}/productosdet.asp?Pr=${encodeURIComponent(ean)}`;
}

/** The external_id is the EAN carried in the `Pr` param. */
function resolveExternalIdFromUrl(canonicalUrl: string): string {
  const ean = extractPrParam(canonicalUrl);
  if (ean) return ean;
  try {
    return new URL(canonicalUrl).pathname;
  } catch {
    return canonicalUrl;
  }
}

// =============================================================================
// HTML parsing
// =============================================================================

/** Remove tags and collapse whitespace from an HTML fragment. */
function stripTags(fragment: string): string {
  return fragment
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parse an Argentine-formatted price ("$ 4.006,00" → 4006.00). Dots are
 * thousands separators, comma is the decimal separator.
 */
function parseArPrice(raw: string): number {
  const digits = raw.replace(/[^\d.,]/g, '').replace(/\./g, '').replace(',', '.');
  const n = Number(digits);
  return Number.isFinite(n) ? n : NaN;
}

// Price lives in `<div class='TotPreTik'>` (digits split across <b> tags).
// NOTE: the raw server HTML uses SINGLE quotes on attributes, so the class
// matchers must accept either quote style (the browser DOM normalizes to
// double quotes, which is misleading when copying markup from devtools).
const TOT_PRE_TIK_RE =
  /<div[^>]*class=['"][^'"]*\bTotPreTik\b[^'"]*['"][^>]*>([\s\S]*?)<\/div>/i;

/** Product title lives in `<h1 class='seo-title'>`. */
const SEO_TITLE_RE =
  /<h1[^>]*class=['"][^'"]*\bseo-title\b[^'"]*['"][^>]*>([\s\S]*?)<\/h1>/i;

/**
 * Out-of-stock products still render their price, plus a red
 * `<div …>SIN STOCK</div>` in the product block (in-stock pages carry no such text).
 */
const SIN_STOCK_RE = /<div[^>]*>\s*SIN\s+STOCK\s*<\/div>/i;

interface ParsedProduct {
  name: string | undefined;
  price: number;
}

/**
 * Extract `{name, price}` from a product page, or `null` when the page has no
 * product (e.g. an unknown EAN renders the chrome without a price block).
 */
function parseProduct(html: string): ParsedProduct | null {
  const priceMatch = html.match(TOT_PRE_TIK_RE);
  if (!priceMatch?.[1]) return null;
  const price = parseArPrice(stripTags(priceMatch[1]));
  if (!Number.isFinite(price) || price <= 0) return null;

  const nameMatch = html.match(SEO_TITLE_RE);
  const name = nameMatch?.[1] ? stripTags(nameMatch[1]) : undefined;

  return { name, price };
}

// =============================================================================
// HTTP layer
// =============================================================================

interface LaReinaPage {
  html: string;
  /** `name=value` pairs from Set-Cookie, ready for a Cookie header ('' if none). */
  cookie: string;
}

async function fetchLaReinaHtml(
  url: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<string> {
  return (await fetchLaReinaPage(url, signal, timeoutMs)).html;
}

async function fetchLaReinaPage(
  url: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  cookie?: string,
): Promise<LaReinaPage> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  if (signal) {
    signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,*/*',
        'Accept-Language': 'es-AR,es;q=0.9',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      redirect: 'follow',
      signal: controller.signal,
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ScrapeError(
        'network_timeout',
        `La Reina request timed out after ${timeoutMs}ms`,
        { cause: err },
      );
    }
    throw new ScrapeError(
      'network_error',
      `La Reina request failed: ${(err as Error).message}`,
      { cause: err },
    );
  } finally {
    clearTimeout(timeoutId);
  }

  if (res.status === 404) {
    throw new ScrapeError('product_not_found', `La Reina returned 404 for ${url}`, {
      httpStatus: 404,
    });
  }
  if (res.status === 429) {
    throw new ScrapeError('rate_limited', `La Reina returned 429`, { httpStatus: 429 });
  }
  if (res.status >= 500) {
    throw new ScrapeError('site_server_error', `La Reina returned ${res.status}`, {
      httpStatus: res.status,
    });
  }
  if (!res.ok) {
    throw new ScrapeError('unknown', `La Reina returned status ${res.status}`, {
      httpStatus: res.status,
    });
  }
  const setCookies = res.headers.getSetCookie?.() ?? [];
  return {
    html: await res.text(),
    cookie: setCookies
      .map((c) => c.split(';', 1)[0]?.trim() ?? '')
      .filter((pair) => pair.includes('='))
      .join('; '),
  };
}

// =============================================================================
// Offer fragment (ProductoOfertaDet.asp)
// =============================================================================

/** What the offer fragment says: nothing, an offer, or no session (login redirect). */
export type LaReinaOfferFragment =
  | { kind: 'none' }
  | { kind: 'offer'; detail: string }
  | { kind: 'no_session' };

/** Read a `ProductoOfertaDet.asp` response. Pure, for tests. */
export function readLaReinaOfferFragment(body: string): LaReinaOfferFragment {
  if (/login\.asp/i.test(body)) return { kind: 'no_session' };
  const content = body
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/&nbsp;|&#160;/gi, ' ');
  const text = stripTags(content);
  if (!text && !/<img\b/i.test(content)) return { kind: 'none' };
  const excerpt = text || content.replace(/\s+/g, ' ').trim();
  return { kind: 'offer', detail: excerpt.slice(0, OFFER_DETAIL_MAX) };
}

/** URL of the offer fragment the product page loads for this EAN. */
function buildOfferUrl(ean: string): string {
  return `${LA_REINA_BASE_URL}/ProductoOfertaDet.asp?Prod=${encodeURIComponent(ean)}`;
}

/**
 * Ask the offer fragment whether this product has an offer, with the product
 * page's session. Best effort: any failure is a warning and no mark, never a
 * failed scrape.
 */
async function checkLaReinaOffer(
  ean: string,
  cookie: string,
  ctx: Pick<ScrapeContext, 'logger' | 'signal'>,
): Promise<UnparsedOffer | null> {
  try {
    const { html } = await fetchLaReinaPage(buildOfferUrl(ean), ctx.signal, OFFER_TIMEOUT_MS, cookie);
    const read = readLaReinaOfferFragment(html);
    if (read.kind === 'no_session') {
      ctx.logger.warn({ ean }, 'La Reina offer check got the login redirect (no session); price kept without it');
      return null;
    }
    if (read.kind === 'none') return null;
    const offer: UnparsedOffer = { kind: 'la-reina-oferta-det', detail: read.detail };
    ctx.logger.warn({ ean, unparsedOffer: offer }, 'La Reina shows an offer the adapter does not price yet');
    return offer;
  } catch (err) {
    ctx.logger.warn({ err, ean }, 'La Reina offer check failed; price kept without it');
    return null;
  }
}

// =============================================================================
// EAN search (bulk product discovery)
//
// `Pr=<EAN>` addresses the product directly, so "search" is just "fetch the
// product page and check it renders a price".
// =============================================================================

async function searchByEan(
  ean: string,
  signal?: AbortSignal,
): Promise<EanSearchResult | null> {
  const url = buildProductUrl(ean);

  // NOTE: we intentionally let fetch/HTTP errors propagate so the discover
  // script records them in its Errors summary. Returning null is reserved for
  // a genuine "product not on site" (a 200 page with no price block). A
  // not-found EAN at La Reina renders 200 (no 404), so this stays clean.
  const html = await fetchLaReinaHtml(url, signal, SEARCH_TIMEOUT_MS);

  const parsed = parseProduct(html);
  if (!parsed) return null;

  return { url, externalId: ean };
}

// =============================================================================
// Adapter
// =============================================================================

export const laReinaAdapter: SupermarketAdapter = {
  id: 'la-reina',
  name: 'La Reina Online',

  canonicalizeUrl,

  searchByEan,

  async resolveExternalId(canonicalUrl: string): Promise<string> {
    return resolveExternalIdFromUrl(canonicalUrl);
  },

  async scrape(ctx: ScrapeContext): Promise<ScrapeResult> {
    if (!ctx.externalUrl) {
      throw new ScrapeError(
        'unknown',
        `La Reina adapter requires external_url; got null for sku=${ctx.externalId}`,
      );
    }
    ctx.logger.debug({ url: ctx.externalUrl }, 'fetching La Reina product HTML');
    const page = await fetchLaReinaPage(ctx.externalUrl, ctx.signal, REQUEST_TIMEOUT_MS);
    const result = parseLaReinaHtml(page.html, ctx);
    const ean = extractPrParam(ctx.externalUrl);
    if (ean) {
      const offer = await checkLaReinaOffer(ean, page.cookie, ctx);
      if (offer) result.unparsedOffer = offer;
    }
    return result;
  },
};

// =============================================================================
// Pure parser — split for unit testing against saved HTML fixtures.
// =============================================================================

export function parseLaReinaHtml(
  html: string,
  ctx: Pick<ScrapeContext, 'externalId' | 'externalUrl' | 'logger'>,
): ScrapeResult {
  const parsed = parseProduct(html);
  if (!parsed) {
    throw new ScrapeError(
      'price_missing',
      `La Reina page has no price for sku=${ctx.externalId} (product may not exist)`,
    );
  }

  const productInfo: ProductInfo = {};
  if (parsed.name) productInfo.name = parsed.name;
  // The external_id is the EAN; surface it as catalog data too.
  const ean = ctx.externalUrl ? extractPrParam(ctx.externalUrl) : null;
  if (ean) productInfo.ean = ean;

  return {
    price: parsed.price,
    inStock: !SIN_STOCK_RE.test(html),
    currency: 'ARS',
    tierUsed: 'html',
    promotions: [] as Promotion[],
    productInfo,
    rawData: {},
  };
}

/** Hostname helper used by `detectSupermarket`. Exported for tests. */
export const LA_REINA_HOSTNAME = LA_REINA_HOST;
