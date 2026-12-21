/**
 * Domain-specific error types for the scraping pipeline.
 *
 * Throw these from adapters so the worker can classify failures and pick the
 * right retry policy. Generic Error/TypeError still work — they fall through
 * to "unknown" classification.
 */

/** Discriminated error categories the engine knows about. */
export type ErrorType =
  | 'network_timeout'
  | 'network_error'
  | 'rate_limited'
  | 'product_not_found'
  | 'region_unavailable'
  | 'site_server_error'
  | 'auth_required'
  | 'selector_failed'
  | 'parse_failed'
  | 'price_missing'
  | 'unknown';

/**
 * Content errors: the page was read and says something about the product
 * itself (it doesn't exist, no zone has it, no price is shown). Only these
 * may turn into a status the client sees (not found, a mapping's lifecycle).
 *
 * Every other type, or no type at all, is a LOAD failure: the network, a
 * block or captcha, a site error, a page we couldn't read. It says nothing
 * about the product, so it never reaches the client as a status.
 */
export const CONTENT_ERROR_TYPES = [
  'product_not_found',
  'region_unavailable',
  'price_missing',
] as const satisfies readonly ErrorType[];
export type ContentErrorType = (typeof CONTENT_ERROR_TYPES)[number];

/** `content`: the error describes the product. `load`: it describes our load. */
export type ErrorKind = 'content' | 'load';

const CONTENT_ERROR_SET: ReadonlySet<string> = new Set(CONTENT_ERROR_TYPES);

/** Whether an error type (a plain string, as stored) is a content error. */
export function isContentError(type: string | null | undefined): type is ContentErrorType {
  return type != null && CONTENT_ERROR_SET.has(type);
}

/**
 * Content errors of a product the chain hides without taking it down: the
 * page sends to the home or a category, only another zone lists it, or it is
 * listed without a usable price. It is not "Sin stock" until it is confirmed
 * that hiding is how the chain shows it is out of stock: decided 16/12/2026,
 * the client gets no row that day. Only an operator who knows the product's
 * state can mark it ("Discontinuado", or forcing "Sin stock"). One exception,
 * a product without a price at La Genovesa: see NOT_FOUND_WHEN_PRICE_MISSING
 * (src/orchestrator/publish.ts).
 */
export const HIDDEN_PRODUCT_ERROR_TYPES = [
  'region_unavailable',
  'price_missing',
] as const satisfies readonly ContentErrorType[];

const HIDDEN_PRODUCT_ERROR_SET: ReadonlySet<string> = new Set(HIDDEN_PRODUCT_ERROR_TYPES);

/** Whether an error type means the chain hides the product (see HIDDEN_PRODUCT_ERROR_TYPES). */
export function isHiddenProductError(type: string | null | undefined): boolean {
  return type != null && HIDDEN_PRODUCT_ERROR_SET.has(type);
}

/** The kind of an error type: content errors, and load failures (the rest, or none). */
export function errorKind(type: string | null | undefined): ErrorKind {
  return isContentError(type) ? 'content' : 'load';
}

/**
 * Base class. Adapters throw subclasses of this. The worker reads `.type`
 * to decide retry behavior and what alert to create.
 */
export class ScrapeError extends Error {
  readonly type: ErrorType;
  readonly httpStatus?: number;
  readonly retryable: boolean;

  constructor(
    type: ErrorType,
    message: string,
    options?: { httpStatus?: number; retryable?: boolean; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ScrapeError';
    this.type = type;
    if (options?.httpStatus !== undefined) this.httpStatus = options.httpStatus;
    // Default retryability based on type — can be overridden
    this.retryable =
      options?.retryable ?? defaultRetryable(type);
  }
}

/**
 * Build a human-readable detail string for a network/fetch failure.
 *
 * undici surfaces connection failures as a generic `TypeError: fetch failed`
 * and stashes the real reason on `.cause` (e.g. ECONNRESET,
 * UND_ERR_CONNECT_TIMEOUT). When every connect attempt fails (happy-eyeballs or
 * a dead proxy exit IP), `.cause` is an `AggregateError` whose own
 * `.code`/`.message` are empty — so we drill into its `.errors[]` to recover
 * the underlying code. Without this, proxy failures log as a bare "fetch
 * failed" that can't tell a transient blip apart from an exhausted/blocked
 * proxy.
 */
export function describeNetworkError(err: unknown): string {
  const top = err as { message?: string; cause?: unknown };
  const base = top.message ?? 'fetch failed';
  const detail = extractErrDetail(top.cause);
  return detail ? `${base} (${detail})` : base;
}

function extractErrDetail(e: unknown): string | undefined {
  if (!e || typeof e !== 'object') return undefined;
  const o = e as { code?: string; message?: string; errors?: unknown[] };
  if (o.code) return o.code;
  // AggregateError: every connect attempt failed; use the first child's detail.
  if (Array.isArray(o.errors) && o.errors.length > 0) {
    const child = extractErrDetail(o.errors[0]);
    if (child) return child;
  }
  return o.message || undefined;
}

function defaultRetryable(type: ErrorType): boolean {
  switch (type) {
    case 'network_timeout':
    case 'network_error':
    case 'rate_limited':
    case 'site_server_error':
    case 'parse_failed':
    case 'unknown':
      return true;
    case 'product_not_found':
    case 'region_unavailable':
    case 'selector_failed':
    case 'auth_required':
    case 'price_missing':
      return false;
  }
}
