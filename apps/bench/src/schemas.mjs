// The two versioned JSON Schemas this repository owns (deploy/contract/schemas), as validators.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { ROOT } from './config.mjs';

const SCHEMA_DIR = join(ROOT, 'deploy/contract/schemas');

function makeAjv() {
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  ajv.addFormat('date', { type: 'string', validate: (text) => /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(text)) });
  ajv.addFormat('date-time', {
    type: 'string',
    validate: (text) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(text) && !Number.isNaN(Date.parse(text)),
  });
  return ajv;
}

function validator(file) {
  const validate = makeAjv().compile(JSON.parse(readFileSync(join(SCHEMA_DIR, file), 'utf8')));
  return (value) => {
    const ok = validate(value);
    return { ok, errors: ok ? [] : (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`) };
  };
}

/** `{ ok, errors }` for a bench result. */
export const validateBenchResult = validator('bench-result.schema.json');
/** `{ ok, errors }` for a profile-facts.json. */
export const validateProfileFacts = validator('profile-facts.schema.json');
