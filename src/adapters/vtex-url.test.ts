/**
 * VTEX stores rename product slugs without changing productId. The daily
 * scrape still returns a price, and the stored URL must be replaced or the
 * client export keeps a 404.
 */

import { describe, expect, it } from 'vitest';
import { noteVtexSlugChange, vtexCanonicalProductUrl } from './vtex.js';
import type { ScrapeResult } from './types.js';

function resultWithSlug(linkText: string): ScrapeResult {
  return {
    price: 1000,
    inStock: true,
    currency: 'ARS',
    tierUsed: 'api',
    productInfo: { metadata: { linkText } },
  };
}

describe('vtexCanonicalProductUrl', () => {
  it('builds the public /p URL from a slug', () => {
    expect(vtexCanonicalProductUrl('www.jumbo.com.ar', 'Desinfectante-Aerosol-Bebe-360-Ml-Lysoform')).toBe(
      'https://www.jumbo.com.ar/desinfectante-aerosol-bebe-360-ml-lysoform/p',
    );
  });

  it('rejects a slug that is not a single path segment', () => {
    expect(vtexCanonicalProductUrl('www.jumbo.com.ar', '../admin')).toBeNull();
    expect(vtexCanonicalProductUrl('www.jumbo.com.ar', 'a/b')).toBeNull();
    expect(vtexCanonicalProductUrl('www.jumbo.com.ar', '')).toBeNull();
  });
});

describe('noteVtexSlugChange', () => {
  it('records the current URL when Jumbo renamed the slug', () => {
    const result = resultWithSlug('desinfectante-aerosol-bebe-360-ml-lysoform');
    noteVtexSlugChange(
      result,
      'www.jumbo.com.ar',
      'https://www.jumbo.com.ar/desinfectante-de-ambiente-bebe-aerosol-360ml-lysoform/p',
    );
    expect(result.canonicalUrl).toBe(
      'https://www.jumbo.com.ar/desinfectante-aerosol-bebe-360-ml-lysoform/p',
    );
  });

  it('leaves the stored URL alone when the slug already matches', () => {
    const result = resultWithSlug('quitamanchas-power-precision-polvo-450g-trenet');
    noteVtexSlugChange(
      result,
      'www.jumbo.com.ar',
      'https://www.Jumbo.com.ar/quitamanchas-power-precision-polvo-450g-trenet/p',
    );
    expect(result.canonicalUrl).toBeUndefined();
  });
});
