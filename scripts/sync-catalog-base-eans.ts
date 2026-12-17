/**
 * Copies the base listing of src/shared/taxonomy.ts to catalog_base_eans
 * (migration 043), the list the client views filter by. The API does the same
 * at startup; this is for checking it by hand.
 *
 *   npx tsx --env-file=.env scripts/sync-catalog-base-eans.ts           # show the changes
 *   npx tsx --env-file=.env scripts/sync-catalog-base-eans.ts --apply   # write them
 *
 * More than MAX_REMOVALS_PER_SYNC removals at once are held back: removing an
 * EAN drops its rows from the client base.
 */

import { syncCatalogBaseEans } from '../src/shared/catalogBaseSync.js';

const apply = process.argv.includes('--apply');

const plan = await syncCatalogBaseEans({ apply });
if (!plan) {
  console.error('catalog_base_eans is not readable: apply migration 043 first.');
  process.exit(1);
}
console.log(
  JSON.stringify({ mode: apply ? 'apply' : 'dry-run', insert: plan.toInsert, delete: plan.toDelete, deletesHeld: plan.deletesHeld }),
);
