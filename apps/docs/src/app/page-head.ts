import { DOCUMENT } from '@angular/common';
import { inject, Injectable } from '@angular/core';
import { Meta } from '@angular/platform-browser';
import { NavigationEnd, Router } from '@angular/router';
import { filter } from 'rxjs';
import { DOCS_PAGES, docsTitle, SITE_ORIGIN } from './app.routes';
import { SITE_FACTS } from './site-facts.generated';

type DocsPage = (typeof DOCS_PAGES)[number];

/** The head of one page: what a crawler, an answer engine or a link preview reads. */
export interface PageHeadData {
  title: string;
  description: string;
  /** The page's one absolute address (a trailing slash: that is the address GitHub Pages serves). Null on the not-found page. */
  canonical: string | null;
  /** The Markdown twin of the page (see scripts/build-ai-files.mjs). */
  markdown: string | null;
  noindex: boolean;
  jsonLd: Record<string, unknown>[];
}

const SITE_NAME = 'TaleArt docs';
/** The share image every link preview shows (1200x630, public/images/og-image.png). */
const SOCIAL_IMAGE = `${SITE_ORIGIN}/images/og-image.png`;
const SOCIAL_IMAGE_ALT = 'TaleArt developer docs';
const NOT_FOUND_TITLE = 'Page not found · TaleArt docs';
const NOT_FOUND_DESCRIPTION = 'This TaleArt docs address does not exist. Use the navigation or search to find the page you need.';
/** SPDX license ids the docs state as an address; any other id is given as its text. */
const LICENSE_URLS: Record<string, string> = { 'Apache-2.0': 'https://www.apache.org/licenses/LICENSE-2.0' };

/** The absolute address of a docs page: `/` for the home page, `/concepts/` for the rest. */
export function pageUrl(path: string): string {
  return path === '' ? `${SITE_ORIGIN}/` : `${SITE_ORIGIN}/${path}/`;
}

/** The Markdown twin's address: `/index.md` for the home page, `/concepts.md` for the rest. */
export function markdownUrl(path: string): string {
  return `${SITE_ORIGIN}/${path === '' ? 'index' : path}.md`;
}

function jsonLdFor(page: DocsPage): Record<string, unknown>[] {
  const url = pageUrl(page.path);
  const site = { '@type': 'WebSite', name: SITE_NAME, url: `${SITE_ORIGIN}/`, inLanguage: 'en' };
  const blocks: Record<string, unknown>[] = [
    {
      '@context': 'https://schema.org',
      '@type': 'TechArticle',
      headline: page.title,
      description: page.description,
      url,
      mainEntityOfPage: url,
      inLanguage: 'en',
      isPartOf: { '@type': 'WebSite', name: SITE_NAME, url: `${SITE_ORIGIN}/` },
    },
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement:
        page.path === ''
          ? [{ '@type': 'ListItem', position: 1, name: page.title, item: url }]
          : [
              { '@type': 'ListItem', position: 1, name: SITE_NAME, item: `${SITE_ORIGIN}/` },
              { '@type': 'ListItem', position: 2, name: page.title, item: url },
            ],
    },
  ];
  if (page.path === '') {
    blocks.push(
      { '@context': 'https://schema.org', ...site },
      {
        '@context': 'https://schema.org',
        '@type': 'Organization',
        name: 'TaleArt',
        url: `${SITE_ORIGIN}/`,
        logo: `${SITE_ORIGIN}/favicon.svg`,
        sameAs: [SITE_FACTS.repositoryUrl, SITE_FACTS.npmUrl],
        contactPoint: {
          '@type': 'ContactPoint',
          contactType: 'technical support',
          url: `${SITE_FACTS.repositoryUrl}/issues`,
        },
      },
      {
        '@context': 'https://schema.org',
        '@type': 'SoftwareApplication',
        name: 'TaleArt',
        description: page.description,
        url: `${SITE_ORIGIN}/`,
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Web, Android, iOS',
        softwareVersion: SITE_FACTS.version,
        license: LICENSE_URLS[SITE_FACTS.license] ?? SITE_FACTS.license,
        downloadUrl: SITE_FACTS.npmUrl,
        sameAs: [SITE_FACTS.repositoryUrl, SITE_FACTS.npmUrl],
      },
    );
  }
  return blocks;
}

/** The head of the page at `path` (a route path, '' for home), or of the not-found page when it is null. */
export function headFor(path: string | null): PageHeadData {
  const page = path === null ? undefined : DOCS_PAGES.find((candidate) => candidate.path === path);
  if (!page) {
    return { title: NOT_FOUND_TITLE, description: NOT_FOUND_DESCRIPTION, canonical: null, markdown: null, noindex: true, jsonLd: [] };
  }
  return {
    title: docsTitle(page.title),
    description: page.description,
    canonical: pageUrl(page.path),
    markdown: markdownUrl(page.path),
    noindex: false,
    jsonLd: jsonLdFor(page),
  };
}

/** JSON for a script element: `<` is escaped so the data can never end the element. */
export function jsonLdText(block: Record<string, unknown>): string {
  return JSON.stringify(block).replace(/</g, '\\u003c');
}

/**
 * Keeps the page's head in step with the route: description, canonical, Markdown twin, Open Graph, Twitter card and
 * JSON-LD, and `noindex` on the not-found page. Runs during the prerender, so the built HTML carries it.
 */
@Injectable({ providedIn: 'root' })
export class PageHead {
  private readonly document = inject(DOCUMENT);
  private readonly meta = inject(Meta);

  constructor() {
    const router = inject(Router);
    router.events.pipe(filter((event): event is NavigationEnd => event instanceof NavigationEnd)).subscribe((event) => {
      const path = event.urlAfterRedirects
        .split(/[?#]/)[0]
        .replace(/^\/|\/$/g, '');
      this.apply(headFor(DOCS_PAGES.some((page) => page.path === path) ? path : null));
    });
  }

  apply(head: PageHeadData): void {
    const { meta } = this;
    meta.updateTag({ name: 'description', content: head.description });
    if (head.noindex) meta.updateTag({ name: 'robots', content: 'noindex' });
    else meta.removeTag('name="robots"');
    const social: Array<[string, string]> = [
      ['og:site_name', SITE_NAME],
      ['og:type', 'article'],
      ['og:title', head.title],
      ['og:description', head.description],
      ['og:locale', 'en'],
      ['og:image', SOCIAL_IMAGE],
      ['og:image:width', '1200'],
      ['og:image:height', '630'],
      ['og:image:alt', SOCIAL_IMAGE_ALT],
    ];
    for (const [property, content] of social) meta.updateTag({ property, content });
    meta.updateTag({ name: 'twitter:card', content: 'summary_large_image' });
    meta.updateTag({ name: 'twitter:title', content: head.title });
    meta.updateTag({ name: 'twitter:description', content: head.description });
    meta.updateTag({ name: 'twitter:image', content: SOCIAL_IMAGE });
    meta.updateTag({ name: 'twitter:image:alt', content: SOCIAL_IMAGE_ALT });
    if (head.canonical) meta.updateTag({ property: 'og:url', content: head.canonical });
    else meta.removeTag('property="og:url"');
    this.setLink('canonical', head.canonical);
    this.setLink('alternate', head.markdown, 'text/markdown');
    for (const old of Array.from(this.document.head.querySelectorAll('script[data-docs-jsonld]'))) old.remove();
    for (const block of head.jsonLd) {
      const script = this.document.createElement('script');
      script.type = 'application/ld+json';
      script.setAttribute('data-docs-jsonld', '');
      script.textContent = jsonLdText(block);
      this.document.head.appendChild(script);
    }
  }

  /** The one `<link rel>` of its kind (the Markdown alternate is told apart by its type), set or removed. */
  private setLink(rel: string, href: string | null, type?: string): void {
    const selector = type ? `link[rel="${rel}"][type="${type}"]` : `link[rel="${rel}"]`;
    let link = this.document.head.querySelector<HTMLLinkElement>(selector);
    if (!href) {
      link?.remove();
      return;
    }
    if (!link) {
      link = this.document.createElement('link');
      link.rel = rel;
      if (type) link.type = type;
      this.document.head.appendChild(link);
    }
    link.href = href;
  }
}
