import { webUrl } from './network.ts';
import type { Hit } from './types.ts';

export type ProviderHit = Hit & { rank: number };
export function validHits(rows: Hit[], domain: string | undefined, limit: number) {
  if (!Array.isArray(rows)) throw Error('Invalid search response.');
  const hits: ProviderHit[] = [];
  const seen = new Set<string>();
  const allowed = (host: string) => !domain || host === domain || host.endsWith('.' + domain);
  for (const [idx, row] of rows.entries()) {
    if (!row || typeof row.url !== 'string' || typeof row.snippet !== 'string') continue;
    let url: URL;
    try {
      url = webUrl(row.url);
    } catch {
      continue;
    }
    if (!allowed(url.hostname)) continue;
    let canonicalUrl: string | undefined;
    if (typeof row.canonicalUrl === 'string') {
      try {
        const target = webUrl(row.canonicalUrl, url);
        if (allowed(target.hostname)) canonicalUrl = target.href;
      } catch {
        /* Ignore invalid hints. */
      }
    }
    const id = canonicalUrl ?? url.href;
    if (!seen.has(id) && seen.size >= limit) continue;
    seen.add(id);
    hits.push({
      url: url.href,
      rank: idx + 1,
      title: ((typeof row.title === 'string' && row.title.trim()) || url.hostname).slice(0, 300),
      snippet: row.snippet,
      ...(canonicalUrl ? { canonicalUrl } : {}),
      ...(typeof row.score === 'number' && Number.isFinite(row.score) ? { score: row.score } : {}),
      ...(typeof row.publishedAt === 'string' && row.publishedAt
        ? { publishedAt: row.publishedAt.slice(0, 100) }
        : {}),
    });
    // Bound redundant source records from a malformed provider.
    if (hits.length >= limit * 4) break;
  }
  return hits;
}

type Source = { query: string; rank: number; url: string; score?: number };
type Result = Hit & { queries: string[]; domain: string; sources: Source[] };
// Groups are in input order, not completion order. Keep the first eligible hit intact.
export function mergeHits(groups: { query: string; hits: ProviderHit[] }[], excluded: string[]) {
  const blocked = (href: string) => {
    const host = new URL(href).hostname.replace(/\.$/, '');
    return excluded.some((d) => host === d || host.endsWith('.' + d));
  };
  const byUrl = new Map<string, Result>();
  const results: Result[] = [];
  for (const { query, hits } of groups) {
    for (const { rank, score, ...hit } of hits) {
      if (blocked(hit.url) || (hit.canonicalUrl && blocked(hit.canonicalUrl))) continue;
      const key = hit.canonicalUrl ?? hit.url;
      let result = byUrl.get(hit.url) ?? byUrl.get(key);
      if (!result) {
        result = { ...hit, domain: new URL(hit.url).hostname, queries: [], sources: [] };
        results.push(result);
      }
      byUrl.set(hit.url, result);
      if (!byUrl.has(key)) byUrl.set(key, result);
      if (!result.queries.includes(query)) result.queries.push(query);
      result.sources.push({ query, rank, url: hit.url, ...(score !== undefined ? { score } : {}) });
    }
  }
  return results;
}
