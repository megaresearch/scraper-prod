/**
 * Discovery (and the weekly sweep, which runs the same per-EAN step) passes on
 * the warning when the product is already mapped at the chain under another URL.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IngestResult } from '../ingest/index.js';
import type { DuplicateWebMappingWarning } from '../ingest/webMapping.js';
import { discoverEanAtSupermarket } from './index.js';

const ingest = vi.hoisted(() => ({ result: null as unknown }));

vi.mock('../shared/db.js', () => ({ db: {} }));
vi.mock('../shared/catalog.js', () => ({ getCatalogEans: async () => new Map() }));
vi.mock('../ingest/index.js', () => ({ ingestUrl: async () => ingest.result }));
vi.mock('../adapters/registry.js', () => ({
  getAdapter: () => ({
    id: 'coto',
    name: 'Coto',
    searchByEan: async () => ({ url: 'https://www.cotodigital.com.ar/p/9', externalId: 'ext-9' }),
    scrape: async () => {
      throw new Error('not used');
    },
  }),
  listAdapters: () => [],
}));

const WARNING: DuplicateWebMappingWarning = {
  code: 'duplicate_web_mapping',
  message: 'This product already has an active web mapping at coto (https://www.cotodigital.com.ar/p/1); no second mapping was created.',
  existing: { supermarketProductId: 'sp-web', externalId: 'ext-1', externalUrl: 'https://www.cotodigital.com.ar/p/1' },
  attempted: { externalId: 'ext-9', externalUrl: 'https://www.cotodigital.com.ar/p/9' },
};

function ingestResult(extra: Partial<IngestResult>): IngestResult {
  return {
    url: 'https://www.cotodigital.com.ar/p/9',
    canonicalUrl: 'https://www.cotodigital.com.ar/p/9',
    supermarketId: 'coto',
    supermarketProductId: 'sp-new',
    externalId: 'ext-9',
    alreadyExisted: false,
    scrape: null,
    ...extra,
  };
}

beforeEach(() => {
  ingest.result = null;
});

describe('discoverEanAtSupermarket', () => {
  it('reports a product already mapped under another URL as existed, with the warning', async () => {
    ingest.result = ingestResult({ supermarketProductId: 'sp-web', alreadyExisted: true, mappingWarning: WARNING });
    const o = await discoverEanAtSupermarket('7790000000055', 'coto');
    expect(o).toMatchObject({ result: 'existed', url: 'https://www.cotodigital.com.ar/p/9', mappingWarning: WARNING });
  });

  it('adds no warning to a plain ingest', async () => {
    ingest.result = ingestResult({});
    const o = await discoverEanAtSupermarket('7790000000055', 'coto');
    expect(o.result).toBe('ingested');
    expect(o).not.toHaveProperty('mappingWarning');
  });
});
