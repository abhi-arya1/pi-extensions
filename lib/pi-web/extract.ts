import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { parseXml } from './feed.ts';
import { decodeText } from './http-policy.ts';
import { metadata, headings, link, docsIndex, githubFile } from './metadata.ts';
import Turndown from 'turndown';
import { download } from './network.ts';
import { WebError, type Page, type Reader } from './types.ts';

const LIMIT = 4 * 1024 * 1024;
function clean(value: string) {
  return value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '').trim();
}
function label(s: string) {
  return clean(s).replace(/\s+/g, ' ').slice(0, 300);
}
// Preserve table structure even for tables without a thead. Keep inline formatting in cells.
function converter() {
  const md = new Turndown({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
  md.addRule('cells', {
    filter: ['td', 'th'],
    replacement(content) {
      return ` ${content.trim().replace(/\n+/g, ' ').replace(/\|/g, '\\|')} |`;
    },
  });
  md.addRule('rows', {
    filter: 'tr',
    replacement(content, node) {
      const n = node.querySelectorAll('td,th').length;
      const first = node.closest('table')?.querySelector('tr') === node;
      return `\n|${content.trimEnd()}${first ? '\n|' + ' --- |'.repeat(n) : ''}\n`;
    },
  });
  md.addRule('table', {
    filter: 'table',
    replacement: (content) => `\n\n${content.trim().replace(/\n\s*\n/g, '\n')}\n\n`,
  });
  return md;
}
function chooseRoot(document: Document, body: HTMLElement) {
  const length = body.textContent?.trim().length ?? 0;
  const candidates = Array.from(body.querySelectorAll<HTMLElement>('main, [role="main"], article'));
  const dominant = candidates
    .map((node) => ({ node, size: node.textContent?.trim().length ?? 0 }))
    .sort((a, b) => b.size - a.size)[0];
  if (dominant && dominant.size >= 0.6 * length) return dominant.node;
  // A small first article often belongs to a multi-section docs page, not the entire page.
  if (candidates.length || body.querySelector('pre,table') || length < 600) return body;
  try {
    const parsed = new Readability(document.cloneNode(true) as Document, {
      serializer: (node) => node as HTMLElement,
      disableJSONLD: true,
      maxElemsToParse: 20000,
    }).parse();
    if (parsed?.content && (parsed.length ?? 0) >= length * 0.6) return parsed.content;
  } catch {
    /* Not every HTML fragment is an article. */
  }
  return body;
}
function html(body: string, url: URL) {
  const { document } = parseHTML(/<html[\s>]/i.test(body) ? body : `<html><body>${body}</body></html>`);
  for (const br of document.querySelectorAll('h1 br,h2 br,h3 br,h4 br,h5 br,h6 br')) br.replaceWith(' ');
  // Prefer an accessible heading only if its characters differ solely in whitespace.
  for (const h of document.querySelectorAll('h1[aria-label],h2[aria-label],h3[aria-label]')) {
    const accessible = h.getAttribute('aria-label')!;
    if (
      accessible.replace(/\s/g, '') === h.textContent?.replace(/\s/g, '') &&
      !h.querySelector('a,code')
    )
      h.textContent = accessible;
  }
  const title = label(
    document.querySelector('title')?.textContent ||
      document.querySelector('h1')?.textContent ||
      url.hostname,
  );
  const base = new URL(
    link(document.querySelector('base[href]')?.getAttribute('href') ?? '', url) ?? url.href,
  );
  const info = metadata(document, base);
  const login = !!document.querySelector('input[type="password"]');
  const scripts = !!document.querySelector('script');
  if (document.querySelectorAll('*').length > 50000)
    throw new WebError('HTML document too complex.', 'document_too_large');
  for (const node of document.querySelectorAll(
    'head,script,style,template,iframe,svg,form,object,embed,img,[hidden],[aria-hidden="true"]',
  ))
    node.remove();
  const root = document.querySelector('body') ?? document.documentElement;
  if (!root) throw new WebError('Empty HTML document.', 'extraction_failed');
  const links = new Map<string, string>();
  for (const anchor of root.querySelectorAll('a[href]')) {
    const href = link(anchor.getAttribute('href')!, base);
    if (!href) {
      anchor.removeAttribute('href');
      continue;
    }
    anchor.setAttribute('href', href);
    const text = label(anchor.textContent || anchor.getAttribute('aria-label') || '');
    if (text && links.size < 500 && !links.has(href)) links.set(href, text);
  }
  for (const node of root.querySelectorAll('nav,footer,aside,[role="navigation"]')) {
    if (!node.querySelector('main,article,pre,table')) node.remove();
  }
  const visible = (root.textContent ?? '').trim();
  if (login && visible.length < 500)
    throw new WebError('Page appears to require sign-in.', 'authentication_required');
  if (
    scripts &&
    (!visible ||
      (visible.length < 350 &&
        /(?:enable|require[s]?) javascript|javascript (?:is )?required|^loading[. …]*$/i.test(visible)))
  )
    throw new WebError('This page requires JavaScript; use a browser.', 'javascript_required');
  const readme =
    url.hostname === 'github.com'
      ? root.querySelector<HTMLElement>(
          '#readme article, article.markdown-body, [data-testid="readme"] .markdown-body',
        )
      : null;
  const selected = readme ?? chooseRoot(document, root);
  const md = converter();
  let text = md.turndown(selected).trim();
  if (!readme && selected !== root && text.length < Math.min(300, visible.length * 0.5))
    text = md.turndown(root).trim();
  return {
    ...info,
    title,
    text: text || visible,
    links: [...links].map(([url, text]) => ({ url, text })),
  };
}

export function extract({ url, type, body }: { url: URL; type: string; body: string }): Page {
  const page: Page = { url: url.href, title: url.hostname, text: body, links: [], contentType: type };
  try {
    if (type === 'text/html' || type === 'application/xhtml+xml') Object.assign(page, html(body, url));
    else if (type.endsWith('/json') || type.endsWith('+json')) {
      // Format the original tokens: JSON.parse/stringify alone rounds large IDs.
      JSON.parse(body);
      page.text = prettyJson(body);
    } else if (type.endsWith('/xml') || type.endsWith('+xml'))
      Object.assign(page, parseXml(body, url, page.links));
    else if (
      type === 'text/markdown' ||
      type === 'text/x-markdown' ||
      (type === 'text/plain' && /\.(?:md|markdown)$|\/llms\.txt$/i.test(url.pathname))
    ) {
      for (const match of body.matchAll(/\[([^\]\n]{1,300})\]\(([^\s)]+)\)/g)) {
        const href = link(match[2], url);
        if (href) page.links.push({ text: label(match[1]), url: href });
        if (page.links.length >= 500) break;
      }
    }
  } catch (e) {
    if (e instanceof WebError) throw e;
    throw new WebError('Unable to parse this document.', 'extraction_failed');
  }
  page.text = clean(page.text);
  if (!page.text) throw new WebError('No readable content.', 'extraction_failed');
  if (Buffer.byteLength(page.text) > LIMIT)
    throw new WebError('Extracted document exceeds 4 MiB.', 'document_too_large');
  page.headings =
    type === 'application/pdf' || type.endsWith('/json') || type.endsWith('+json')
      ? []
      : headings(page.text);
  if (!page.llmsTxt && (type.startsWith('text/') || type === 'application/xhtml+xml')) {
    const index = docsIndex(page.links, page.text, url);
    if (index) page.llmsTxt = index;
  }
  if (page.title === url.hostname && page.headings[0]?.level === 1)
    page.title = label(page.headings[0].text);
  page.contentHash = createHash('sha256').update(page.text).digest('hex');
  return page;
}

function prettyJson(body: string) {
  let level = 0,
    out = '',
    quoted = false;
  const indent = () => '\n' + '  '.repeat(Math.min(level, 12));
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '"') quoted = !quoted;
    if (quoted) {
      out += c;
      if (c === '\\') out += body[++i];
    } else if (c === '{' || c === '[') {
      level++;
      out += c + indent();
    } else if (c === '}' || c === ']') {
      level--;
      out += indent() + c;
    } else if (c === ',') out += c + indent();
    else if (c === ':') out += ': ';
    else if (!/\s/.test(c)) out += c;
    if (out.length > LIMIT) throw new WebError('Formatted JSON exceeds 4 MiB.', 'document_too_large');
  }
  return out;
}

export function pdfText(body: Buffer, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  if (!body.subarray(0, 1024).includes('%PDF-')) throw new WebError('Invalid PDF.', 'extraction_failed');
  return new Promise((resolve, reject) => {
    const child = execFile(
      'pdftotext',
      ['-enc', 'UTF-8', '-nopgbrk', '-', '-'],
      {
        env: { PATH: process.env.PATH },
        signal,
        timeout: 10000,
        maxBuffer: LIMIT,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
      },
      (error, stdout) => {
        if (signal.aborted) return reject(signal.reason);
        if (error)
          return reject(
            new WebError(
              error.code === 'ENOENT'
                ? 'PDF extraction needs Poppler pdftotext.'
                : 'PDF is unreadable, encrypted, or exceeds extraction limits.',
              'extraction_failed',
            ),
          );
        if (!stdout.trim())
          return reject(
            new WebError('PDF has no extractable text; OCR is not available.', 'unsupported_content'),
          );
        resolve(stdout);
      },
    );
    child.stdin?.on('error', () => {
      /* Process error handled by execFile. */
    });
    child.stdin?.end(body);
  });
}

export function makeReader(fetchDocument = download): Reader {
  return async (url, signal, previous) => {
    const doc = await fetchDocument(githubFile(url), signal, undefined, undefined, previous);
    if (doc.kind === 'revalidated' && previous) return { ...previous, http: doc.http };
    const body =
      doc.type === 'application/pdf' ? await pdfText(doc.body, signal) : decodeText(doc.body, doc.media);
    signal.throwIfAborted();
    const page = extract({ ...doc, body });
    return { ...page, http: doc.http };
  };
}
export const readPage = makeReader();
