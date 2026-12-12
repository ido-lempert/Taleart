// Turns a docs page's inline template markup into Markdown, for the page's Markdown twin (`/concepts.md`) and
// `llms-full.txt`. It reads the same template strings as the search index (see build-search-index.mjs) and says what
// the HTML page says: no text is added, and what the build cannot know (a value bound with {{ ... }}, the rows of an
// @for loop) is dropped and reported in `dynamic`, so the caller can warn.
import { clean, decode } from './build-search-index.mjs';

const VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'col', 'wbr']);
const SKIP = new Set(['script', 'style', 'svg', 'template', 'button', 'select', 'textarea', 'docs-live-zone', 'dialog']);
const BLOCK = new Set([
  'p', 'div', 'section', 'article', 'main', 'header', 'footer', 'nav', 'aside', 'blockquote', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'table', 'thead', 'tbody', 'tr', 'pre', 'figure', 'figcaption', 'details', 'summary', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
]);
// Private-use stand-ins for braces that came from a literal interpolation such as {{ '{' }}.
const OPEN = '';
const CLOSE = '';
const CONTROL = /@(?:if|else if|else|for|switch|case|default|empty|defer|placeholder|loading|error)\b[^{]*\{/y;

/**
 * Drops Angular syntax from template markup: comments, interpolations (a string literal is kept as its text) and
 * control-flow blocks (their headers and closing braces; the body is rendered once). Returns the markup and
 * what could not be resolved.
 */
export function stripAngular(markup) {
  const dynamic = new Set();
  const text = markup
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\$\{[^}]*\}/g, ' ')
    .replace(/\{\{\s*(?:'([^']*)'|"([^"]*)")\s*\}\}/g, (_, a, b) =>
      (a ?? b).replace(/\{/g, OPEN).replace(/\}/g, CLOSE),
    )
    .replace(/\{\{[\s\S]*?\}\}/g, () => {
      dynamic.add('{{ }} value');
      return ' ';
    });
  let out = '';
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '@') {
      CONTROL.lastIndex = i;
      const m = CONTROL.exec(text);
      if (m) {
        stack.push('control');
        if (/^@for\b/.test(m[0])) dynamic.add('@for loop');
        i += m[0].length - 1;
        continue;
      }
    }
    if (ch === '{') stack.push('text');
    if (ch === '}') {
      if (stack.pop() === 'control') continue;
    }
    out += ch;
  }
  return { markup: out.replaceAll(OPEN, '{').replaceAll(CLOSE, '}'), dynamic: [...dynamic] };
}

/** Parses well-formed template markup into a small tree: { tag, attrs, children } and text strings. */
export function parse(markup) {
  const root = { tag: '#root', attrs: {}, children: [] };
  const stack = [root];
  let skipUntil = null;
  for (const token of markup.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<\/?[a-zA-Z][^>]*>|[^<]+|</g)) {
    const t = token[0];
    const top = stack[stack.length - 1];
    if (!t.startsWith('<') || t === '<') {
      if (!skipUntil) top.children.push(t);
      continue;
    }
    const m = /^<(\/?)([a-zA-Z][\w-]*)([\s\S]*?)(\/?)>$/.exec(t);
    if (!m) continue;
    const tag = m[2].toLowerCase();
    if (skipUntil) {
      if (m[1] && tag === skipUntil) skipUntil = null;
      continue;
    }
    if (m[1]) {
      const at = stack.map((n) => n.tag).lastIndexOf(tag);
      if (at > 0) stack.length = at;
      continue;
    }
    const attrs = {};
    for (const a of m[3].matchAll(/([\w.:[\]()@#*-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g)) attrs[a[1]] = decode(a[2] ?? a[3] ?? '');
    const node = { tag, attrs, children: [] };
    top.children.push(node);
    if (SKIP.has(tag)) {
      if (!m[4] && !VOID.has(tag)) skipUntil = tag;
      continue;
    }
    if (!VOID.has(tag) && !m[4]) stack.push(node);
  }
  return root;
}

const text = (node) => (typeof node === 'string' ? node : node.children.map(text).join(''));
const isEl = (n) => typeof n !== 'string';
const hasBlock = (node) => isEl(node) && node.children.some((c) => isEl(c) && (BLOCK.has(c.tag) || hasBlock(c)));

/** Resolves an address from a template to an absolute one. `known` maps a route path to its absolute URL. */
function resolveHref(raw, fragment, ctx) {
  let value = raw;
  if (!/^(?:[a-z][a-z0-9+.-]*:)/i.test(value)) {
    if (value.startsWith('#')) return `${ctx.pageUrl}${value}`;
    const [pathPart, hash = ''] = value.split('#');
    const path = pathPart.replace(/^\.?\//, '').replace(/\/$/, '');
    const known = ctx.known.get(path);
    value = (known ?? `${ctx.origin}/${path}`) + (hash ? `#${hash}` : '');
  }
  return fragment ? `${value.split('#')[0]}#${fragment}` : value;
}

function inline(nodes, ctx) {
  let out = '';
  for (const [at, node] of nodes.entries()) {
    if (typeof node === 'string') {
      out += decode(node).replace(/\s+/g, ' ');
      continue;
    }
    switch (node.tag) {
      case 'br':
        out += '  \n';
        break;
      case 'img': {
        const src = node.attrs.src;
        if (src) out += `![${clean(node.attrs.alt ?? '')}](${resolveHref(src, '', ctx)})`;
        break;
      }
      case 'code':
      case 'kbd': {
        const body = clean(decode(text(node)));
        if (body) out += body.includes('`') ? `\`\` ${body} \`\`` : `\`${body}\``;
        break;
      }
      case 'strong':
      case 'b':
      case 'em':
      case 'i': {
        const body = inline(node.children, ctx);
        const mark = node.tag === 'strong' || node.tag === 'b' ? '**' : '*';
        out += body.trim() ? `${body.match(/^\s*/)[0]}${mark}${body.trim()}${mark}${body.match(/\s*$/)[0]}` : body;
        break;
      }
      case 'a': {
        const body = inline(node.children, ctx);
        const raw = node.attrs.href ?? node.attrs.routerLink;
        if (raw === undefined || !body.trim()) out += body;
        else {
          const next = nodes[at + 1];
          const gap = typeof next !== 'string' && next?.tag === 'a' ? ' ' : '';
          out += `${body.match(/^\s*/)[0]}[${body.trim()}](${resolveHref(raw, node.attrs.fragment, ctx)})${body.match(/\s*$/)[0]}${gap}`;
        }
        break;
      }
      default:
        out += hasBlock(node) ? blocks(node.children, ctx).join(' ') : inline(node.children, ctx);
    }
  }
  return out;
}

const flat = (nodes, ctx) => blocks(nodes, ctx).join(' ').replace(/\s*\n\s*/g, ' ').trim();

function listItems(node, ctx, ordered) {
  const items = node.children.filter((c) => isEl(c) && c.tag === 'li');
  return items
    .map((item, i) => {
      const marker = ordered ? `${i + 1}. ` : '- ';
      const body = blocks(item.children, ctx);
      const joined = body.reduce((acc, b, n) => (n === 0 ? b : `${acc}${/^(?:- |\d+\. )/.test(b) ? '\n' : '\n\n'}${b}`), '');
      return marker + joined.replace(/\n/g, `\n${' '.repeat(marker.length)}`);
    })
    .join('\n');
}

function tableRows(node, ctx) {
  const rows = [];
  const walk = (n) => {
    for (const child of n.children) {
      if (!isEl(child)) continue;
      if (child.tag === 'tr') {
        rows.push(
          child.children
            .filter((c) => isEl(c) && (c.tag === 'td' || c.tag === 'th'))
            .map((c) => ({ head: c.tag === 'th', text: flat(c.children, ctx).replace(/\|/g, '\\|') })),
        );
      } else walk(child);
    }
  };
  walk(node);
  return rows;
}

function renderTable(node, ctx) {
  const caption = node.children.find((c) => isEl(c) && c.tag === 'caption');
  const title = caption ? flat(caption.children, ctx) : '';
  const grid = renderGrid(node, ctx);
  return title && grid ? `*${title}*\n\n${grid}` : grid;
}

function renderGrid(node, ctx) {
  const rows = tableRows(node, ctx).filter((r) => r.length > 0);
  if (rows.length === 0) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const line = (cells) => `| ${Array.from({ length: width }, (_, i) => cells[i]?.text || ' ').join(' | ')} |`;
  const hasHead = rows[0].every((c) => c.head);
  const head = hasHead ? rows[0] : [];
  const body = hasHead ? rows.slice(1) : rows;
  return [line(head), `| ${Array.from({ length: width }, () => '---').join(' | ')} |`, ...body.map(line)].join('\n');
}

function renderPre(node) {
  const code = node.children.find((c) => isEl(c) && c.tag === 'code') ?? node;
  const label = `${node.attrs.class ?? ''} ${code.attrs?.class ?? ''} ${node.attrs['data-lang'] ?? ''}`;
  const lang = /(?:language|lang)-([\w+-]+)/.exec(label)?.[1] ?? '';
  const body = decode(text(code)).replace(/^\n+|\s+$/g, '');
  const fence = body.includes('```') ? '````' : '```';
  return `${fence}${lang}\n${body}\n${fence}`;
}

/** Renders child nodes as a list of Markdown blocks. */
function blocks(nodes, ctx) {
  const out = [];
  let run = [];
  const flush = () => {
    const t = inline(run, ctx).replace(/[ \t]*\n[ \t]*(?!$)/g, (m) => (m.includes('  \n') ? m : ' ')).trim();
    if (t) out.push(t);
    run = [];
  };
  for (const node of nodes) {
    if (typeof node === 'string' || !(BLOCK.has(node.tag) || hasBlock(node))) {
      run.push(node);
      continue;
    }
    flush();
    const tag = node.tag;
    if (/^h[1-6]$/.test(tag)) {
      const t = clean(inline(node.children, ctx));
      if (t) out.push(`${'#'.repeat(Number(tag[1]))} ${t}`);
    } else if (tag === 'p') {
      const t = inline(node.children, ctx).trim();
      if (t) out.push(t);
    } else if (tag === 'ul' || tag === 'ol') {
      const items = node.children.filter((c) => isEl(c) && c.tag === 'li');
      const led = (li) => /^h[1-6]$/.test(li.children.find((c) => isEl(c) || c.trim())?.tag ?? '');
      // Steps whose items open with a heading stay headings (a heading inside a list item is not Markdown).
      if (items.length > 0 && items.every(led)) for (const li of items) out.push(...blocks(li.children, ctx));
      else {
        const t = listItems(node, ctx, tag === 'ol');
        if (t) out.push(t);
      }
    } else if (tag === 'pre') out.push(renderPre(node));
    else if (tag === 'table') {
      const t = renderTable(node, ctx);
      if (t) out.push(t);
    } else if (tag === 'hr') out.push('---');
    else if (tag === 'dl') {
      const entries = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (!isEl(c)) continue;
          if (c.tag === 'dt') entries.push({ term: flat(c.children, ctx), def: [] });
          else if (c.tag === 'dd') entries.at(-1)?.def.push(flat(c.children, ctx));
          else walk(c);
        }
      };
      walk(node);
      out.push(entries.map((e) => `- **${e.term}**${e.def.length ? `: ${e.def.join(' ')}` : ''}`).join('\n'));
    } else if (tag === 'blockquote' || tag === 'aside') {
      const inner = blocks(node.children, ctx).join('\n\n');
      if (inner) out.push(inner.replace(/^/gm, '> '));
    } else if (tag === 'figcaption') {
      const t = inline(node.children, ctx).trim();
      if (t) out.push(`*${t}*`);
    } else if (tag === 'summary') {
      const t = inline(node.children, ctx).trim();
      if (t) out.push(`**${t}**`);
    } else out.push(...blocks(node.children, ctx));
  }
  flush();
  return out;
}

/**
 * The page component's markup inside a prerendered page's `<main>` (the element after the router outlet), or null
 * when the page has none. The inner markup is what the reader sees: bound values and loops are already resolved.
 */
export function prerenderedArticle(html) {
  const find = (node, test) => {
    for (const child of node.children) {
      if (!isEl(child)) continue;
      if (test(child)) return child;
      const hit = find(child, test);
      if (hit) return hit;
    }
    return null;
  };
  const tree = parse(html.slice(html.indexOf('<body')));
  const article = find(tree, (n) => n.tag === 'div' && /(?:^|\s)article(?:\s|$)/.test(n.attrs.class ?? ''));
  if (!article) return null;
  const outlet = article.children.findIndex((c) => isEl(c) && c.tag === 'router-outlet');
  const page = article.children.slice(outlet + 1).find(isEl);
  return page ? page.children : null;
}

/**
 * The Markdown of a page's template markup.
 * `ctx`: { origin, pageUrl (absolute, with a trailing slash), known: Map(route path -> absolute URL) }.
 * Returns { markdown, dynamic } where `dynamic` names what the build could not resolve.
 */
export function toMarkdown(markup, ctx, { prerendered = false } = {}) {
  const { markup: stripped, dynamic } = prerendered || Array.isArray(markup) ? { markup, dynamic: [] } : stripAngular(markup);
  const md = blocks(Array.isArray(stripped) ? stripped : parse(stripped).children, ctx).join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  return { markdown: `${md}\n`, dynamic };
}
