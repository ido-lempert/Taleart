import { resolve } from 'node:path';
import { sdkBuildsFromEnv, webSdkFileFromEnv } from './http/sdk.router';
import { deliveryRateLimitFromEnv, trustProxyFromEnv } from './http/rate-limit';
import { testElementTypesFromEnv } from './element-types-config';

/** One variable of deploy/contract/env-contract.json (spine AD-19). */
export interface EnvVariable {
  name: string;
  type: 'string' | 'int' | 'number' | 'boolean' | 'enum' | 'list' | 'custom';
  scope: string[];
  secret: boolean;
  derived: boolean;
  description: string;
  min?: number;
  max?: number;
  /** False: set inside the container (image ENV or entrypoint), so Compose must not pass it from the host shell. */
  composePass?: boolean;
  /** With `min`: the value must be above it, not at it. */
  minExclusive?: boolean;
  values?: string[];
  rule?: string;
  defaults?: { code?: string; image?: string; compose?: string };
}

/** An HTTP path of the API that deployments rely on (probes, scrapes), pinned so a load balancer config can be checked. */
export interface EnvEndpoint {
  path: string;
  /** The variable that turns the endpoint on; left out when it always exists. */
  enabledBy?: string;
  description: string;
}

export interface EnvContract {
  contractVersion: string;
  description?: string;
  /** The probe and scrape paths (spine AD-25), by name: health, ready, metrics. */
  endpoints?: Record<string, EnvEndpoint>;
  /** Names starting with one of these that the contract lacks are likely typos: they get a warning. */
  prefixes: string[];
  variables: EnvVariable[];
}

export interface EnvReport {
  errors: string[];
  warnings: string[];
}

type Env = Record<string, string | undefined>;

/**
 * The parsers that already decide a complex variable's validity, reused as they are, never copied into
 * the contract. Each takes the environment (empty values already removed) and throws a message that
 * names the variable. Variables sharing one parser are validated by it once.
 */
const CUSTOM: Record<string, { group: string; check: (env: Env) => void }> = {
  TRUST_PROXY: { group: 'TRUST_PROXY', check: (env) => void trustProxyFromEnv(env['TRUST_PROXY']) },
  DELIVERY_RATE_LIMIT_BURST: { group: 'DELIVERY_RATE_LIMIT', check: (env) => void deliveryRateLimitFromEnv(env) },
  DELIVERY_RATE_LIMIT_PER_SECOND: { group: 'DELIVERY_RATE_LIMIT', check: (env) => void deliveryRateLimitFromEnv(env) },
  SDK_BUILDS_KEPT: { group: 'SDK_BUILDS', check: (env) => void sdkBuildsFromEnv(env, (p) => resolve(p)) },
  WEB_SDK_FILE: { group: 'WEB_SDK_FILE', check: (env) => void webSdkFileFromEnv(env['WEB_SDK_FILE'], (p) => resolve(p)) },
  TALE_TEST_ELEMENT_TYPES: { group: 'TALE_TEST_ELEMENT_TYPES', check: (env) => void testElementTypesFromEnv(env) },
};

/** Names of the `custom` variables this module can check. */
export const CUSTOM_VARIABLES: readonly string[] = Object.keys(CUSTOM);

function shown(variable: EnvVariable, value: string): string {
  return variable.secret ? '(value hidden)' : JSON.stringify(value);
}

function checkValue(variable: EnvVariable, value: string): string | null {
  const got = `, not ${shown(variable, value)}`;
  switch (variable.type) {
    case 'int':
    case 'number': {
      const text = value.trim();
      const n = Number(text);
      const whole = variable.type === 'int';
      // As the code reads them: Number(), so 20.0, 1e1, 0x14 and +5 are whole numbers.
      if (text === '' || !Number.isFinite(n) || (whole && !Number.isInteger(n))) {
        return `${variable.name} must be ${whole ? 'a whole number' : 'a number'}${got}`;
      }
      if (variable.min !== undefined && (variable.minExclusive ? n <= variable.min : n < variable.min)) {
        return `${variable.name} must be ${variable.minExclusive ? 'above' : 'at least'} ${variable.min}${got}`;
      }
      if (variable.max !== undefined && n > variable.max) return `${variable.name} must be at most ${variable.max}${got}`;
      return null;
    }
    case 'boolean':
      return value === 'true' || value === 'false' ? null : `${variable.name} must be true or false${got}`;
    case 'enum':
      return (variable.values ?? []).includes(value) ? null : `${variable.name} must be one of ${(variable.values ?? []).join(', ')}${got}`;
    case 'list':
      return value.split(',').every((item) => item.trim() !== '') ? null : `${variable.name} must be a comma-separated list${got}`;
    default:
      return null;
  }
}

/**
 * Checks an environment against the contract. An empty or whitespace-only value counts as unset (Compose passes empty
 * strings). A bad value of a known variable is an error naming the variable and the rule; an unknown
 * name with a declared prefix is a warning; any other name is ignored. A secret's value is never in a
 * message. Pure: it reads nothing but its arguments.
 */
export function validateEnv(env: Env, contract: EnvContract): EnvReport {
  const set: Env = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined && value.trim() !== '') set[name] = value;
  const known = new Map(contract.variables.map((variable) => [variable.name, variable]));
  const errors: string[] = [];
  const warnings: string[] = [];
  const done = new Set<string>();
  for (const variable of contract.variables) {
    if (variable.type === 'custom') {
      const custom = CUSTOM[variable.name];
      if (!custom) {
        errors.push(`${variable.name} is a custom variable with no checker (contract ${contract.contractVersion})`);
        continue;
      }
      if (done.has(custom.group)) continue;
      done.add(custom.group);
      const members = contract.variables.filter((other) => CUSTOM[other.name]?.group === custom.group);
      if (!members.some((member) => set[member.name] !== undefined)) continue;
      try {
        custom.check(set);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : `${variable.name} is not valid`);
      }
      continue;
    }
    const value = set[variable.name];
    if (value === undefined) continue;
    const problem = checkValue(variable, value);
    if (problem) errors.push(problem);
  }
  for (const name of Object.keys(set)) {
    if (!known.has(name) && contract.prefixes.some((prefix) => name.startsWith(prefix))) {
      warnings.push(`${name} is not in the environment contract ${contract.contractVersion}: a typo? It is ignored`);
    }
  }
  return { errors, warnings };
}
