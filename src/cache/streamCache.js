// Stream response cache module
const streamResponseCache = new Map();
let streamCacheBytes = 0;

// Parse cache configuration from environment
const STREAM_CACHE_TTL_MS = (() => {
  const raw = Number(process.env.STREAM_CACHE_TTL_MINUTES);
  if (Number.isFinite(raw) && raw >= 0) return raw * 60 * 1000;
  // 72h: search results go stale (new releases, rotated links), so once they
  // age out a fresh search re-runs rather than serving very old results.
  return 72 * 60 * 60 * 1000;
})();

// Keep RAM minimal — this is an in-memory cache, so the byte cap is the RAM
// ceiling. Default 32MB (env STREAM_CACHE_MAX_SIZE_MB). Entries are small
// (a few KB–hundreds of KB), so this still holds plenty of recent results.
const STREAM_CACHE_MAX_BYTES = (() => {
  const raw = Number(process.env.STREAM_CACHE_MAX_SIZE_MB);
  if (Number.isFinite(raw) && raw > 0) return raw * 1024 * 1024;
  return 32 * 1024 * 1024; // Default 32MB
})();

const STREAM_CACHE_MAX_ENTRIES = 1000;

function estimateCacheEntrySize(payload, meta) {
  try {
    return Buffer.byteLength(JSON.stringify({ payload, meta }));
  } catch (error) {
    return 0;
  }
}

function cleanupStreamCache(now = Date.now()) {
  if (streamResponseCache.size === 0) return;
  
  // Remove expired entries
  if (STREAM_CACHE_TTL_MS > 0) {
    for (const [key, entry] of streamResponseCache.entries()) {
      if (entry.expiresAt && entry.expiresAt <= now) {
        streamResponseCache.delete(key);
        streamCacheBytes -= entry.size;
      }
    }
  }
  
  // Enforce size and count limits (FIFO)
  while (
    (STREAM_CACHE_MAX_BYTES > 0 && streamCacheBytes > STREAM_CACHE_MAX_BYTES)
    || (STREAM_CACHE_MAX_ENTRIES > 0 && streamResponseCache.size > STREAM_CACHE_MAX_ENTRIES)
  ) {
    const oldestKey = streamResponseCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = streamResponseCache.get(oldestKey);
    streamResponseCache.delete(oldestKey);
    if (oldest) streamCacheBytes -= oldest.size;
  }
}

function clearStreamResponseCache(reason = 'manual') {
  if (streamResponseCache.size > 0) {
    console.log('[CACHE] Cleared stream response cache', { reason, entries: streamResponseCache.size });
  }
  streamResponseCache.clear();
  streamCacheBytes = 0;
}

// Keys are the JSON that buildStreamCacheKey() makes.
function clearStreamCacheForProfile(profileName) {
  for (const [key, entry] of streamResponseCache) {
    if (JSON.parse(key).profile !== profileName) continue;
    streamResponseCache.delete(key);
    streamCacheBytes -= entry.size;
  }
}

function getStreamCacheEntry(cacheKey) {
  if (!cacheKey || STREAM_CACHE_MAX_ENTRIES <= 0) return null;
  cleanupStreamCache();
  const entry = streamResponseCache.get(cacheKey);
  if (!entry) return null;
  if (entry.expiresAt && entry.expiresAt <= Date.now()) {
    streamResponseCache.delete(cacheKey);
    streamCacheBytes -= entry.size;
    return null;
  }
  return entry;
}

/**
 * @param {object} [options]
 * @param {number|null} [options.expiresAt] - for results that came out of the cache:
 *   writing them again does not make them any newer
 */
function setStreamCacheEntry(cacheKey, payload, meta = null, options = {}) {
  if (!cacheKey || STREAM_CACHE_MAX_ENTRIES <= 0) return;
  const size = estimateCacheEntrySize(payload, meta);
  if (size <= 0 || (STREAM_CACHE_MAX_BYTES > 0 && size > STREAM_CACHE_MAX_BYTES)) return;
  const expiresAt = options.expiresAt || (STREAM_CACHE_TTL_MS > 0 ? Date.now() + STREAM_CACHE_TTL_MS : null);
  const existing = streamResponseCache.get(cacheKey);
  if (existing) {
    streamCacheBytes -= existing.size;
    streamResponseCache.delete(cacheKey);
  }
  streamResponseCache.set(cacheKey, { payload, meta, expiresAt, size });
  streamCacheBytes += size;
  cleanupStreamCache();
}

/**
 * Update only the meta portion of an existing stream cache entry.
 * Used by background triage to patch in decisions after the response was already sent.
 */
function updateStreamCacheMeta(cacheKey, metaUpdater) {
  if (!cacheKey) return false;
  const entry = streamResponseCache.get(cacheKey);
  if (!entry) return false;
  if (entry.expiresAt && Date.now() > entry.expiresAt) return false;
  if (typeof metaUpdater === 'function') {
    metaUpdater(entry.meta);
  }
  // Recalculate size since meta changed
  const oldSize = entry.size;
  entry.size = estimateCacheEntrySize(entry.payload, entry.meta);
  streamCacheBytes += (entry.size - oldSize);
  return true;
}

function getStreamCacheStats() {
  return {
    entries: streamResponseCache.size,
    bytes: streamCacheBytes,
    maxBytes: STREAM_CACHE_MAX_BYTES,
    maxEntries: STREAM_CACHE_MAX_ENTRIES,
    ttlMs: STREAM_CACHE_TTL_MS,
  };
}

module.exports = {
  cleanupStreamCache,
  clearStreamResponseCache,
  clearStreamCacheForProfile,
  getStreamCacheEntry,
  setStreamCacheEntry,
  updateStreamCacheMeta,
  getStreamCacheStats,
};
