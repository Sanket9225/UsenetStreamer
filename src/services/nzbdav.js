// NZBDav service - NZB queue management, WebDAV operations, and stream handling
const axios = require('axios');
const FormData = require('form-data');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const { buildContentDisposition } = require('../utils/contentDisposition');
const { promisify } = require('util');
const { pipeline } = require('stream');
const cache = require('../cache');
const diskNzbCache = require('../cache/diskNzbCache');
const { normalizeReleaseTitle, normalizeNzbdavPath, isVideoFileName, pickEpisodeFile, inferMimeType } = require('../utils/parsers');
const { sleep, safeStat } = require('../utils/helpers');
const { resolveDownloadRoute, fetchNzb } = require('./downloadRoute');

const pipelineAsync = promisify(pipeline);

// Configuration
let NZBDAV_URL = (process.env.NZBDAV_URL || '').trim().replace(/\/+$/, '');
let NZBDAV_API_KEY = (process.env.NZBDAV_API_KEY || '').trim();
let NZBDAV_WEBDAV_URL = (process.env.NZBDAV_WEBDAV_URL || NZBDAV_URL).trim().replace(/\/+$/, '');
let NZBDAV_WEBDAV_USER = (process.env.NZBDAV_WEBDAV_USER || '').trim();
let NZBDAV_WEBDAV_PASS = (process.env.NZBDAV_WEBDAV_PASS || '').trim();
let NZBDAV_WEBDAV_ROOT = '/';
let NZBDAV_CATEGORY_MOVIES = process.env.NZBDAV_CATEGORY_MOVIES || 'Movies';
let NZBDAV_CATEGORY_SERIES = process.env.NZBDAV_CATEGORY_SERIES || 'Tv';
let NZBDAV_CATEGORY_DEFAULT = process.env.NZBDAV_CATEGORY_DEFAULT || 'Movies';
let NZBDAV_CATEGORY_OVERRIDE = (process.env.NZBDAV_CATEGORY || '').trim();
let NZBDAV_POLL_INTERVAL_MS = 1000;
let NZBDAV_POLL_TIMEOUT_MS = 240000;
let NZBDAV_STREAM_PREFETCH_HEAD = (() => {
  const raw = (process.env.NZBDAV_STREAM_PREFETCH_HEAD || '').trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'no' && raw !== 'off';
})();
let NZBDAV_HISTORY_FETCH_LIMIT = (() => {
  const raw = Number(process.env.NZBDAV_HISTORY_FETCH_LIMIT);
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, 500) : 400;
})();

// WebDAV client cache (must be declared before reloadConfig)
let webdavClientPromise = null;

// Keep-alive agents for upstream NZBDav proxy requests
const nzbdavHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 50, maxFreeSockets: 10 });
const nzbdavHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 50, maxFreeSockets: 10 });

// File size cache: avoids repeated upstream HEAD/range probes for known files
const FILE_SIZE_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const fileSizeCache = new Map();

function getCachedFileSize(urlKey) {
  const entry = fileSizeCache.get(urlKey);
  if (!entry) return null;
  if (Date.now() - entry.ts > FILE_SIZE_CACHE_TTL_MS) {
    fileSizeCache.delete(urlKey);
    return null;
  }
  return entry.size;
}

function setCachedFileSize(urlKey, size) {
  if (Number.isFinite(size) && size > 0) {
    fileSizeCache.set(urlKey, { size, ts: Date.now() });
  }
}

function resetWebdavClient() {
  webdavClientPromise = null;
}

function reloadConfig() {
  NZBDAV_URL = (process.env.NZBDAV_URL || '').trim().replace(/\/+$/, '');
  NZBDAV_API_KEY = (process.env.NZBDAV_API_KEY || '').trim();
  NZBDAV_WEBDAV_URL = (process.env.NZBDAV_WEBDAV_URL || NZBDAV_URL).trim().replace(/\/+$/, '');
  NZBDAV_WEBDAV_USER = (process.env.NZBDAV_WEBDAV_USER || '').trim();
  NZBDAV_WEBDAV_PASS = (process.env.NZBDAV_WEBDAV_PASS || '').trim();
  NZBDAV_WEBDAV_ROOT = '/';
  NZBDAV_CATEGORY_MOVIES = process.env.NZBDAV_CATEGORY_MOVIES || 'Movies';
  NZBDAV_CATEGORY_SERIES = process.env.NZBDAV_CATEGORY_SERIES || 'Tv';
  NZBDAV_CATEGORY_DEFAULT = process.env.NZBDAV_CATEGORY_DEFAULT || 'Movies';
  NZBDAV_CATEGORY_OVERRIDE = (process.env.NZBDAV_CATEGORY || '').trim();
  NZBDAV_POLL_INTERVAL_MS = 1000;
  NZBDAV_POLL_TIMEOUT_MS = 240000;
  NZBDAV_STREAM_PREFETCH_HEAD = (() => {
    const raw = (process.env.NZBDAV_STREAM_PREFETCH_HEAD || '').trim().toLowerCase();
    return raw !== '0' && raw !== 'false' && raw !== 'no' && raw !== 'off';
  })();
  NZBDAV_HISTORY_FETCH_LIMIT = (() => {
    const raw = Number(process.env.NZBDAV_HISTORY_FETCH_LIMIT);
    return Number.isFinite(raw) && raw > 0 ? Math.min(raw, 500) : 400;
  })();
  // Invalidate cached WebDAV client so next request uses fresh credentials
  resetWebdavClient();
}

reloadConfig();
const NZBDAV_MAX_DIRECTORY_DEPTH = 6;
const NZBDAV_API_TIMEOUT_MS = 80000;
const NZBDAV_HISTORY_TIMEOUT_MS = 60000;
const NZBDAV_STREAM_TIMEOUT_MS = 240000;
const NZBDAV_SUPPORTED_METHODS = new Set(['GET', 'HEAD']);
const STREAM_HIGH_WATER_MARK = (() => {
  const parsed = Number(process.env.STREAM_HIGH_WATER_MARK);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 4 * 1024 * 1024;
})();
const FAILURE_VIDEO_PATH = path.resolve(__dirname, '../../assets', 'failure_video.mp4');
const VIDEO_TYPE_FAILURE_PATH = path.resolve(__dirname, '../../assets', 'video_type_failure.mp4');
const ADDON_VERSION = '1.8.0';

function ensureNzbdavConfigured() {
  if (!NZBDAV_URL) {
    throw new Error('NZBDAV_URL is not configured');
  }
  if (!NZBDAV_API_KEY) {
    throw new Error('NZBDAV_API_KEY is not configured');
  }
  if (!NZBDAV_WEBDAV_URL) {
    throw new Error('NZBDAV_WEBDAV_URL is not configured');
  }
}

function getNzbdavCategory(type) {
  let baseCategory;
  let suffixKey;

  if (type === 'series' || type === 'tv') {
    baseCategory = NZBDAV_CATEGORY_SERIES;
    suffixKey = 'TV';
  } else if (type === 'movie') {
    baseCategory = NZBDAV_CATEGORY_MOVIES;
    suffixKey = 'MOVIE';
  } else {
    baseCategory = NZBDAV_CATEGORY_DEFAULT;
    suffixKey = 'DEFAULT';
  }

  if (NZBDAV_CATEGORY_OVERRIDE) {
    return `${NZBDAV_CATEGORY_OVERRIDE}_${suffixKey}`;
  }

  return baseCategory;
}

function buildNzbdavApiParams(mode, extra = {}) {
  return {
    mode,
    apikey: NZBDAV_API_KEY,
    ...extra
  };
}

function extractNzbdavQueueId(payload) {
  return payload?.nzo_id
    || payload?.nzoId
    || payload?.NzoId
    || (Array.isArray(payload?.nzo_ids) && payload.nzo_ids[0])
    || (Array.isArray(payload?.queue) && payload.queue[0]?.nzo_id)
    || null;
}

async function addNzbToNzbdav({ downloadUrl, cachedEntry = null, category, jobLabel, indexerId = null }) {
  ensureNzbdavConfigured();

  if (!category) {
    throw new Error('Missing Infinidysk category');
  }
  if (!downloadUrl && !cachedEntry) {
    throw new Error('Missing NZB source');
  }

  const jobLabelDisplay = jobLabel || 'untitled';
  if (cachedEntry?.payloadBuffer) {
    try {
      console.log(`[NZBDAV] Queueing cached NZB payload via addfile (${jobLabelDisplay})`);
      const form = new FormData();
      const uploadName = cache.buildVerifiedNzbFileName(cachedEntry, jobLabel);
      form.append('nzbfile', cachedEntry.payloadBuffer, {
        filename: uploadName,
        contentType: 'application/x-nzb+xml'
      });

      const headers = {
        ...form.getHeaders(),
      };
      if (NZBDAV_API_KEY) {
        headers['x-api-key'] = NZBDAV_API_KEY;
      }

      const params = buildNzbdavApiParams('addfile', {
        cat: category,
        nzbname: jobLabel || undefined,
        output: 'json'
      });

      const response = await axios.post(`${NZBDAV_URL}/api`, form, {
        params,
        timeout: NZBDAV_API_TIMEOUT_MS,
        headers,
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        validateStatus: (status) => status < 500,
      });

      if (!response.data?.status) {
        const errorMessage = response.data?.error || `addfile returned status ${response.status}`;
        throw new Error(errorMessage);
      }

      const nzoId = extractNzbdavQueueId(response.data);
      if (!nzoId) {
        throw new Error('addfile succeeded but no nzo_id returned');
      }

      console.log(`[NZBDAV] NZB queued with id ${nzoId} (uploaded payload)`);
      return { nzoId };
    } catch (error) {
      if (!downloadUrl) {
        throw new Error(`[NZBDAV] Failed to upload cached NZB: ${error.message}`);
      }
      console.warn(`[NZBDAV] addfile failed, falling back to download+addfile: ${error.message}`);
    }
  }

  if (!downloadUrl) {
    throw new Error('Unable to queue NZB: no download URL available');
  }

  // Resolve the proxy for this grab ONCE, before any download attempt, so a
  // misconfigured proxy fails the whole grab (fail-closed) instead of leaking
  // via the addurl fallback below. Local/LAN targets are bypassed.
  const route = resolveDownloadRoute({ indexerId, downloadUrl });

  // Download the NZB ourselves (with SABnzbd UA to satisfy strict indexers like SceneNZB),
  // then upload via addfile. This avoids NZBDav fetching the URL with its own UA.
  console.log(`[NZBDAV] Downloading NZB for addfile upload (${jobLabelDisplay})`);
  try {
    const dlConfig = {
      responseType: 'arraybuffer',
      timeout: 30000,
      headers: {
        'User-Agent': route.userAgent,
        // Look like SABnzbd fetching the NZB, not axios: generic Accept and a
        // plain gzip/deflate encoding (drops axios's "compress, br" tell).
        Accept: '*/*',
        'Accept-Encoding': 'gzip, deflate',
      },
      validateStatus: (status) => status < 500,
      proxy: false,
    };
    const dlResponse = await fetchNzb(downloadUrl, route, dlConfig);

    if (dlResponse.status >= 400) {
      throw new Error(`NZB download returned HTTP ${dlResponse.status}`);
    }

    const payloadBuffer = Buffer.from(dlResponse.data);
    console.log(`[NZBDAV] Downloaded NZB (${payloadBuffer.length} bytes), queueing via addfile (${jobLabelDisplay})`);

    const form = new FormData();
    const uploadName = (jobLabel || 'download').replace(/[^a-zA-Z0-9._-]/g, '_') + '.nzb';
    form.append('nzbfile', payloadBuffer, {
      filename: uploadName,
      contentType: 'application/x-nzb+xml'
    });

    const dlHeaders = { ...form.getHeaders() };
    if (NZBDAV_API_KEY) {
      dlHeaders['x-api-key'] = NZBDAV_API_KEY;
    }

    const dlParams = buildNzbdavApiParams('addfile', {
      cat: category,
      nzbname: jobLabel || undefined,
      output: 'json'
    });

    const addResponse = await axios.post(`${NZBDAV_URL}/api`, form, {
      params: dlParams,
      timeout: NZBDAV_API_TIMEOUT_MS,
      headers: dlHeaders,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      validateStatus: (status) => status < 500,
    });

    if (!addResponse.data?.status) {
      const errorMessage = addResponse.data?.error || `addfile returned status ${addResponse.status}`;
      throw new Error(errorMessage);
    }

    const nzoId = extractNzbdavQueueId(addResponse.data);
    if (!nzoId) {
      throw new Error('addfile succeeded but no nzo_id returned');
    }

    console.log(`[NZBDAV] NZB queued with id ${nzoId} (downloaded+uploaded)`);
    return { nzoId };
  } catch (dlError) {
    console.warn(`[NZBDAV] Download+addfile failed, falling back to addurl: ${dlError.message}`);
  }

  // Last resort: let NZBDav fetch the URL itself via addurl. NZBDav uses its own
  // network stack and CANNOT honor our proxy (and would follow any manager
  // redirect to the real indexer directly) — so when a proxy is configured for
  // this indexer, refuse addurl (fail-closed) rather than leak.
  if (route.proxy) {
    throw new Error('[NZBDAV] Proxy configured for this indexer; refusing addurl fallback (Infinidysk would fetch the indexer directly, bypassing the proxy)');
  }

  console.log(`[NZBDAV] Queueing NZB via addurl for category=${category} (${jobLabelDisplay})`);

  const params = buildNzbdavApiParams('addurl', {
    name: downloadUrl,
    cat: category,
    nzbname: jobLabel || undefined,
    output: 'json'
  });

  const headers = {};
  if (NZBDAV_API_KEY) {
    headers['x-api-key'] = NZBDAV_API_KEY;
  }

  const response = await axios.get(`${NZBDAV_URL}/api`, {
    params,
    timeout: NZBDAV_API_TIMEOUT_MS,
    headers,
    validateStatus: (status) => status < 500
  });

  if (!response.data?.status) {
    const errorMessage = response.data?.error || `addurl returned status ${response.status}`;
    throw new Error(`[NZBDAV] Failed to queue NZB: ${errorMessage}`);
  }

  const nzoId = extractNzbdavQueueId(response.data);

  if (!nzoId) {
    throw new Error('[NZBDAV] addurl succeeded but no nzo_id returned');
  }

  console.log(`[NZBDAV] NZB queued with id ${nzoId}`);
  return { nzoId };
}

/**
 * Waits until a job is finished and returns its history entry.
 * @param {boolean} [options.isFinished] - The job was in the history before, so
 *   it is there now, maybe far down the list, or it has been removed.
 */
async function waitForNzbdavHistorySlot(nzoId, category, { isFinished = false } = {}) {
  ensureNzbdavConfigured();
  const deadline = Date.now() + NZBDAV_POLL_TIMEOUT_MS;

  while (Date.now() < deadline) {
    const params = buildNzbdavApiParams('history', {
      start: '0',
      limit: isFinished ? '1000' : '50',
      category
    });

    const headers = {};
    if (NZBDAV_API_KEY) {
      headers['x-api-key'] = NZBDAV_API_KEY;
    }

    const response = await axios.get(`${NZBDAV_URL}/api`, {
      params,
      timeout: NZBDAV_HISTORY_TIMEOUT_MS,
      headers,
      validateStatus: (status) => status < 500
    });

    if (!response.data?.status) {
      const errorMessage = response.data?.error || `history returned status ${response.status}`;
      throw new Error(`[NZBDAV] Failed to query history: ${errorMessage}`);
    }

    const history = response.data?.history || response.data?.History;
    const slots = history?.slots || history?.Slots || [];
    const slot = slots.find((entry) => {
      const entryId = entry?.nzo_id || entry?.nzoId || entry?.NzoId;
      return entryId === nzoId;
    });

    if (slot) {
      const status = (slot.status || slot.Status || '').toString().toLowerCase();
      if (status === 'completed') {
        console.log(`[NZBDAV] NZB ${nzoId} completed in ${category}`);
        return slot;
      }
      if (status === 'failed') {
        const failMessage = slot.fail_message || slot.failMessage || slot.FailMessage || 'Unknown Infinidysk error';
        const failureError = new Error(`[NZBDAV] NZB failed: ${failMessage}`);
        failureError.isNzbdavFailure = true;
        failureError.failureMessage = failMessage;
        failureError.nzoId = nzoId;
        failureError.category = category;
        throw failureError;
      }
    }
    if (isFinished) throw new Error(`[NZBDAV] NZB ${nzoId} is no longer in the history`);

    await sleep(NZBDAV_POLL_INTERVAL_MS);
  }

  throw new Error('[NZBDAV] Timeout while waiting for NZB to become streamable');
}

async function fetchCompletedNzbdavHistory(categories = [], limitOverride = null) {
  return fetchNzbdavHistoryByStatus(categories, 'completed', limitOverride);
}

async function fetchFailedNzbdavHistory(categories = [], limitOverride = null) {
  return fetchNzbdavHistoryByStatus(categories, 'failed', limitOverride);
}

async function fetchNzbdavHistoryByStatus(categories = [], statusFilter = 'completed', limitOverride = null) {
  ensureNzbdavConfigured();
  const categoryList = Array.isArray(categories) && categories.length > 0
    ? Array.from(new Set(categories.filter((value) => value !== undefined && value !== null && String(value).trim() !== '')))
    : [null];

  const effectiveLimit = Number.isFinite(limitOverride) && limitOverride > 0
    ? Math.floor(limitOverride)
    : NZBDAV_HISTORY_FETCH_LIMIT;

  const results = new Map();

  for (const category of categoryList) {
    try {
      const params = buildNzbdavApiParams('history', {
        start: '0',
        limit: String(effectiveLimit),
        category: category || undefined
      });

      const headers = {};
      if (NZBDAV_API_KEY) {
        headers['x-api-key'] = NZBDAV_API_KEY;
      }

      const response = await axios.get(`${NZBDAV_URL}/api`, {
        params,
        timeout: NZBDAV_HISTORY_TIMEOUT_MS,
        headers,
        validateStatus: (status) => status < 500
      });

      if (!response.data?.status) {
        const errorMessage = response.data?.error || `history returned status ${response.status}`;
        throw new Error(errorMessage);
      }

      const history = response.data?.history || response.data?.History;
      const slots = history?.slots || history?.Slots || [];

      for (const slot of slots) {
        const status = (slot?.status || slot?.Status || '').toString().toLowerCase();
        if (status !== statusFilter) {
          continue;
        }

        const jobName = slot?.job_name || slot?.JobName || slot?.name || slot?.Name || slot?.nzb_name || slot?.NzbName;
        const nzoId = slot?.nzo_id || slot?.nzoId || slot?.NzoId;
        if (!jobName || !nzoId) {
          continue;
        }

        const normalized = normalizeReleaseTitle(jobName);
        if (!normalized) {
          continue;
        }

        if (!results.has(normalized)) {
          results.set(normalized, {
            nzoId,
            jobName,
            category: slot?.category || slot?.Category || category || null,
            size: slot?.size || slot?.Size || null,
            failMessage: slot?.fail_message || slot?.failMessage || slot?.FailMessage || null,
            slot
          });
        }
      }
    } catch (error) {
      console.warn(`[NZBDAV] Failed to fetch ${statusFilter} history for category ${category || 'all'}: ${error.message}`);
    }
  }

  return results;
}

function buildNzbdavCacheKey(downloadUrl, category, requestedEpisode = null) {
  const keyParts = [downloadUrl, category];
  if (requestedEpisode && Number.isFinite(requestedEpisode.season) && Number.isFinite(requestedEpisode.episode)) {
    keyParts.push(`${requestedEpisode.season}x${requestedEpisode.episode}`);
  }
  return keyParts.join('|');
}

// WebDAV client getter (uses module-level webdavClientPromise declared at top)
async function getWebdavClient() {
  if (webdavClientPromise) return webdavClientPromise;

  webdavClientPromise = (async () => {
    const { createClient } = await import('webdav');

    const trimmedBase = NZBDAV_WEBDAV_URL.replace(/\/+$/, '');
    const rootSegment = (NZBDAV_WEBDAV_ROOT || '').replace(/^\/+/, '').replace(/\/+$/, '');
    const baseUrl = rootSegment ? `${trimmedBase}/${rootSegment}` : trimmedBase;

    const authOptions = {};
    if (NZBDAV_WEBDAV_USER && NZBDAV_WEBDAV_PASS) {
      authOptions.username = NZBDAV_WEBDAV_USER;
      authOptions.password = NZBDAV_WEBDAV_PASS;
    }

    return createClient(baseUrl, authOptions);
  })();

  return webdavClientPromise;
}

async function listWebdavDirectory(directory) {
  const client = await getWebdavClient();
  const normalizedPath = normalizeNzbdavPath(directory);
  const relativePath = normalizedPath === '/' ? '/' : normalizedPath.replace(/^\/+/, '');

  try {
    const entries = await client.getDirectoryContents(relativePath, { deep: false });
    return entries.map((entry) => ({
      name: entry?.basename ?? entry?.filename ?? '',
      isDirectory: entry?.type === 'directory',
      size: entry?.size ?? null,
      href: entry?.filename ?? entry?.href ?? null
    }));
  } catch (error) {
    throw new Error(`[NZBDAV] Failed to list ${relativePath}: ${error.message}`);
  }
}

async function findBestVideoFile({ category, jobName, requestedEpisode }) {
  const rootPath = normalizeNzbdavPath(`/content/${category}/${jobName}`);
  const queue = [{ path: rootPath, depth: 0 }];
  const visited = new Set();
  const videos = [];

  while (queue.length > 0) {
    const { path: currentPath, depth } = queue.shift();
    if (depth > NZBDAV_MAX_DIRECTORY_DEPTH) {
      continue;
    }
    if (visited.has(currentPath)) {
      continue;
    }
    visited.add(currentPath);

    let entries;
    try {
      entries = await listWebdavDirectory(currentPath);
    } catch (error) {
      console.error(`[NZBDAV] Failed to list ${currentPath}:`, error.message);
      continue;
    }

    for (const entry of entries) {
      const entryName = entry?.name || entry?.Name;
      const isDirectory = entry?.isDirectory ?? entry?.IsDirectory;
      const entrySize = Number(entry?.size ?? entry?.Size ?? 0);
      const nextPath = normalizeNzbdavPath(`${currentPath}/${entryName}`);

      if (isDirectory) {
        queue.push({ path: nextPath, depth: depth + 1 });
        continue;
      }

      if (!entryName || !isVideoFileName(entryName)) {
        continue;
      }

      videos.push({
        name: entryName,
        size: entrySize,
        absolutePath: nextPath,
        viewPath: nextPath.replace(/^\/+/, '')
      });
    }
  }

  const best = pickEpisodeFile(videos, requestedEpisode);
  if (!best && videos.length > 0) {
    const error = new Error(`[NZBDAV] None of the ${videos.length} videos in ${jobName} is the requested episode`);
    error.isNzbdavFailure = true;
    error.failureMessage = 'The requested episode is not in this release';
    throw error;
  }
  return best;
}

async function buildNzbdavStream({ downloadUrl, category, title, requestedEpisode, existingSlot = null, inlineCachedEntry = null, indexerId = null }) {
  let reuseError = null;
  const attempts = [];
  if (existingSlot?.nzoId) {
    attempts.push('reuse');
  }
  // Items of the catalog have no NZB address to add them from.
  if (!String(downloadUrl).startsWith('history:')) attempts.push('queue');

  for (const mode of attempts) {
    try {
      let slot = null;
      let nzoId = null;
      let slotCategory = category;
      let slotJobName = title;

      if (mode === 'reuse') {
        const reuseCategory = existingSlot?.category || category;
        slot = await waitForNzbdavHistorySlot(existingSlot.nzoId, reuseCategory, { isFinished: !existingSlot.mayBeQueued });
        nzoId = existingSlot.nzoId;
        slotCategory = slot?.category || slot?.Category || reuseCategory;
        slotJobName = slot?.job_name || slot?.JobName || slot?.name || slot?.Name || existingSlot?.jobName || title;
        console.log(`[NZBDAV] Reusing completed NZB ${slotJobName} (${nzoId})`);
      } else {
        const cachedNzbEntry = inlineCachedEntry || diskNzbCache.getFromDisk(downloadUrl);
        if (cachedNzbEntry) {
          console.log('[CACHE] Using verified NZB payload', { downloadUrl, source: inlineCachedEntry ? 'inline' : 'disk' });
        }
        const added = await addNzbToNzbdav({
          downloadUrl,
          cachedEntry: cachedNzbEntry,
          category,
          jobLabel: title,
          indexerId,
        });
        nzoId = added.nzoId;
        slot = await waitForNzbdavHistorySlot(nzoId, category);
        slotCategory = slot?.category || slot?.Category || category;
        slotJobName = slot?.job_name || slot?.JobName || slot?.name || slot?.Name || title;
      }

      if (!slotJobName) {
        throw new Error('[NZBDAV] Unable to determine job name from history');
      }

      const bestFile = await findBestVideoFile({
        category: slotCategory,
        jobName: slotJobName,
        requestedEpisode
      });

      if (!bestFile) {
        const noVideoError = new Error('[NZBDAV] No playable video files found after mounting NZB');
        noVideoError.code = 'NO_VIDEO_FILES';
        noVideoError.isNzbdavFailure = true;
        noVideoError.failureMessage = 'No playable video files found after mounting NZB';
        throw noVideoError;
      }

      console.log(`[NZBDAV] Selected file ${bestFile.viewPath} (${bestFile.size} bytes)`);

      return {
        nzoId,
        category: slotCategory,
        jobName: slotJobName,
        viewPath: bestFile.viewPath,
        size: bestFile.size,
        fileName: bestFile.name
      };
    } catch (error) {
      if (mode === 'reuse') {
        console.warn(`[NZBDAV] Reuse attempt failed for NZB ${existingSlot?.nzoId || 'unknown'}: ${error.message}`);
        // If the NZB itself is broken (article missing), don't re-queue the same NZB —
        // throw immediately so auto-advance can try a different NZB instead.
        if (error?.isNzbdavFailure) {
          error.downloadUrl = downloadUrl;
          error.category = category;
          error.title = title;
          throw error;
        }
        reuseError = error;
        continue;
      }
      if (error?.isNzbdavFailure) {
        error.downloadUrl = downloadUrl;
        error.category = category;
        error.title = title;
      }
      throw error;
    }
  }

  if (reuseError) {
    if (reuseError?.isNzbdavFailure) {
      reuseError.downloadUrl = downloadUrl;
      reuseError.category = category;
      reuseError.title = title;
    }
    throw reuseError;
  }

  const nzbdavError = new Error('[NZBDAV] Unable to prepare NZB stream');
  nzbdavError.downloadUrl = downloadUrl;
  nzbdavError.category = category;
  nzbdavError.title = title;
  throw nzbdavError;
}

async function streamFileResponse(req, res, absolutePath, emulateHead, logPrefix, existingStats = null) {
  const stats = existingStats || (await safeStat(absolutePath));
  if (!stats || !stats.isFile()) {
    return false;
  }

  const totalSize = stats.size;
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Last-Modified', stats.mtime.toUTCString());
  res.setHeader('Content-Type', 'application/octet-stream');

  if (emulateHead) {
    res.setHeader('Content-Length', totalSize);
    res.status(200).end();
    console.log(`[${logPrefix}] Served HEAD for ${absolutePath}`);
    return true;
  }

  let start = 0;
  let end = totalSize - 1;
  let statusCode = 200;

  const rangeHeader = req.headers.range;
  if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader)) {
    const [, rangeSpec] = rangeHeader.split('=');
    const [rangeStart, rangeEnd] = rangeSpec.split('-');

    if (rangeStart) {
      const parsedStart = Number.parseInt(rangeStart, 10);
      if (Number.isFinite(parsedStart) && parsedStart >= 0) {
        start = parsedStart;
      }
    }

    if (rangeEnd) {
      const parsedEnd = Number.parseInt(rangeEnd, 10);
      if (Number.isFinite(parsedEnd) && parsedEnd >= 0) {
        end = parsedEnd;
      }
    }

    if (!rangeEnd) {
      end = totalSize - 1;
    }

    if (start >= totalSize) {
      res.status(416).setHeader('Content-Range', `bytes */${totalSize}`);
      res.end();
      return true;
    }

    if (end >= totalSize || end < start) {
      end = totalSize - 1;
    }

    statusCode = 206;
  }

  const chunkSize = end - start + 1;
  const readStream = fs.createReadStream(absolutePath, {
    start,
    end,
    highWaterMark: STREAM_HIGH_WATER_MARK
  });

  if (statusCode === 206) {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
    res.setHeader('Content-Length', chunkSize);
    console.log(`[${logPrefix}] Serving partial bytes ${start}-${end} from ${absolutePath}`);
  } else {
    res.status(200);
    res.setHeader('Content-Length', totalSize);
    console.log(`[${logPrefix}] Serving full file from ${absolutePath}`);
  }

  try {
    await pipelineAsync(readStream, res);
  } catch (error) {
    if (error?.code === 'ERR_STREAM_PREMATURE_CLOSE' || error?.code === 'ERR_STREAM_UNABLE_TO_PIPE') {
      console.warn(`[${logPrefix}] Stream closed early for ${absolutePath}: ${error.message}`);
      return true;
    }
    console.error(`[${logPrefix}] Pipeline error for ${absolutePath}:`, error.message);
    throw error;
  }

  return true;
}

// HTTP header values must be Latin1. Error messages can contain non-Latin1
// characters (e.g. the em-dash in "…exhausted — no more options"), which makes
// res.setHeader throw ERR_INVALID_CHAR — and since these headers sit on the
// failure/recovery path, that would 500 the request instead of serving the
// fallback video. The X-NZBDav-Failure header is diagnostic only, so strip it
// to printable ASCII and cap the length; never let it break recovery.
function sanitizeHeaderValue(value) {
  return String(value == null ? '' : value).replace(/[^\x20-\x7E]/g, '-').slice(0, 256);
}

async function streamFailureVideo(req, res, failureError) {
  if (res.destroyed || res.writableEnded) {
    console.warn('[FAILURE STREAM] Response already closed, skipping failure video');
    return false;
  }
  const stats = await safeStat(FAILURE_VIDEO_PATH);
  if (!stats || !stats.isFile()) {
    console.error(`[FAILURE STREAM] Failure video not found at ${FAILURE_VIDEO_PATH}`);
    return false;
  }

  const emulateHead = (req.method || 'GET').toUpperCase() === 'HEAD';
  const failureMessage = failureError?.failureMessage || failureError?.message || 'Infinidysk download failed';

  if (!res.headersSent) {
    res.setHeader('X-NZBDav-Failure', sanitizeHeaderValue(failureMessage));
  }

  console.warn(`[FAILURE STREAM] Serving failure video due to NZBDav failure: ${failureMessage}`);
  return streamFileResponse(req, res, FAILURE_VIDEO_PATH, emulateHead, 'FAILURE STREAM', stats);
}

async function streamVideoTypeFailure(req, res, failureError) {
  if (res.destroyed || res.writableEnded) {
    console.warn('[NO VIDEO STREAM] Response already closed, skipping failure video');
    return false;
  }
  const stats = await safeStat(VIDEO_TYPE_FAILURE_PATH);
  if (!stats || !stats.isFile()) {
    console.error(`[NO VIDEO STREAM] Failure video not found at ${VIDEO_TYPE_FAILURE_PATH}`);
    return false;
  }

  const emulateHead = (req.method || 'GET').toUpperCase() === 'HEAD';
  const failureMessage = failureError?.failureMessage || failureError?.message || 'NZB did not contain a playable video file';

  if (!res.headersSent) {
    res.setHeader('X-NZBDav-Failure', sanitizeHeaderValue(failureMessage));
  }

  console.warn(`[NO VIDEO STREAM] Serving failure video (no playable files): ${failureMessage}`);
  return streamFileResponse(req, res, VIDEO_TYPE_FAILURE_PATH, emulateHead, 'NO VIDEO STREAM', stats);
}

function buildUpstreamError(status, filePath) {
  const isLoginProblem = status === 401 || status === 403;
  const error = new Error(isLoginProblem
    ? `Infinidysk refused access to its files (HTTP ${status}), check the WebDAV user and password`
    : `Infinidysk cannot serve ${filePath} (HTTP ${status})`);
  error.upstreamStatus = status;
  // The file is gone: the caller may play another one.
  if (status === 404) {
    error.isNzbdavFailure = true;
    error.failureMessage = 'File not found in Infinidysk';
  }
  return error;
}

async function proxyNzbdavStream(req, res, viewPath, fileNameHint = '') {
  // Stremio sends many rapid range requests per stream — raise listener limit
  // to avoid false MaxListenersExceededWarning on res during concurrent proxying
  if (typeof res.setMaxListeners === 'function') {
    const current = res.getMaxListeners?.() || 10;
    if (current < 20) res.setMaxListeners(20);
  }

  const originalMethod = (req.method || 'GET').toUpperCase();
  if (!NZBDAV_SUPPORTED_METHODS.has(originalMethod)) {
    res.status(405).send('Method Not Allowed');
    return;
  }

  const isHead = originalMethod === 'HEAD';
  const proxiedMethod = originalMethod;

  const normalizedPath = normalizeNzbdavPath(viewPath);
  const encodedPath = normalizedPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const webdavBase = NZBDAV_WEBDAV_URL.replace(/\/+$/, '');
  const targetUrl = `${webdavBase}${encodedPath}`;
  const headers = {};

  console.log(`[NZBDAV] Streaming ${normalizedPath} via WebDAV`);

  const coerceToString = (value) => {
    if (Array.isArray(value)) {
      return value.find((item) => typeof item === 'string' && item.trim().length > 0) || '';
    }
    return typeof value === 'string' ? value : '';
  };

  let derivedFileName = typeof fileNameHint === 'string' ? fileNameHint.trim() : '';
  if (!derivedFileName) {
    const segments = normalizedPath.split('/').filter(Boolean);
    if (segments.length > 0) {
      const lastSegment = segments[segments.length - 1];
      try {
        derivedFileName = decodeURIComponent(lastSegment);
      } catch (decodeError) {
        derivedFileName = lastSegment;
      }
    }
  }
  if (!derivedFileName) {
    derivedFileName = coerceToString(req.query?.title || '').trim();
  }
  if (!derivedFileName) {
    derivedFileName = 'stream';
  }

  const sanitizedFileName = derivedFileName.replace(/[\\/:*?"<>|]+/g, '_') || 'stream';

  if (req.headers.range) headers.Range = req.headers.range;
  if (req.headers['if-range']) headers['If-Range'] = req.headers['if-range'];
  if (req.headers.accept) headers.Accept = req.headers.accept;
  if (req.headers['accept-language']) headers['Accept-Language'] = req.headers['accept-language'];
  if (req.headers['accept-encoding']) headers['Accept-Encoding'] = req.headers['accept-encoding'];
  if (req.headers['user-agent']) headers['User-Agent'] = req.headers['user-agent'];
  if (!headers['Accept-Encoding']) headers['Accept-Encoding'] = 'identity';

  let totalFileSize = getCachedFileSize(targetUrl);
  if (NZBDAV_STREAM_PREFETCH_HEAD && !req.headers.range && !isHead && !totalFileSize) {
    const headConfig = {
      url: targetUrl,
      method: 'HEAD',
      headers: {
        'User-Agent': headers['User-Agent'] || `UsenetStreamer/${ADDON_VERSION}`
      },
      timeout: NZBDAV_STREAM_TIMEOUT_MS,
      validateStatus: (status) => status < 500,
      httpAgent: nzbdavHttpAgent,
      httpsAgent: nzbdavHttpsAgent
    };

    if (NZBDAV_WEBDAV_USER && NZBDAV_WEBDAV_PASS) {
      headConfig.auth = {
        username: NZBDAV_WEBDAV_USER,
        password: NZBDAV_WEBDAV_PASS
      };
    }

    try {
      const headResponse = await axios.request(headConfig);
      const headHeadersLower = Object.keys(headResponse.headers || {}).reduce((map, key) => {
        map[key.toLowerCase()] = headResponse.headers[key];
        return map;
      }, {});
      const headContentLength = headHeadersLower['content-length'];
      if (headContentLength && headResponse.status === 200) {
        totalFileSize = Number(headContentLength);
        setCachedFileSize(targetUrl, totalFileSize);
        console.log(`[NZBDAV] HEAD reported total size ${totalFileSize} bytes for ${normalizedPath}`);
      }
    } catch (headError) {
      console.warn('[NZBDAV] HEAD request failed; continuing without pre-fetched size:', headError.message);
    }
  }

  // For HEAD with cached size, respond immediately without upstream request
  if (isHead && totalFileSize) {
    const inferredMime = inferMimeType(sanitizedFileName);
    res.status(200);
    res.setHeader('Content-Type', inferredMime);
    res.setHeader('Content-Length', String(totalFileSize));
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Disposition', buildContentDisposition(sanitizedFileName));
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length,Content-Range,Content-Type,Accept-Ranges');
    res.setHeader('X-Total-Length', String(totalFileSize));
    console.log(`[NZBDAV] HEAD served from cache for ${normalizedPath} (${totalFileSize} bytes)`);
    res.end();
    return;
  }

  const requestConfig = {
    url: targetUrl,
    method: proxiedMethod,
    headers,
    responseType: isHead ? undefined : 'stream',
    timeout: isHead ? 30000 : NZBDAV_STREAM_TIMEOUT_MS,
    validateStatus: (status) => status < 500,
    httpAgent: nzbdavHttpAgent,
    httpsAgent: nzbdavHttpsAgent
  };

  if (NZBDAV_WEBDAV_USER && NZBDAV_WEBDAV_PASS) {
    requestConfig.auth = {
      username: NZBDAV_WEBDAV_USER,
      password: NZBDAV_WEBDAV_PASS
    };
  }

  console.log(`[NZBDAV] Proxying ${proxiedMethod} ${targetUrl}`);

  // Players drop requests all the time: stop asking Infinidysk as soon as they do.
  if (res.destroyed) return;
  const upstream = new AbortController();
  const abortUpstream = () => upstream.abort();
  res.once('close', abortUpstream);
  let nzbdavResponse;
  try {
    nzbdavResponse = await axios.request({ ...requestConfig, signal: upstream.signal });
  } catch (error) {
    if (upstream.signal.aborted) return;
    throw error;
  } finally {
    res.removeListener('close', abortUpstream);
  }

  let responseStatus = nzbdavResponse.status;
  if (responseStatus >= 300 && responseStatus !== 416) {
    nzbdavResponse.data?.destroy?.();
    throw buildUpstreamError(responseStatus, normalizedPath);
  }
  const responseHeadersLower = Object.keys(nzbdavResponse.headers || {}).reduce((map, key) => {
    map[key.toLowerCase()] = nzbdavResponse.headers[key];
    return map;
  }, {});

  const incomingContentRange = responseHeadersLower['content-range'];
  if (incomingContentRange && responseStatus === 200) {
    responseStatus = 206;
  }

  res.status(responseStatus);

  // Allowlist: only forward headers that are safe and needed for streaming.
  // This prevents upstream Server, X-Powered-By, Location, or other headers
  // from leaking internal infrastructure details to the client.
  const headerAllowlist = new Set([
    'content-type',
    'content-length',
    'content-range',
    'content-disposition',
    'accept-ranges',
    'etag',
    'last-modified',
    'cache-control',
    'date',
  ]);

  Object.entries(nzbdavResponse.headers || {}).forEach(([key, value]) => {
    const lowerKey = key.toLowerCase();
    if (!headerAllowlist.has(lowerKey)) {
      return;
    }
    if (value !== undefined) {
      res.setHeader(key, value);
    }
  });

  const incomingDisposition = nzbdavResponse.headers?.['content-disposition'];
  const hasFilenameInDisposition = typeof incomingDisposition === 'string' && /filename=/i.test(incomingDisposition);
  if (!hasFilenameInDisposition) {
    res.setHeader('Content-Disposition', buildContentDisposition(sanitizedFileName));
  }

  const inferredMime = inferMimeType(sanitizedFileName);
  if (!res.getHeader('Content-Type') || res.getHeader('Content-Type') === 'application/octet-stream') {
    res.setHeader('Content-Type', inferredMime);
  }

  const acceptRangesHeader = res.getHeader('Accept-Ranges');
  if (!acceptRangesHeader) {
    res.setHeader('Accept-Ranges', 'bytes');
  }

  const contentLengthHeader = res.getHeader('Content-Length');
  if (incomingContentRange) {
    const match = incomingContentRange.match(/bytes\s+(\d+)-(\d+)\s*\/\s*(\d+|\*)/i);
    if (match) {
      const start = Number(match[1]);
      const end = Number(match[2]);
      const totalSize = match[3] !== '*' ? Number(match[3]) : null;
      const chunkLength = Number.isFinite(start) && Number.isFinite(end) ? end - start + 1 : null;
      if (Number.isFinite(chunkLength) && chunkLength > 0) {
        res.setHeader('Content-Length', String(chunkLength));
      }
      if (Number.isFinite(totalSize)) {
        res.setHeader('X-Total-Length', String(totalSize));
        setCachedFileSize(targetUrl, totalSize);
      }
    }
  } else if (responseStatus !== 416 && (!contentLengthHeader || Number(contentLengthHeader) === 0) && Number.isFinite(totalFileSize)) {
    res.setHeader('Content-Length', String(totalFileSize));
  }

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length,Content-Range,Content-Type,Accept-Ranges');

  // Cache file size from upstream HEAD Content-Length
  if (isHead) {
    const headCL = responseStatus === 200 ? responseHeadersLower['content-length'] : null;
    if (headCL) setCachedFileSize(targetUrl, Number(headCL));
    res.end();
    return;
  }

  if (!nzbdavResponse.data || typeof nzbdavResponse.data.pipe !== 'function') {
    if (nzbdavResponse.data && typeof nzbdavResponse.data.destroy === 'function') {
      nzbdavResponse.data.destroy();
    }
    res.end();
    return;
  }

  try {
    await pipelineAsync(nzbdavResponse.data, res);
  } catch (error) {
    if (error?.code === 'ERR_STREAM_PREMATURE_CLOSE' || error?.code === 'ERR_STREAM_UNABLE_TO_PIPE') {
      console.warn(`[NZBDAV] Stream closed early by client (proxy): ${error.code}`);
      return;
    }
    throw error;
  }
}

module.exports = {
  ensureNzbdavConfigured,
  getNzbdavCategory,
  buildNzbdavApiParams,
  extractNzbdavQueueId,
  addNzbToNzbdav,
  waitForNzbdavHistorySlot,
  fetchCompletedNzbdavHistory,
  fetchFailedNzbdavHistory,
  buildNzbdavCacheKey,
  listWebdavDirectory,
  findBestVideoFile,
  buildNzbdavStream,
  streamFileResponse,
  streamFailureVideo,
  streamVideoTypeFailure,
  proxyNzbdavStream,
  getWebdavClient,
  reloadConfig,
};
