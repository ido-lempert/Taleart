export interface MarkdownContext {
  origin: string;
  pageUrl: string;
  known: Map<string, string>;
}
export function stripAngular(markup: string): { markup: string; dynamic: string[] };
export function prerenderedArticle(html: string): unknown[] | null;
export function toMarkdown(markup: string | unknown[], ctx: MarkdownContext, options?: { prerendered?: boolean }): { markdown: string; dynamic: string[] };
