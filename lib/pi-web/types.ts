export type Link = { text: string; url: string };
export type Heading = { level: number; text: string; offset: number };
export type FeedItem = {
  title: string;
  url?: string;
  publishedAt?: string;
  author?: string;
  summary?: string;
};
export type Metadata = {
  description?: string;
  author?: string;
  publishedAt?: string;
  modifiedAt?: string;
  canonicalUrl?: string;
  llmsTxt?: string;
};
export type HttpPolicy = {
  etag?: string;
  lastModified?: string;
  cacheControl?: string;
  ttlMs?: number;
  noStore?: boolean;
  aliasMs?: number;
  revalidated?: boolean;
  bytes: number;
};
export type Page = Metadata & {
  title: string;
  url: string;
  text: string;
  contentType: string;
  links: Link[];
  headings?: Heading[];
  items?: FeedItem[];
  contentHash?: string;
  http?: HttpPolicy;
};
export type Reader = (url: URL, signal: AbortSignal, previous?: Page) => Promise<Page>;
export type Hit = {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
  canonicalUrl?: string;
  score?: number;
};
export type SearchContext = {
  /** Resolve a credential from the host application, for example Pi's /login state. */
  getApiKey?: (provider: string) => Promise<string | undefined>;
};
export type SearchProvider = (
  request: { query: string; limit: number; domain?: string },
  signal: AbortSignal,
  context: SearchContext,
) => Promise<{ results: Hit[] }>;
export type Input = {
  type: 'search' | 'open_page';
  query?: string;
  queries?: string[];
  url?: string;
  limit?: number;
  domain?: string;
  excludeDomains?: string[];
  refresh?: boolean;
};

export const hints = {
  not_configured: 'Configure a search provider or use open_page with a known URL.',
  javascript_required: 'Use a browser to render this page.',
  authentication_required: 'Ask the user for access or a public source.',
  rate_limited: 'Wait before retrying.',
  access_denied: 'Check permissions or use a public source.',
  unsupported_content: 'Use an appropriate document reader.',
  document_too_large: 'Choose a smaller document.',
  timeout: 'Try again later.',
  network_error: 'Check connectivity or choose another source.',
  extraction_failed: 'Try a browser or another document format.',
  invalid_input: 'Check the URL and arguments.',
  not_found: 'Check the URL or choose another page.',
} as const;
export type FailureCode = keyof typeof hints;
// Only static, sanitized messages should be passed to this class.
export class WebError extends Error {
  readonly code: FailureCode;
  constructor(message: string, code: FailureCode = 'invalid_input') {
    super(message);
    this.code = code;
  }
}
