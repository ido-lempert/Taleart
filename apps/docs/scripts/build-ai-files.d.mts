import type { SiteFacts } from './site-facts.mjs';

export const MAX_PAGES_WITH_DYNAMIC_TEXT: number;
export function readOrigin(routesSource: string): string;
export function readGroups(routesSource: string): string[];
export function twinFile(path: string): string;
export function buildAiFiles(options: {
  routesSource: string;
  readPage: (file: string) => string;
  readBuiltPage?: (path: string) => string | null;
  lastmod: (file: string) => string;
  facts: SiteFacts;
}): { files: Map<string, string>; warnings: string[]; pagesWithDynamicText: string[] };
