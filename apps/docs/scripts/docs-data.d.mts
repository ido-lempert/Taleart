// Types for docs-data.mjs, so the docs' specs can import it.
export interface EnvVariable {
  name: string;
  type: string;
  scope: string[];
  secret?: boolean;
  values?: string[];
  min?: number;
  max?: number;
  defaults?: Record<string, string>;
  description: string;
}

export interface EnvContract {
  contractVersion: string;
  variables: EnvVariable[];
}

export interface EnvRow {
  name: string;
  type: string;
  default: string;
  allowed: string;
  scope: string;
  secret: boolean;
  meaning: string;
}

export const ROOT: string;
export const CONTRACT_JSON: string;
export const SCHEMA_DIR: string;
export const FACTS_DIR: string;
export const BENCH_DIR: string;
export const ENV_TABLE_FILE: string;
export const FACTS_FILE: string;

export function envTableRows(contract: EnvContract): EnvRow[];
export function renderEnvTableTs(contract: EnvContract): string;
export const SECONDS_PER_MONTH: number;

export function assumedViewers(
  requestsPerSecond: number,
  inputs: { requestsPerPageView: number; pageViewsPerViewerPerMonth: number; peakToAverageFactor: number },
): number;
export function isAmazonUrl(value: string): boolean;
export function loadFacts(
  factsDir?: string,
  benchDir?: string,
  schemaDir?: string,
): { profiles: Array<Record<string, unknown> & { profile: string }>; errors: string[] };
export function renderFactsTs(profiles: unknown[]): string;
export function buildDocsData(options?: {
  contractPath?: string;
  factsDir?: string;
  benchDir?: string;
  schemaDir?: string;
}): { envTableTs: string; factsTs: string; errors: string[] };
