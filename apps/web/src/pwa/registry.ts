/**
 * Registry of what the service worker has cached: size, last use, pinned flag per URL, in the shared
 * IndexedDB (`assets` store) so the worker writes it and the settings panel reads it.
 *
 * The Cache API cannot answer "how big is this entry / when was it last used", and LRU eviction and the
 * "Offline storage" panel both need that. The registry is advisory: if it disagrees with the cache
 * (browser eviction, cleared site data), `reconcile` repairs it from the cache.
 *
 * Cache hits only mark the URL as recently used in memory; the batch is written by `flushTouches`
 * (called by the worker after a store and on a short delay), so scrolling a bank grid of hundreds of
 * thumbnails does not cost one IndexedDB write per hit.
 */
import type { KvStore } from '../offline/kv.ts';
import { ASSET_CATEGORIES, type AssetCategory, type AssetEntry } from './cachePolicy.ts';

function isCategory(value: unknown): value is AssetCategory {
  return typeof value === 'string' && (ASSET_CATEGORIES as readonly string[]).includes(value);
}

export function parseAssetEntry(raw: unknown): AssetEntry | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { url, cache, category, bytes, lastUsed, pinned, evictable } = raw as Record<
    string,
    unknown
  >;
  if (typeof url !== 'string' || typeof cache !== 'string' || !isCategory(category))
    return undefined;
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return undefined;
  if (
    typeof lastUsed !== 'number' ||
    typeof pinned !== 'boolean' ||
    typeof evictable !== 'boolean'
  ) {
    return undefined;
  }
  return { url, cache, category, bytes, lastUsed, pinned, evictable };
}

export interface CategoryStats {
  readonly count: number;
  readonly bytes: number;
  readonly pinnedCount: number;
  readonly pinnedBytes: number;
}

const EMPTY_STATS: CategoryStats = { count: 0, bytes: 0, pinnedCount: 0, pinnedBytes: 0 };

export class AssetRegistry {
  private readonly touched = new Map<string, number>();

  constructor(
    private readonly store: KvStore<AssetEntry>,
    private readonly now: () => number = Date.now,
  ) {}

  /** Stores (or replaces the size of) an entry; an existing pin survives a refresh of the same URL. */
  async record(
    entry: Omit<AssetEntry, 'lastUsed' | 'pinned'> & { pinned?: boolean },
  ): Promise<void> {
    const previous = await this.store.get(entry.url);
    this.touched.delete(entry.url);
    await this.store.set(entry.url, {
      ...entry,
      lastUsed: this.now(),
      pinned: entry.pinned ?? previous?.pinned ?? false,
    });
  }

  /** Marks a cache hit; persisted by the next `flushTouches`. */
  touch(url: string): void {
    this.touched.set(url, this.now());
  }

  get pendingTouches(): number {
    return this.touched.size;
  }

  async flushTouches(): Promise<void> {
    const batch = [...this.touched];
    this.touched.clear();
    await Promise.all(
      batch.map(async ([url, at]) => {
        const entry = await this.store.get(url);
        if (entry && at > entry.lastUsed) await this.store.set(url, { ...entry, lastUsed: at });
      }),
    );
  }

  /** Every entry, with unflushed touches applied. */
  async all(): Promise<AssetEntry[]> {
    const entries = (await this.store.entries()).map(([, entry]) => entry);
    return entries.map((entry) => {
      const at = this.touched.get(entry.url);
      return at !== undefined && at > entry.lastUsed ? { ...entry, lastUsed: at } : entry;
    });
  }

  async setPinned(urls: readonly string[], pinned: boolean): Promise<void> {
    await Promise.all(
      urls.map(async (url) => {
        const entry = await this.store.get(url);
        if (entry && entry.pinned !== pinned) await this.store.set(url, { ...entry, pinned });
      }),
    );
  }

  async remove(urls: readonly string[]): Promise<void> {
    for (const url of urls) this.touched.delete(url);
    await Promise.all(urls.map((url) => this.store.delete(url)));
  }

  /** Per-category totals, every category present (zeroed when empty). */
  async stats(): Promise<Record<AssetCategory, CategoryStats>> {
    const out = Object.fromEntries(ASSET_CATEGORIES.map((c) => [c, EMPTY_STATS])) as Record<
      AssetCategory,
      CategoryStats
    >;
    for (const entry of await this.all()) {
      const previous = out[entry.category];
      out[entry.category] = {
        count: previous.count + 1,
        bytes: previous.bytes + entry.bytes,
        pinnedCount: previous.pinnedCount + (entry.pinned ? 1 : 0),
        pinnedBytes: previous.pinnedBytes + (entry.pinned ? entry.bytes : 0),
      };
    }
    return out;
  }

  /**
   * Drops registry entries whose response is no longer in the cache (the browser evicted it, DevTools
   * cleared it). Entries present in the cache but unknown to the registry are left alone: they are
   * served correctly and age out with the cache version.
   */
  async reconcile(cacheStorage: CacheStorage): Promise<string[]> {
    const gone: string[] = [];
    const caches = new Map<string, Cache>();
    for (const entry of await this.all()) {
      let cache = caches.get(entry.cache);
      if (!cache) {
        cache = await cacheStorage.open(entry.cache);
        caches.set(entry.cache, cache);
      }
      if (!(await cache.match(entry.url))) gone.push(entry.url);
    }
    await this.remove(gone);
    return gone;
  }
}
