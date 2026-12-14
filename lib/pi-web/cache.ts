// One runtime per cache. Aliases refer to a single LRU entry, never a second copy of the page.
type Job<T> = { promise: Promise<{value:T;payload:number;revalidated:boolean}>; controller: AbortController; waiters: number };
type Entry<T> = {
  value: T;
  expires: number;
  bytes: number;
  stale: boolean;
  retain: boolean;
  payload: number;
};
export type CacheState = 'hit' | 'miss' | 'shared' | 'revalidated';
type Policy = {
  key?: string;
  aliasMs?: number;
  ttlMs?: number;
  noStore?: boolean;
  retain?: boolean;
  revalidated?: boolean;
  bytes?: number;
};
export class Cache<T> {
  private entries = new Map<string, Entry<T>>();
  private aliases = new Map<string, { key: string; expires: number }>();
  private pending = new Map<string, Job<T>>();
  private counts = {
    hits: 0,
    misses: 0,
    shared: 0,
    evictions: 0,
    expired: 0,
    bytes: 0,
    bytesSaved: 0,
    requestsAvoided: 0,
    refreshes: 0,
    revalidations: 0,
    extractionFailures: 0,
  };
  private now: () => number;
  private capacity: number;
  private maxEntries: number;
  constructor(now = Date.now, capacity = 32 * 1024 * 1024, maxEntries = 128) {
    this.now = now;
    this.capacity = capacity;
    this.maxEntries = maxEntries;
  }
  private remove(key: string) {
    const old = this.entries.get(key);
    if (old) this.counts.bytes -= old.bytes;
    this.entries.delete(key);
    for (const [alias, ref] of this.aliases) if (ref.key === key) this.aliases.delete(alias);
  }
  private prune() {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expires > now) continue;
      if (!entry.stale) this.counts.expired++;
      entry.stale = true;
      if (!entry.retain || entry.expires + 30 * 60_000 <= now) this.remove(key);
    }
    for (const [alias, ref] of this.aliases) if (ref.expires <= now) this.aliases.delete(alias);
  }
  stats() {
    this.prune();
    return { ...this.counts, entries: this.entries.size, pending: this.pending.size };
  }
  extractionFailed() {
    this.counts.extractionFailures++;
  }
  private store(key: string, value: T, ttl: number, policy: Policy) {
    const dest = policy.key ?? key;
    const old = this.entries.get(dest);
    if (policy.revalidated) {
      this.counts.revalidations++;
      this.counts.bytesSaved += old?.payload ?? 0;
    }
    this.aliases.delete(key);
    this.aliases.delete(dest);
    if (key !== dest) this.remove(key);
    if (policy.noStore) {
      this.remove(dest);
      return 0;
    }
    const bytes = Buffer.byteLength(dest) + Buffer.byteLength(JSON.stringify(value));
    if (bytes > this.capacity) {
      this.remove(dest);
      return 0;
    }
    if (old) {
      this.entries.delete(dest);
      this.counts.bytes -= old.bytes;
    }
    this.prune();
    for (const id of this.entries.keys()) {
      if (this.entries.size < this.maxEntries && this.counts.bytes + bytes <= this.capacity) break;
      this.remove(id);
      this.counts.evictions++;
    }
    const payload=policy.bytes??bytes;
    const lifetime = Math.min(ttl, policy.ttlMs ?? ttl);
    this.entries.set(dest, {
      value,
      bytes,
      expires: this.now() + lifetime,
      retain: !!policy.retain,
      stale: false,
      payload,
    });
    this.counts.bytes += bytes;
    if (key !== dest && lifetime > 0 && (policy.aliasMs ?? ttl) > 0) {
      if (this.aliases.size >= this.maxEntries) this.aliases.delete(this.aliases.keys().next().value!);
      this.aliases.set(key, {
        key: dest,
        expires: this.now() + Math.min(lifetime, policy.aliasMs ?? ttl),
      });
    }
    return payload;
  }
  async read<V extends T>(
    key: string,
    ttl: number,
    refresh: boolean,
    signal: AbortSignal,
    load: (signal: AbortSignal, previous?: V) => Promise<V>,
    policy: (value: V) => Policy = () => ({}),
  ): Promise<{ value: V; state: CacheState }> {
    signal.throwIfAborted();
    this.prune();
    const resolved = this.aliases.get(key)?.key ?? key;
    const hit = this.entries.get(resolved);
    let job = this.pending.get(key);
    if (!job && hit && !hit.stale && !refresh) {
      this.counts.hits++;
      this.counts.requestsAvoided++;
      this.counts.bytesSaved += hit.payload;
      this.entries.delete(resolved);
      this.entries.set(resolved, hit);
      return { value: hit.value as V, state: 'hit' };
    }
    const shared = !!job;
    if (job) {
      this.counts.shared++;
      this.counts.requestsAvoided++;
    } else {
      this.counts.misses++;
      if (refresh) this.counts.refreshes++;
      const controller = new AbortController();
      const promise = Promise.resolve()
        .then(async () => {
          controller.signal.throwIfAborted();
          const value = await load(controller.signal, hit?.value as V | undefined);
          controller.signal.throwIfAborted();
          const info=policy(value);
          const payload=this.store(key,value,ttl,info);
          return {value,payload,revalidated:!!info.revalidated};
        })
        .finally(() => {
          if (this.pending.get(key)?.controller === controller) this.pending.delete(key);
        });
      job = { promise, controller, waiters: 0 };
      this.pending.set(key, job);
    }
    job.waiters++;
    const current = job;
    return new Promise((resolve, reject) => {
      const abort = () => {
        if (--current.waiters === 0) {
          if (this.pending.get(key) === current) this.pending.delete(key);
          current.controller.abort();
        }
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      current.promise.then(
        ({value,payload,revalidated}) => {
          signal.removeEventListener('abort', abort);
          if (signal.aborted) return;
          if (shared) this.counts.bytesSaved += payload;
          resolve({
            value: value as V,
            state: shared ? 'shared' : revalidated ? 'revalidated' : 'miss',
          });
        },
        (error) => {
          signal.removeEventListener('abort', abort);
          reject(error);
        },
      );
    });
  }
  clear() {
    for (const job of this.pending.values()) job.controller.abort();
    this.pending.clear();
    this.entries.clear();
    this.aliases.clear();
    this.counts.bytes = 0;
  }
}

/** FIFO concurrency cap. Cancelled callers leave the queue without taking a slot. */
export function limiter(max: number) {
  let running = 0;
  const queue = new Set<() => void>();
  return async function limited<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (running >= max)
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          queue.delete(start);
          reject(signal.reason);
        };
        const start = () => {
          queue.delete(start);
          signal.removeEventListener('abort', cancel);
          resolve();
        };
        queue.add(start);
        signal.addEventListener('abort', cancel, { once: true });
      });
    else running++;
    try {
      signal.throwIfAborted();
      return await work();
    } finally {
      const next = queue.values().next().value;
      if (next) next();
      else running--;
    }
  };
}
