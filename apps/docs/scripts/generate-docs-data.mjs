// Writes the docs' generated data files (the variable table and the profile facts) and exits 1 when a facts file
// or bench result is invalid, so the docs build never publishes a figure without provenance.
// Run through `nx run docs:generate-docs-data`.
import { writeFileSync } from 'node:fs';
import { readSiteFacts, renderSiteFactsTs, SITE_FACTS_FILE } from './site-facts.mjs';
import { buildDocsData, ENV_TABLE_FILE, FACTS_FILE } from './docs-data.mjs';

const { envTableTs, factsTs, errors } = buildDocsData();
if (errors.length > 0) {
  console.error(`Docs data: ${errors.length} problem${errors.length === 1 ? '' : 's'}, nothing written.`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
writeFileSync(ENV_TABLE_FILE, envTableTs);
writeFileSync(FACTS_FILE, factsTs);
writeFileSync(SITE_FACTS_FILE, renderSiteFactsTs(readSiteFacts()));
console.log('Docs data written: env-table.generated.ts, profile-facts.generated.ts, site-facts.generated.ts');
