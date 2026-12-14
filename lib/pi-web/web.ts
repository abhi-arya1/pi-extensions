import { Cache, limiter } from './cache.ts';
import { readPage } from './extract.ts';
import { webUrl } from './network.ts';
import {
  WebError,
  type SearchProvider,
  type SearchContext,
  type Page,
  type Reader,
  type Input,
} from './types.ts';

import { mergeHits, validHits, type ProviderHit } from './results.ts';
const previewChars = 8000;
const common = ['type', 'refresh'];
const fields = {
  search: new Set([...common, 'query', 'queries', 'domain', 'limit', 'excludeDomains']),
  open_page: new Set([...common, 'url']),
};
function validate(input: Input) {
  if (!input || (input.type !== 'search' && input.type !== 'open_page'))
    throw new WebError('Use search or open_page.');
  if (Object.keys(input).some((k) => !fields[input.type].has(k)))
    throw new WebError('Unexpected parameter for this action.');
  if (input.refresh !== undefined && typeof input.refresh !== 'boolean')
    throw new WebError('refresh must be boolean.');
  if (input.type === 'open_page') {
    if (typeof input.url !== 'string' || !input.url.trim() || input.url.length > 4096)
      throw new WebError('Provide a public HTTP(S) URL.');
    return { type: input.type, target: webUrl(input.url) };
  }
  if ((input.query === undefined) === (input.queries === undefined))
    throw new WebError('Use query or queries, not both.');
  const terms = input.query === undefined ? input.queries : [input.query];
  if (
    !Array.isArray(terms) ||
    terms.length < 1 ||
    terms.length > 3 ||
    terms.some((q) => typeof q !== 'string' || !q.trim() || q.length > 500)
  )
    throw new WebError('Supply 1–3 nonempty queries.');
  const queries = [...new Set(terms.map((q) => q.trim()))];
  const limit = input.limit === undefined ? 5 : input.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new WebError('limit must be 1–10.');
  const validDomain = (d: unknown): d is string =>
    typeof d === 'string' &&
    d.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(d.trim());
  const { domain, excludeDomains = [] } = input;
  if (
    (domain !== undefined && !validDomain(domain)) ||
    !Array.isArray(excludeDomains) ||
    excludeDomains.length > 20 ||
    !excludeDomains.every(validDomain)
  )
    throw new WebError('Expected bare domains, at most 20 exclusions.');
  return {
    type: input.type,
    queries,
    limit,
    domain: domain?.trim().toLowerCase(),
    excluded: excludeDomains.map((d) => d.toLowerCase().trim()),
  };
}
function excerpt(text: string, max: number) {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text[max - 1]) ? max - 1 : max;
  return text.slice(0, end) + `\n[Preview: ${end} of ${text.length} characters]`;
}

export function createWeb(
  provider: SearchProvider | undefined,
  reader: Reader = readPage,
  now = Date.now,
) {
  const stop = new AbortController();
  const cache = new Cache<Page | ProviderHit[]>(now);
  const fetchSlot = limiter(5),
    searchSlot = limiter(3);
  async function run(input: Input, caller?: AbortSignal, context: SearchContext = {}) {
    const signal = AbortSignal.any([
      stop.signal,
      AbortSignal.timeout(20000),
      ...(caller ? [caller] : []),
    ]);
    signal.throwIfAborted();
    const args = validate(input);
    const { refresh = false } = input;
    if (args.type === 'open_page') {
      const { target } = args;
      const { value, state } = await cache
        .read<Page>(
          'page:' + target.href,
          30 * 60_000,
          refresh,
          signal,
          (shared, previous) =>
            fetchSlot(shared, async () => {
              try {
                return await reader(target, shared, previous);
              } catch (e) {
                if (
                  e instanceof WebError &&
                  ['extraction_failed', 'javascript_required', 'authentication_required'].includes(
                    e.code,
                  )
                )
                  cache.extractionFailed();
                throw e;
              }
            }),
          (page) => ({
            ...page.http,
            key: 'page:' + page.url,
            retain: !!(page.http?.etag || page.http?.lastModified),
          }),
        )
        .catch((e) => {
          signal.throwIfAborted();
          throw e instanceof WebError ? e : new WebError('Unable to read this page.', 'network_error');
        });
      signal.throwIfAborted();
      // Strings are immutable. Only the records in these arrays need isolating from callers.
      const { http: _, links, headings = [], items, ...page } = value;
      const data = {
          type: args.type,
          ...page,
          links: links.map(link=>({...link})),
          headings: headings.map(heading=>({...heading})),
          ...(items ? {items:items.map(item=>({...item}))} : {}),
          length: page.text.length,
          revalidated: state === 'revalidated',
          cached: state === 'hit',
        };
      return { data, text: `${page.title}\n${page.url}\n${excerpt(page.text, previewChars)}`,
      };
    }
    if (!provider) throw new WebError('No search provider configured. open_page is available.', 'not_configured');
    const { queries, domain, limit } = args;
    const settled = await Promise.allSettled(
      queries.map((query) => {
        const request = { query, limit, ...(domain ? { domain } : {}) };
        return cache.read('search:' + JSON.stringify(request), 10 * 60_000, refresh, signal, (shared) =>
          searchSlot(shared, async () => {
            const response = await provider(request, shared, context);
            return validHits(response.results, domain, limit);
          }),
        );
      }),
    );
    signal.throwIfAborted();
    const groups: { query: string; hits: ProviderHit[] }[] = [];
    const errors: string[] = [];
    let authenticationRequired = false;
    for (const [i, group] of settled.entries()) {
      if (group.status === 'rejected') {
        if (group.reason instanceof WebError) {
          errors.push(group.reason.message);
          if (group.reason.code === 'authentication_required') authenticationRequired = true;
          continue;
        }
        // Provider exceptions may contain URLs, headers or secrets. Expose status codes only.
        const status =
          group.reason instanceof Error && /\bHTTP ([45]\d\d)\b/.exec(group.reason.message)?.[1];
        errors.push(`Query ${i + 1}: search failed${status ? ` (HTTP ${status})` : ''}.`);
        continue;
      }
      groups.push({ query: queries[i], hits: group.value.value });
    }
    if (errors.length === queries.length) {
      if (authenticationRequired)
        throw new WebError(errors.join('\n'), 'authentication_required');
      throw new WebError(
        errors.join('\n'),
        errors.some((e) => e.includes('HTTP 429')) ? 'rate_limited' : 'network_error',
      );
    }
    const results = mergeHits(groups, args.excluded);
    const perHit = Math.floor(previewChars / Math.max(1, results.length));
    const preview = results
      .map((r, i) => `[${i + 1}] ${r.title}\n${r.url}\n${excerpt(r.snippet, perHit)}`)
      .join('\n\n');
    const cached = settled.every((s) => s.status === 'fulfilled' && s.value.state === 'hit');
    const data={ type: args.type, queries, results, errors, cached };
    return { data,
      text: [...errors, preview].filter(Boolean).join('\n\n') || 'No results.',
    };
  }
  return {
    run,
    stats: () => cache.stats(),
    close() {
      stop.abort();
      cache.clear();
    },
  };
}
