/**
 * The content errors, the one list the backend shares: everything else, or
 * no error type at all, is a load failure.
 */

import { describe, expect, it } from 'vitest';
import { CONTENT_ERROR_TYPES, errorKind, isContentError, type ErrorType } from './errors.js';

const LOAD_ERRORS: ErrorType[] = [
  'network_error',
  'network_timeout',
  'rate_limited',
  'auth_required',
  'site_server_error',
  'selector_failed',
  'parse_failed',
  'unknown',
];

describe('content errors', () => {
  it('are not found, no zone and no price', () => {
    expect([...CONTENT_ERROR_TYPES].sort()).toEqual(['price_missing', 'product_not_found', 'region_unavailable']);
    for (const type of CONTENT_ERROR_TYPES) {
      expect(isContentError(type)).toBe(true);
      expect(errorKind(type)).toBe('content');
    }
  });

  it.each(LOAD_ERRORS)('%s is a load failure', (type) => {
    expect(isContentError(type)).toBe(false);
    expect(errorKind(type)).toBe('load');
  });

  it('treats a missing or unknown type as a load failure', () => {
    expect(errorKind(null)).toBe('load');
    expect(errorKind(undefined)).toBe('load');
    expect(errorKind('not_run')).toBe('load');
  });
});
