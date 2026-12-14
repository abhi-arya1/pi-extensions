import type { IncomingHttpHeaders } from 'node:http';
import type { HttpPolicy, Page } from './types.ts';

export const accept =
  'text/markdown, text/html;q=0.95, application/xhtml+xml;q=0.9, application/json;q=0.9, application/xml;q=0.9, application/rss+xml;q=0.9, application/atom+xml;q=0.9, text/plain;q=0.85, text/xml;q=0.8, application/pdf;q=0.8';
export function conditional(url: URL, previous?: Page) {
  const headers: Record<string, string> = {};
  if (previous?.url === url.href) {
    if (previous.http?.etag) headers['If-None-Match'] = previous.http.etag;
    if (previous.http?.lastModified) headers['If-Modified-Since'] = previous.http.lastModified;
  }
  return headers;
}
export function policy(headers: IncomingHttpHeaders, bytes: number, previous?: HttpPolicy): HttpPolicy {
  const control = headers['cache-control'] ?? previous?.cacheControl ?? '';
  const age = Math.max(0, Number(headers.age) || 0);
  const maxAge = /(?:^|,)\s*max-age\s*=\s*"?(\d+)/i.exec(control)?.[1];
  const expires = Date.parse(headers.expires ?? '');
  let ttlMs = previous?.ttlMs;
  if (maxAge !== undefined) ttlMs = Math.max(0, (Number(maxAge) - age) * 1000);
  else if (Number.isFinite(expires)) ttlMs = Math.max(0, expires - Date.now());
  if (/(?:^|,)\s*no-cache\b/i.test(control)) ttlMs = 0;
  return {
    bytes,
    cacheControl: control,
    ttlMs,
    etag: headers.etag ?? previous?.etag,
    lastModified: headers['last-modified'] ?? previous?.lastModified,
    noStore:
      /(?:^|,)\s*no-store\b/i.test(control) ||
      headers.vary?.trim() === '*' ||
      (!!headers['set-cookie'] && /\bprivate\b/i.test(control)),
  };
}

export function decodeText(data: Buffer, media: string) {
  const head = data.subarray(0, 2048).toString('latin1');
  const explicit = /charset\s*=\s*["']?([\w.-]+)/i.exec(media)?.[1];
  const hint = /html|xml/i.test(media)
    ? /(?:<meta\b[^>]*charset|<\?xml\b[^>]*encoding)\s*=\s*["']?([\w.-]+)/i.exec(head)?.[1]
    : undefined;
  const bom = head.startsWith('\xff\xfe')
    ? 'utf-16le'
    : head.startsWith('\xfe\xff')
      ? 'utf-16be'
      : head.startsWith('\xef\xbb\xbf')
        ? 'utf-8'
        : undefined;
  try {
    return new TextDecoder(bom ?? explicit ?? hint ?? 'utf-8').decode(data);
  } catch {
    return data.toString('utf8');
  }
}
