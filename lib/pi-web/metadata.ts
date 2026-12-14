import { webUrl } from './network.ts';
import type { Heading, Link, Metadata } from './types.ts';

export function link(target: string, base: URL) {
  try {
    const raw = new URL(target, base);
    const safe = webUrl(raw.href);
    safe.hash = raw.hash;
    return safe.href.length <= 4096 ? safe.href : undefined;
  } catch {
    return undefined;
  }
}

// Compute offsets from the final Markdown, not from HTML or a normalized copy.
export function headings(text: string): Heading[] {
  const result: Heading[] = [];
  let fence = '',
    previous = '',
    start = 0;
  const front = text.startsWith('---')
    ? /^---[ \t]*\r?\n[\s\S]*?^(?:---|\.\.\.)[ \t]*\r?$/m.exec(text)
    : null;
  const skip = front?.index === 0 ? front[0].length : 0;
  for (const m of text.matchAll(/[^\n]+|\n/g)) {
    if (m.index < skip || m[0] === '\n') continue;
    const line = m[0].replace(/\r$/, '');
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = '';
      continue;
    }
    if (marker) {
      fence = marker;
      previous = '';
      continue;
    }
    const atx = /^ {0,3}(#{1,6})[ \t]+(.+)/.exec(line);
    const under = /^ {0,3}(=+|-+)\s*$/.exec(line);
    if (atx)
      result.push({
        level: atx[1].length,
        text: atx[2]
          .trim()
          .replace(/[ \t]+#+$/, '')
          .slice(0, 500),
        offset: m.index,
      });
    else if (under && previous && m.index === start + previous.length + 1)
      result.push({
        level: under[1][0] === '=' ? 1 : 2,
        text: previous.trim().slice(0, 500),
        offset: start,
      });
    if (result.length >= 1000) break;
    previous = atx || under ? '' : m[0];
    start = m.index;
  }
  return result;
}

export function metadata(document: Document, base: URL): Metadata {
  const fields = new Map<string, string>();
  for (const node of document.querySelectorAll('meta[content]')) {
    const key = (node.getAttribute('name') || node.getAttribute('property') || '').toLowerCase();
    const value = node.getAttribute('content')?.trim().replace(/\s+/g, ' ').slice(0, 1024);
    if (key && value && !fields.has(key)) fields.set(key, value);
  }
  const data: Metadata = {};
  const description = fields.get('description') || fields.get('og:description');
  const author = fields.get('author') || fields.get('article:author');
  const published =
    fields.get('article:published_time') ||
    fields.get('date') ||
    document.querySelector('time[datetime]')?.getAttribute('datetime');
  const modified = fields.get('article:modified_time') || fields.get('last-modified');
  const canonical =
    document.querySelector('link[rel~="canonical"]')?.getAttribute('href') || fields.get('og:url');
  if (description) data.description = description;
  if (author) data.author = author;
  if (published) data.publishedAt = published.slice(0, 100);
  if (modified) data.modifiedAt = modified;
  if (canonical) {
    const href = link(canonical, base);
    if (href) data.canonicalUrl = href;
  }
  for (const node of document.querySelectorAll('link[href]')) {
    const href = link(node.getAttribute('href')!, base);
    if (href && isIndex(href)) {
      data.llmsTxt = href;
      break;
    }
  }
  return data;
}
const isIndex = (href: string) => /\/llms\.txt$/i.test(new URL(href).pathname);
export function docsIndex(links: Link[], text: string, base: URL) {
  const declared = links.find((l) => isIndex(l.url));
  if (declared) return declared.url;
  // Some documentation hosts advertise the index as a bare URL, not a Markdown link.
  const match = /(?:https?:\/\/[^\s<>\[\]()"']{1,4096}|(?:^|\s))\/llms\.txt\b/i.exec(text);
  return match ? link(match[0].trim(), base) : undefined;
}

// Never forward query strings to another origin. Only translate public GitHub file URLs.
export function githubFile(url: URL): URL {
  if (url.origin !== 'https://github.com' || url.search) return url;
  const match = /^\/([\w.-]+)\/([\w.-]+)\/(?:blob|raw)\/(.+\/.+)$/.exec(url.pathname);
  if (!match) return url;
  return webUrl(`https://raw.githubusercontent.com/${match[1]}/${match[2]}/${match[3]}`);
}
