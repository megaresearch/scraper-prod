/**
 * Átomo Conviene adapter (PrestaShop).
 *
 * Atomo runs PrestaShop and emits a clean schema.org `Product` JSON-LD block
 * on every product page. We do a single GET, regex out the JSON-LD, and read
 * everything from the parsed object — no JS rendering, no auth, no AJAX.
 *
 * URL pattern: `/atomo-ecommerce/<category>/<id>-<slug>---<EAN>.html`
 *   → `<id>` (PrestaShop product id) is the external_id.
 *   → `<EAN>` (13 digits) is also in the URL; we capture it as a fallback
 *      because PrestaShop also exposes it as `gtin13` in JSON-LD.
 *
 * Caveats:
 *   - A 301/302 to the same EAN is a slug rename: we follow it and the worker
 *     stores the new URL (`canonicalUrl`). Renames chain (an old `--<EAN>` URL
 *     301s to the `---<EAN>` one, which may 301 again), so we keep following
 *     while each hop is still our product, up to MAX_REDIRECT_HOPS.
 *   - A 301/302 that keeps the PrestaShop id but changes the barcode is a
 *     relabel (new pack size / new EAN that is NOT another catalog product).
 *     We follow that too, and the price stays on the catalog EAN we already track.
 *   - A 301/302 onto a different catalog EAN means the id was reused for
 *     another SKU. We do not take that price. We search the original EAN
 *     first; only a miss is `product_not_found`.
 *   - A 301/302 to a category page (or the shop's home) is how PrestaShop
 *     serves a product the shop took off sale, and Átomo does it with the ones
 *     out of stock: from mid November to mid December, 13 of the 14 mappings
 *     that redirected to a category had a price again within weeks. That is
 *     `region_unavailable` (it exists, it is not offered), after searching the
 *     EAN in case it moved.
 *     A 404 is still `product_not_found`.
 *   - The JSON-LD `brand.name` is broken in their theme (renders the literal
 *     "$shop.name"), so we ignore it and don't surface a brand for now.
 *   - Átomo's edge refuses connections from the EC2 datacenter IP (undici
 *     reports a bare `fetch failed`), so — like La Anónima / Maxiconsumo — we
 *     egress through the AR residential proxy when `AR_PROXY_URL` is configured
 *     (see src/shared/proxy.ts). Direct connection otherwise.
 */

import { fetch as undiciFetch } from 'undici';
import { ScrapeError } from '../shared/errors.js';
import { getProxyDispatcher } from '../shared/proxy.js';
import { lookupTaxonomy } from '../shared/taxonomy.js';
import type {
  EanSearchResult,
  ProductInfo,
  Promotion,
  ScrapeContext,
  ScrapeResult,
  SupermarketAdapter,
} from './types.js';

const REQUEST_TIMEOUT_MS = 20_000;
const SEARCH_TIMEOUT_MS = 20_000;
const ATOMO_HOST = 'atomoconviene.com';
const ATOMO_BASE_URL = 'https://atomoconviene.com';

const USER_AGENT =
  'Mozilla/5.0 (compatible; PriceScraperBot/1.0; +https://example.com/bot)';

// =============================================================================
// JSON-LD shapes (only the fields we read are typed)
// =============================================================================

interface JsonLdNode {
  '@type'?: string | string[];
  [key: string]: unknown;
}

interface JsonLdProduct extends JsonLdNode {
  name?: string;
  sku?: string;
  gtin13?: string;
  category?: string;
  description?: string;
  image?: string | string[] | { url?: string };
  offers?: JsonLdOffer | JsonLdOffer[];
}

interface JsonLdOffer {
  price?: string | number;
  priceCurrency?: string;
  availability?: string;
  url?: string;
  image?: string | string[];
  priceValidUntil?: string;
}

// =============================================================================
// URL helpers
// =============================================================================

/** Strip query/hash, lowercase host, normalize trailing slashes. */
function canonicalizeUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.search = '';
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    u.pathname = u.pathname.replace(/\/+$/, '');
    return u.toString();
  } catch {
    return rawUrl;
  }
}

/** Extract the trailing EAN of `<id>-<slug>---<EAN>.html` (8–14 digits). */
function extractEanFromUrl(url: string): string | null {
  const m = url.match(/(\d{8,14})\.html(?:[?#]|$)/);
  return m?.[1] ?? null;
}

/** Extract the leading numeric `<id>` of `<id>-<slug>---<EAN>.html`. */
function extractProductIdFromUrl(canonicalUrl: string): string | null {
  try {
    const path = new URL(canonicalUrl).pathname;
    // Last path segment ends with `.html`; id is the leading digits.
    const last = path.split('/').filter(Boolean).pop();
    if (!last) return null;
    const m = last.match(/^(\d+)-/);
    return m?.[1] ?? null;
  } catch {
    return null;
  }
}

// =============================================================================
// HTTP layer
// =============================================================================

/** Low-level GET returning the raw undici Response (redirect handling per arg). */
async function atomoFetch(
  url: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  redirect: 'manual' | 'follow',
): Promise<Awaited<ReturnType<typeof undiciFetch>>> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  if (signal) {
    signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  // Átomo's edge blocks the datacenter IP, so egress through the AR proxy when
  // one is configured (undefined otherwise — direct connection).
  const dispatcher = getProxyDispatcher('atomo');

  try {
    return await undiciFetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,*/*',
        'Accept-Language': 'es-AR,es;q=0.9',
      },
      redirect,
      signal: controller.signal,
      ...(dispatcher ? { dispatcher } : {}),
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ScrapeError(
        'network_timeout',
        `Atomo request timed out after ${timeoutMs}ms`,
        { cause: err },
      );
    }
    throw new ScrapeError(
      'network_error',
      `Atomo request failed: ${(err as Error).message}`,
      { cause: err },
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

/** Map a non-OK, non-redirect HTTP status to a ScrapeError. 3xx is handled by callers. */
function throwForAtomoStatus(status: number, url: string): void {
  if (status === 404) {
    throw new ScrapeError('product_not_found', `Atomo returned 404 for ${url}`, {
      httpStatus: 404,
    });
  }
  if (status === 429) {
    throw new ScrapeError('rate_limited', `Atomo returned 429`, { httpStatus: 429 });
  }
  if (status >= 500) {
    throw new ScrapeError('site_server_error', `Atomo returned ${status}`, {
      httpStatus: status,
    });
  }
  if (status < 200 || status >= 300) {
    throw new ScrapeError('unknown', `Atomo returned unexpected status ${status}`, {
      httpStatus: status,
    });
  }
}

/**
 * Fetch for the SEARCH path: follow redirects, since the search endpoint
 * 301-redirects to the canonical results URL.
 */
async function fetchAtomoHtml(
  url: string,
  signal: AbortSignal | undefined,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<string> {
  const res = await atomoFetch(url, signal, timeoutMs, 'follow');
  throwForAtomoStatus(res.status, url);
  return res.text();
}

/**
 * What a 3xx from a stored Átomo product URL means.
 *
 * `follow` — the destination is still the listing we track (same EAN, or the
 * same PrestaShop id relabeled with a barcode that is not another catalog SKU).
 * `reject` — home, a category, a different id, or an id reused by a different
 * catalog product. The caller can still search the original EAN before giving up.
 */
export function classifyAtomoRedirect(args: {
  fromUrl: string;
  destUrl: string;
  /** True when the destination barcode is a different product in the client catalog. */
  destIsOtherCatalogProduct: boolean;
}): 'follow' | 'reject' {
  const from = canonicalizeUrl(args.fromUrl);
  const dest = canonicalizeUrl(args.destUrl);
  const expectedEan = extractEanFromUrl(from);
  const destEan = extractEanFromUrl(dest);
  if (expectedEan && destEan && destEan === expectedEan) return 'follow';

  const fromId = extractProductIdFromUrl(from);
  const destId = extractProductIdFromUrl(dest);
  if (
    fromId &&
    destId &&
    fromId === destId &&
    expectedEan &&
    destEan &&
    destEan !== expectedEan &&
    !args.destIsOtherCatalogProduct
  ) {
    return 'follow';
  }
  return 'reject';
}

/**
 * True for a category listing (`/atomo-ecommerce/<id>-<slug>`) or the shop's
 * home: where PrestaShop sends a product taken off sale. Product pages have a
 * category segment and end in `.html`.
 */
export function isAtomoListingUrl(url: string): boolean {
  let segments: string[];
  try {
    segments = new URL(url).pathname.split('/').filter(Boolean);
  } catch {
    return false;
  }
  if (segments.length === 0) return true;
  if (segments[0] !== 'atomo-ecommerce') return false;
  if (segments.length === 1) return true;
  return segments.length === 2 && /^\d+-[a-z0-9-]+$/i.test(segments[1]!);
}

/** True when `ean` is a different official catalog SKU than the one we are scraping. */
function isOtherCatalogProduct(ean: string, expectedEan: string | null): boolean {
  if (!expectedEan || ean === expectedEan) return false;
  return lookupTaxonomy(ean) !== undefined;
}

interface AtomoPage {
  html: string;
  /** URL that actually served the HTML, after a redirect we chose to follow. */
  finalUrl: string;
}

/** Redirects followed from a stored URL before giving up (renames chain). */
const MAX_REDIRECT_HOPS = 4;

/**
 * Fetch a product page for the SCRAPE path with manual redirect handling.
 *
 * Each hop is judged against the stored URL (`classifyAtomoRedirect`), so a
 * chain is followed only while it is still the product we track. A hop to a
 * category or the home is `region_unavailable`; a hop to another product is
 * `product_not_found` (the caller searches the EAN before giving up).
 */
async function fetchAtomoProductHtml(
  url: string,
  signal: AbortSignal | undefined,
  logger: ScrapeContext['logger'],
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<AtomoPage> {
  const expectedEan = extractEanFromUrl(url);
  let current = url;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const res = await atomoFetch(current, signal, timeoutMs, 'manual');
    if (res.status < 300 || res.status >= 400) {
      throwForAtomoStatus(res.status, current);
      return { html: await res.text(), finalUrl: canonicalizeUrl(current) };
    }

    const location = res.headers.get('location') ?? '';
    if (!location) {
      throw new ScrapeError('unknown', `Atomo answered ${res.status} without a Location for ${current}`, {
        httpStatus: res.status,
      });
    }
    const dest = new URL(location, current).toString();

    if (isAtomoListingUrl(dest)) {
      throw new ScrapeError(
        'region_unavailable',
        `Atomo redirected (status=${res.status}) ${url} to a listing, off sale: ${current} -> ${dest}`,
        { httpStatus: res.status },
      );
    }

    const destEan = extractEanFromUrl(dest);
    const decision = classifyAtomoRedirect({
      fromUrl: url,
      destUrl: dest,
      destIsOtherCatalogProduct: destEan ? isOtherCatalogProduct(destEan, expectedEan) : false,
    });
    if (decision === 'reject') {
      throw new ScrapeError(
        'product_not_found',
        `Atomo redirected (status=${res.status}) to a different product: ${current} -> ${dest}`,
        { httpStatus: res.status },
      );
    }

    logger.info(
      { from: current, to: dest, destEan },
      destEan && expectedEan && destEan !== expectedEan
        ? 'Átomo relabeled this listing (new barcode, same id) — following redirect'
        : 'Átomo slug change — following redirect to same-EAN product',
    );
    current = dest;
  }

  throw new ScrapeError(
    'unknown',
    `Atomo kept redirecting ${url} after ${MAX_REDIRECT_HOPS} hops (last: ${current})`,
  );
}

/** Attach the live URL when it differs from the one stored at ingest. */
function withStoredUrlHeal(
  result: ScrapeResult,
  storedUrl: string | null,
  finalUrl: string,
): ScrapeResult {
  if (!storedUrl) return result;
  const next = canonicalizeUrl(finalUrl);
  if (canonicalizeUrl(storedUrl) !== next) result.canonicalUrl = next;
  return result;
}

/**
 * The stored URL now points at a different catalog product (or nowhere).
 * Search the EAN we actually track; Átomo often keeps it under a new id.
 */
async function recoverAtomoByEan(ctx: ScrapeContext): Promise<ScrapeResult | null> {
  const stored = ctx.externalUrl;
  if (!stored) return null;
  const ean = extractEanFromUrl(stored);
  if (!ean) return null;
  const found = await searchByEan(ean, ctx.signal);
  if (!found?.url) return null;
  const next = canonicalizeUrl(found.url);
  if (canonicalizeUrl(stored) === next) return null;
  if (extractEanFromUrl(next) !== ean) return null;
  ctx.logger.info(
    { from: ctx.externalUrl, to: next },
    'Átomo EAN still listed under a new URL — scraping that page',
  );
  const page = await fetchAtomoProductHtml(next, ctx.signal, ctx.logger);
  return withStoredUrlHeal(parseAtomoHtml(page.html, ctx), ctx.externalUrl, page.finalUrl);
}

// =============================================================================
// JSON-LD extraction
// =============================================================================

/** Match all `<script type="application/ld+json">…</script>` blocks. */
const JSON_LD_RE =
  /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;

/**
 * Pull every JSON-LD block out of the page and return the first one that is
 * (or contains, in `@graph`) a `Product`. PrestaShop pages typically have 4+
 * blocks: Organization, WebSite, Product, BreadcrumbList.
 */
export function extractProductJsonLd(html: string): JsonLdProduct | null {
  const blocks: unknown[] = [];
  for (const m of html.matchAll(JSON_LD_RE)) {
    const raw = m[1];
    if (!raw) continue;
    try {
      blocks.push(JSON.parse(raw.trim()));
    } catch {
      // ignore malformed block; PrestaShop occasionally inlines comments
    }
  }
  for (const b of blocks) {
    const found = findProductNode(b);
    if (found) return found;
  }
  return null;
}

function findProductNode(node: unknown): JsonLdProduct | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findProductNode(item);
      if (found) return found;
    }
    return null;
  }
  const o = node as JsonLdProduct & { '@graph'?: unknown };
  if (typesIncludeProduct(o['@type'])) return o;
  if (o['@graph']) return findProductNode(o['@graph']);
  return null;
}

function typesIncludeProduct(t: unknown): boolean {
  if (typeof t === 'string') return t === 'Product';
  if (Array.isArray(t)) return t.includes('Product');
  return false;
}

// =============================================================================
// EAN search (bulk product discovery)
// =============================================================================

/**
 * Find a product by its EAN using PrestaShop's built-in search.
 *
 * Átomo's search (`?controller=search&s=<ean>`) indexes the barcode, so an EAN
 * query returns the matching product page. As with DIPA we only accept a result
 * whose product URL embeds the EAN — Átomo's friendly URLs end with
 * `---<EAN>.html`, so this guarantees an exact match instead of a fuzzy one.
 */
async function searchByEan(
  ean: string,
  signal?: AbortSignal,
): Promise<EanSearchResult | null> {
  // Hit the canonical results URL directly (the `?controller=search` form
  // 301-redirects here) and follow redirects so we land on the 200 results page.
  const searchUrl = `${ATOMO_BASE_URL}/atomo-ecommerce/busqueda?s=${encodeURIComponent(
    ean,
  )}`;

  let html: string;
  try {
    html = await fetchAtomoHtml(searchUrl, signal, SEARCH_TIMEOUT_MS);
  } catch {
    // Discovery treats any failure (incl. the "no results" redirect) as not found.
    return null;
  }

  // Accept only a product link whose URL embeds the EAN (…-<EAN>.html). The
  // leading `[^"]*` happily absorbs Átomo's `---` separator before the barcode.
  const re = new RegExp(`href="(https?://[^"]*-${ean}\\.html)"`, 'i');
  const m = html.match(re);
  if (!m?.[1]) return null;

  const url = canonicalizeUrl(m[1].replace(/&amp;/g, '&'));
  const externalId = extractProductIdFromUrl(url);
  return externalId ? { url, externalId } : { url };
}

// =============================================================================
// Adapter
// =============================================================================

export const atomoAdapter: SupermarketAdapter = {
  id: 'atomo',
  name: 'Átomo Conviene',

  canonicalizeUrl,

  searchByEan,

  async resolveExternalId(canonicalUrl: string): Promise<string> {
    const id = extractProductIdFromUrl(canonicalUrl);
    if (!id) {
      throw new ScrapeError(
        'unknown',
        `Atomo URL doesn't match /<...>/<id>-<slug>---<ean>.html: ${canonicalUrl}`,
      );
    }
    return id;
  },

  async scrape(ctx: ScrapeContext): Promise<ScrapeResult> {
    if (!ctx.externalUrl) {
      throw new ScrapeError(
        'unknown',
        `Atomo adapter requires external_url; got null for sku=${ctx.externalId}`,
      );
    }
    ctx.logger.debug({ url: ctx.externalUrl }, 'fetching Atomo product HTML');
    try {
      const page = await fetchAtomoProductHtml(ctx.externalUrl, ctx.signal, ctx.logger);
      return withStoredUrlHeal(parseAtomoHtml(page.html, ctx), ctx.externalUrl, page.finalUrl);
    } catch (err) {
      // The stored URL was reused by another SKU, 404s, or was taken off sale.
      // The EAN may still be on sale under a new id — search before giving up.
      if (
        err instanceof ScrapeError &&
        (err.type === 'product_not_found' || err.type === 'region_unavailable')
      ) {
        const recovered = await recoverAtomoByEan(ctx);
        if (recovered) return recovered;
      }
      throw err;
    }
  },
};

/**
 * Parse Átomo's JSON-LD `offers.price`.
 *
 * schema.org prices are meant to be machine numbers, and Átomo normally emits a
 * clean integer string ("2276"). But during slug/theme transitions their theme
 * has been observed to leak a LOCALE-formatted value that uses '.' as a
 * THOUSANDS separator ("2.276" = 2276, "12.500" = 12500). Parsed naively that
 * becomes 2.276 → stored as $2.28, poisoning the price.
 *
 * A real ARS decimal price would carry at most 2 fractional digits, so a value
 * made of digit groups separated by dots with EXACTLY 3 digits after each dot
 * (`2.276`, `12.500`, `1.234.567`) is unambiguously thousands-formatted — strip
 * the dots. Everything else (integers, genuine 2-decimal prices like `158.77`)
 * is parsed as-is.
 */
export function parseAtomoPrice(raw: string | number | undefined): number {
  if (typeof raw === 'number') return raw;
  if (typeof raw !== 'string') return NaN;
  const s = raw.trim();
  if (/^\d{1,3}(\.\d{3})+$/.test(s)) return Number(s.replace(/\./g, ''));
  return Number(s);
}

// =============================================================================
// Pure parser — split for unit testing against saved HTML fixtures.
// =============================================================================

export function parseAtomoHtml(
  html: string,
  ctx: Pick<ScrapeContext, 'externalId' | 'externalUrl' | 'logger'>,
): ScrapeResult {
  const product = extractProductJsonLd(html);
  if (!product) {
    throw new ScrapeError(
      'selector_failed',
      `Atomo page has no Product JSON-LD block (sku=${ctx.externalId})`,
    );
  }

  // -- Offers may be a single object or an array; pick the first.
  const offer: JsonLdOffer | undefined = Array.isArray(product.offers)
    ? product.offers[0]
    : product.offers;

  // -- Price ---------------------------------------------------------------
  const price = parseAtomoPrice(offer?.price);
  if (!Number.isFinite(price) || price <= 0) {
    throw new ScrapeError(
      'price_missing',
      `Atomo JSON-LD has no usable price (sku=${ctx.externalId})`,
    );
  }
  const currency = offer?.priceCurrency || 'ARS';

  // -- Stock ---------------------------------------------------------------
  const inStock = atomoInStock(offer?.availability, html);

  // -- Images: schema field can be a string, an array, or an object.
  let imageUrl: string | undefined;
  if (typeof product.image === 'string') {
    imageUrl = product.image;
  } else if (Array.isArray(product.image)) {
    const first = product.image[0];
    if (typeof first === 'string') imageUrl = first;
  } else if (product.image && typeof product.image === 'object') {
    imageUrl = (product.image as { url?: string }).url;
  }
  if (!imageUrl && offer?.image) {
    imageUrl = Array.isArray(offer.image) ? offer.image[0] : offer.image;
  }

  // -- Master catalog data -------------------------------------------------
  const productInfo: ProductInfo = {};
  if (product.name) productInfo.name = product.name.trim();
  if (product.gtin13) productInfo.ean = product.gtin13.trim();
  if (product.category) productInfo.category = product.category.trim();
  if (imageUrl) productInfo.imageUrl = imageUrl;
  // Note: brand is intentionally NOT extracted from JSON-LD because the
  // PrestaShop theme on Atomo emits the literal placeholder "$shop.name".

  // Fallback: derive EAN from URL pattern `---<EAN>.html` if JSON-LD lacks it.
  if (!productInfo.ean && ctx.externalUrl) {
    const m = ctx.externalUrl.match(/---(\d{8,14})\.html$/);
    if (m?.[1]) productInfo.ean = m[1];
  }

  const metadata: Record<string, unknown> = {};
  if (product.sku) metadata.prestashopSku = product.sku;
  if (offer?.priceValidUntil) metadata.priceValidUntil = offer.priceValidUntil;
  if (Object.keys(metadata).length > 0) productInfo.metadata = metadata;

  const { promotions, listPrice } = extractAtomoPromotions(html, price);
  const result: ScrapeResult = {
    price,
    inStock,
    currency,
    tierUsed: 'html',
    promotions,
    productInfo,
    rawData: { jsonLd: product },
  };
  if (listPrice !== undefined) result.listPrice = listPrice;
  return result;
}

/**
 * Stock, from the JSON-LD availability ("https://schema.org/InStock", …).
 * When the theme leaves it out, from PrestaShop's own `availability` in the
 * `data-product` JSON: "available" and "last_remaining_items" sell, anything
 * else ("unavailable") does not. With neither, in stock, as the other chains
 * do with a page that lists the product with a price.
 */
export function atomoInStock(jsonLdAvailability: string | undefined, html: string): boolean {
  if (jsonLdAvailability) return /InStock(?!s)/i.test(jsonLdAvailability);
  const q = `(?:&quot;|")`;
  const prestashop = html.match(
    new RegExp(`${q}availability${q}\\s*:\\s*${q}([a-z_]+)${q}`),
  )?.[1];
  if (prestashop) return prestashop === 'available' || prestashop === 'last_remaining_items';
  return true;
}

/**
 * Read the main product's promo from the PrestaShop page.
 *
 * The theme's `data-product` JSON (HTML-entity encoded) carries `has_discount`
 * and `regular_price_amount`; with a real discount the JSON-LD price is already
 * the reduced one, so the regular price becomes `listPrice`. Átomo also flags
 * items "¡En oferta!" (`product-on-sale` on <body>) WITHOUT any reduction
 * (`has_discount:false`, no struck price) — that is surfaced as text only.
 */
export function extractAtomoPromotions(
  html: string,
  price: number,
): { promotions: Promotion[]; listPrice?: number } {
  const q = `(?:&quot;|")`;
  const hasDiscount = new RegExp(`has_discount${q}\\s*:\\s*true`).test(html);
  const regularRaw = html.match(
    new RegExp(`regular_price_amount${q}\\s*:\\s*${q}?([\\d.]+)`),
  )?.[1];
  const regular = regularRaw ? Number(regularRaw) : NaN;

  if (hasDiscount && Number.isFinite(regular) && regular > price + 0.01 && regular <= price * 10) {
    return {
      listPrice: regular,
      promotions: [
        {
          type: 'discount',
          description: 'En oferta',
          offerPrice: price,
          discountPct: Math.round((1 - price / regular) * 10000) / 100,
        },
      ],
    };
  }

  const bodyClass = html.match(/<body\b[^>]*\bclass=["']([^"']*)["']/i)?.[1] ?? '';
  if (/\bproduct-on-sale\b/.test(bodyClass)) {
    return { promotions: [{ type: 'unknown', description: 'En oferta' }] };
  }
  return { promotions: [] };
}

/** Hostname helper used by `detectSupermarket`. Exported for tests. */
export const ATOMO_HOSTNAME = ATOMO_HOST;
