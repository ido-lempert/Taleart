// Writes .env.example (the API's configuration) from deploy/contract/env-contract.json, the one source of
// truth for the environment (spine AD-19). Run through `nx run api:generate-env-example`.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../..');
export const CONTRACT_JSON = join(ROOT, 'deploy/contract/env-contract.json');
export const ENV_EXAMPLE = join(ROOT, '.env.example');

/** The text of .env.example for a contract: the `api` and `test` variables, in contract order. */
export function envExample(contract) {
  const lines = [
    `# TaleArt API configuration. Every variable is optional; the value shown is the default.`,
    `# Generated from deploy/contract/env-contract.json (contract ${contract.contractVersion}): edit the contract, then run \`nx run api:generate-env-example\`.`,
  ];
  for (const variable of contract.variables) {
    if (!variable.scope.some((scope) => scope === 'api' || scope === 'test')) continue;
    lines.push('');
    for (const line of variable.description.split('\n')) lines.push(`# ${line}`);
    const image = variable.defaults?.image;
    if (image !== undefined && image !== (variable.defaults?.code ?? '')) lines.push(`# Docker image default: ${image}`);
    lines.push(`${variable.name}=${variable.defaults?.code ?? ''}`);
  }
  return lines.join('\n') + '\n';
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  writeFileSync(ENV_EXAMPLE, envExample(JSON.parse(readFileSync(CONTRACT_JSON, 'utf8'))));
}
