import { lookup } from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';
import { request as http, type IncomingMessage } from 'node:http';
import { request as https } from 'node:https';
import { setTimeout as wait } from 'node:timers/promises';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { WebError, type Page } from './types.ts';
import { accept, conditional, policy } from './http-policy.ts';
import { limiter } from './cache.ts';

import ipaddr from 'ipaddr.js';

export function publicAddress(address: string) {
  const ip = ipaddr.parse(address);
  return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || ip.toByteArray()[0] >> 5 === 1);
}

export function webUrl(input: string, base?: URL): URL {
  const url = URL.parse(input, base);
  if (
    !url ||
    url.href.length > 4096 ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.port ||
    url.username ||
    url.password
  )
    throw new WebError('Expected a public HTTP(S) URL without credentials or a custom port.');
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (
    isIP(host) ? !publicAddress(host) : !host.includes('.') || /\.(localhost|local|internal)$/.test(host)
  )
    throw new WebError('Non-public host blocked.');
  url.hash = '';
  stripTracking(url);
  return url;
}

// Check the exact address supplied to the socket, not a separate preflight lookup.
const publicLookup: LookupFunction = (host, _options, done) => {
  lookup(host, { all: true, order: 'ipv4first' }, (error, addresses) => {
    if (error) return done(error, '', 0);
    if (!addresses.length || addresses.some((a) => !publicAddress(a.address)))
      return done(new WebError('Non-public address blocked.'), '', 0);
    done(null, addresses[0].address, addresses[0].family);
  });
};

// Preserve the source encoding and parameter order (in particular on signed URLs).
function stripTracking(url: URL) {
  if (!url.search || /(?:signature|token|(?:^|[?&])sig=|x-amz-|x-goog-)/i.test(url.search)) return;
  const parts = url.search.slice(1).split('&');
  const kept = parts.filter(
    (part) => !/^(?:utm_[^=]*|gclid|fbclid|msclkid|dclid|mc_cid|mc_eid)(?:=|$)/i.test(part),
  );
  if (kept.length !== parts.length) url.search = kept.join('&');
}

const maxBytes = 2 * 1024 * 1024;
export async function readBody(
  stream: AsyncIterable<Uint8Array>,
  max = maxBytes,
  encoding = 'identity',
) {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of stream) {
    size += part.length;
    if (size > max) throw new WebError('Response exceeds the download limit.', 'document_too_large');
    parts.push(part);
  }
  const data = Buffer.concat(parts);
  const decode = { gzip: gunzipSync, br: brotliDecompressSync, deflate: inflateSync };
  if (encoding === 'identity') return data;
  if (!Object.hasOwn(decode, encoding))
    throw new WebError('Unsupported compression.', 'unsupported_content');
  try {
    return decode[encoding as keyof typeof decode](data, { maxOutputLength: max });
  } catch (error) {
    throw new WebError(
      'Invalid compressed body or decompressed size exceeds the download limit.',
      (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE'
        ? 'document_too_large'
        : 'extraction_failed',
    );
  }
}
function get(url: URL, signal: AbortSignal, headers: Record<string, string>): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = url.protocol === 'https:' ? https : http;
    const options = {
      agent: false,
      lookup: publicLookup,
      autoSelectFamily: false,
      signal,
      headers: {
        Accept: accept,
        ...headers,
        'Accept-Encoding': 'gzip, br, deflate',
        'User-Agent': 'pi-web-tools/0.1',
      },
    };
    const req = request(url, options, resolve);
    req.once('error', reject);
    req.end();
  });
}
const supported = new Set([
  'text/plain',
  'text/markdown',
  'text/x-markdown',
  'text/html',
  'application/xhtml+xml',
  'application/pdf',
  'text/xml',
  'application/json',
  'application/xml',
]);
const transient = new Set(['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'ECONNREFUSED']);
const statuses = new Set([408, 429, 500, 502, 503, 504]);
const pause = (ms: number, signal: AbortSignal) => wait(ms, undefined, { signal });
export function retryDelay(header: string | undefined, attempt: number) {
  if (header) {
    if (/^\d+$/.test(header.trim())) return Number(header) * 1000;
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  return 250 * 2 ** attempt;
}

// Limit each actual hop (including redirects), not just the initial URL.
const hosts = new Map<string, { run: ReturnType<typeof limiter>; users: number }>();
async function perHost<T>(host: string, signal: AbortSignal, work: () => Promise<T>) {
  const key = host.replace(/\.$/, '');
  const slot = hosts.get(key) ?? { run: limiter(2), users: 0 };
  hosts.set(key, slot);
  slot.users++;
  try {
    return await slot.run(signal, work);
  } finally {
    if (--slot.users === 0) hosts.delete(key);
  }
}

// Only public GETs are retried. Conditional headers are regenerated on every hop.
export async function download(
  input: URL,
  signal: AbortSignal,
  send = get,
  sleep = pause,
  previous?: Page,
) {
  let url = webUrl(input.href),
    attempts = 0,
    redirects = 0,
    aliasMs = Infinity;
  for (;;) {
    signal.throwIfAborted();
    const headers = conditional(url, previous);
    const hop = await perHost(url.hostname, signal, async () => {
      let res: IncomingMessage | undefined;
      try {
        res = await send(url, signal, headers);
        const status = res.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          if (++redirects > 4) throw new WebError('Too many redirects.', 'network_error');
          const next = webUrl(res.headers.location, url);
          if (url.protocol === 'https:' && next.protocol !== 'https:')
            throw new WebError('HTTPS downgrade blocked.', 'access_denied');
          const redirect = policy(res.headers, 0);
          aliasMs = Math.min(
            aliasMs,
            redirect.noStore
              ? 0
              : (redirect.ttlMs ?? (status === 301 || status === 308 ? 1800000 : 60000)),
          );
          return { kind: 'redirect' as const, next };
        }
        if (status === 304 && previous?.http && Object.keys(headers).length) {
          const info = policy(res.headers, previous.http.bytes, previous.http);
          return {
            kind: 'revalidated' as const,
            url,
            body: Buffer.alloc(0),
            type: previous.contentType,
            media: previous.contentType,
            http: { ...info, aliasMs, revalidated: true },
          };
        }
        if (status >= 200 && status < 300) {
          const media = res.headers['content-type'] ?? '';
          const type = media.split(';')[0].trim().toLowerCase();
          if (!supported.has(type) && !/^application\/[\w.-]+\+(?:json|xml)$/.test(type))
            throw new WebError('Unsupported document type.', 'unsupported_content');
          const body = await readBody(
            res,
            maxBytes,
            res.headers['content-encoding']?.trim().toLowerCase(),
          );
          signal.throwIfAborted();
          return {
            kind: 'page' as const,
            url,
            type,
            media,
            body,
            http: { ...policy(res.headers, body.length), aliasMs },
          };
        }
        const delay = retryDelay(res.headers['retry-after'], attempts);
        if (statuses.has(status) && attempts < 2 && delay <= 5000)
          return { kind: 'retry' as const, delay };
        const code = classifyStatus(status);
        throw new WebError(`HTTP ${status}${status === 429 ? ' (rate limited)' : ''}.`, code);
      } catch (e) {
        signal.throwIfAborted();
        if (e instanceof WebError) throw e;
        const code = (e as NodeJS.ErrnoException)?.code ?? '';
        if (attempts < 2 && transient.has(code))
          return { kind: 'retry' as const, delay: retryDelay(undefined, attempts) };
        throw new WebError('Page request failed.', code === 'ETIMEDOUT' ? 'timeout' : 'network_error');
      } finally {
        res?.destroy();
      }
    });
    if (hop.kind === 'redirect') {
      url = hop.next;
      continue;
    }
    if (hop.kind === 'retry') {
      attempts++;
      await sleep(hop.delay, signal);
      continue;
    }
    return hop;
  }
}
function classifyStatus(status: number) {
  switch (status) {
    case 401:
      return 'authentication_required';
    case 403:
    case 451:
      return 'access_denied';
    case 404:
    case 410:
      return 'not_found';
    case 408:
    case 504:
      return 'timeout';
    case 429:
      return 'rate_limited';
    case 413:
      return 'document_too_large';
    default:
      return 'network_error';
  }
}
