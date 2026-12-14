import { SaxesParser } from 'saxes';
import { link } from './metadata.ts';
import { WebError, type FeedItem, type Link } from './types.ts';

/** A bounded feed projection alongside the existing generic XML representation. */
export function parseXml(body: string, url: URL, links: Link[]) {
  const parser = new SaxesParser();
  const lines: string[] = [],
    stack: { name: string; value: string }[] = [],
    items: FeedItem[] = [];
  let feed = false,
    title = '',
    item: FeedItem | undefined,
    bytes = 0;
  const push = (s: string) => {
    if (!s.trim()) return;
    const line = '  '.repeat(Math.min(12, stack.length)) + s.trim();
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > 4 * 1024 * 1024)
      throw new WebError('XML exceeds extraction limits.', 'document_too_large');
    lines.push(line);
  };
  function target(value: string, label: string) {
    const href = link(value, url);
    if (!href) return;
    if (links.length < 500) links.push({ url: href, text: label });
    if (item) item.url ??= href;
  }
  parser.on('doctype', () => {
    throw new WebError('XML with a DTD is not supported.', 'unsupported_content');
  });
  parser.on('opentag', (tag) => {
    if (stack.length >= 128) throw new WebError('XML nesting limit exceeded.', 'document_too_large');
    const name = tag.name.toLowerCase().split(':').at(-1)!;
    if (!stack.length) feed = ['rss', 'feed', 'rdf'].includes(name);
    if (feed && (name === 'item' || name === 'entry')) item = { title: '' };
    const attrs = Object.entries(tag.attributes).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
    push([tag.name, ...attrs].join(' ') + ':');
    stack.push({ name, value: '' });
    if (tag.attributes.href && (!feed || !tag.attributes.rel || tag.attributes.rel === 'alternate'))
      target(tag.attributes.href, tag.name);
  });
  function chars(value: string) {
    push(value);
    const current = stack.at(-1);
    if (current && feed && current.value.length < 4000)
      current.value += value.slice(0, 4000 - current.value.length);
  }
  parser.on('text', chars);
  parser.on('cdata', chars);
  parser.on('closetag', () => {
    const { name, value } = stack.pop()!;
    if (!feed) return;
    const v = value.trim();
    if (item && (name === 'entry' || name === 'item')) {
      if (items.length < 200) items.push(item);
      item = undefined;
      return;
    }
    if (!v) return;
    if (name === 'link') target(v, item?.title || 'link');
    if (!item) {
      if (name === 'title' && !title) title = v.slice(0, 300);
      return;
    }
    switch (name) {
      case 'title':
        item.title = v.slice(0, 300);
        break;
      case 'published':
      case 'pubdate':
      case 'date':
        item.publishedAt = v.slice(0, 100);
        break;
      case 'updated':
        item.publishedAt ??= v.slice(0, 100);
        break;
      case 'creator':
      case 'author':
        item.author = v.slice(0, 300);
        break;
      case 'name':
        if (stack.at(-1)?.name === 'author') item.author = v.slice(0, 300);
        break;
      case 'summary':
      case 'description':
      case 'content':
        item.summary ??= v;
        break;
    }
  });
  parser.write(body).close();
  return { text: lines.join('\n'), ...(feed ? { items, title: title || url.hostname } : {}) };
}
