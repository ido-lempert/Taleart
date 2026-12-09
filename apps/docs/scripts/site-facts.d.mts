export interface SiteFacts {
  packageName: string;
  version: string;
  license: string;
  description: string;
  repositoryUrl: string;
  homepage: string;
  issuesUrl: string;
  npmUrl: string;
}
export const ROOT: string;
export const SITE_FACTS_FILE: string;
export function readSiteFacts(packagePath?: string): SiteFacts;
export function renderSiteFactsTs(facts: SiteFacts): string;
