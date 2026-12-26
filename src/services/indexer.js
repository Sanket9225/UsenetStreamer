// Indexer service - Prowlarr and NZBHydra integration
const axios = require('axios');
const { getPublishMetadataFromResult, areReleasesWithinDays } = require('../utils/publishInfo');
const { buildProxyAgents } = require('../utils/proxyAgent');
const { fetchIndexerResults } = require('./newznab');

// Configuration (runtime reloadable)
let INDEXER_MANAGER = 'prowlarr';
let INDEXER_MANAGER_URL = '';
let INDEXER_MANAGER_API_KEY = '';
let INDEXER_MANAGER_INDEXERS = '-1';
let INDEXER_MANAGER_CACHE_MINUTES = 10;
let INDEXER_MANAGER_BASE_URL = '';
// Single proxy for ALL indexer-manager traffic (search + .nzb grabs that come
// from the manager). Blank => direct. Per-indexer proxies live on Direct
// Newznab rows instead (NEWZNAB_PROXY_<NN>).
let INDEXER_MANAGER_PROXY = '';

const MANAGER_LIST_TTL_MS = 5 * 60 * 1000;
let managerIndexerList = null; // { promise, expiresAt }

function reloadConfig() {
  INDEXER_MANAGER = (process.env.INDEXER_MANAGER || 'prowlarr').trim().toLowerCase();
  INDEXER_MANAGER_URL = (process.env.INDEXER_MANAGER_URL || process.env.PROWLARR_URL || '').trim();
  INDEXER_MANAGER_API_KEY = (process.env.INDEXER_MANAGER_API_KEY || process.env.PROWLARR_API_KEY || '').trim();
  INDEXER_MANAGER_INDEXERS = (() => {
    const fallback = INDEXER_MANAGER === 'nzbhydra' ? '' : '-1';
    const raw = (process.env.INDEXER_MANAGER_INDEXERS || process.env.PROWLARR_INDEXER_IDS || '').trim();
    if (!raw) return fallback;
    const joined = raw
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0)
      .join(',');
    return joined || fallback;
  })();
  INDEXER_MANAGER_CACHE_MINUTES = (() => {
    const raw = Number(process.env.INDEXER_MANAGER_CACHE_MINUTES);
    return Number.isFinite(raw) && raw >= 0 ? raw : 10;
  })();
  INDEXER_MANAGER_BASE_URL = INDEXER_MANAGER_URL.replace(/\/+$/, '');
  INDEXER_MANAGER_PROXY = (process.env.INDEXER_MANAGER_PROXY || '').trim();
  managerIndexerList = null;
}

reloadConfig();

// Expose the manager proxy so the .nzb grab sites can fall back to it for
// manager-origin downloads (which don't map to a Direct Newznab slug).
function getManagerProxy() {
  return INDEXER_MANAGER_PROXY;
}
const PROWLARR_SEARCH_LIMIT = 1000;
const TRIAGE_DECISION_SHARING_WINDOW_DAYS = 14;

const isUsingProwlarr = () => INDEXER_MANAGER === 'prowlarr';
const isUsingNzbhydra = () => INDEXER_MANAGER === 'nzbhydra';

function ensureIndexerManagerConfigured() {
  if (INDEXER_MANAGER === 'none') {
    return;
  }
  if (!INDEXER_MANAGER_URL) {
    throw new Error('INDEXER_MANAGER_URL is not configured');
  }
  if (!INDEXER_MANAGER_API_KEY) {
    throw new Error('INDEXER_MANAGER_API_KEY is not configured');
  }
}

async function fetchManagerIndexers() {
  const request = {
    timeout: 5000,
    proxy: false,
    ...(buildProxyAgents(INDEXER_MANAGER_PROXY, INDEXER_MANAGER_BASE_URL) || {}),
  };
  if (isUsingNzbhydra()) {
    const { data } = await axios.post(`${INDEXER_MANAGER_BASE_URL}/api/stats/indexers`, { apikey: INDEXER_MANAGER_API_KEY }, {
      ...request, params: { apikey: INDEXER_MANAGER_API_KEY },
    });
    return data.filter((entry) => entry.state !== 'DISABLED_USER').map(({ indexer }) => ({ id: indexer, name: indexer }));
  }
  const { data } = await axios.get(`${INDEXER_MANAGER_BASE_URL}/api/v1/indexer`, {
    ...request, headers: { 'X-Api-Key': INDEXER_MANAGER_API_KEY },
  });
  return data
    .filter((entry) => entry.enable && entry.protocol === 'usenet')
    .map(({ id, name }) => ({ id: String(id), name: name.trim() }));
}

/**
 * The usenet indexers that are switched on in the manager. Rejects when it does
 * not answer, or not with a list.
 * @returns {Promise<{id: string, name: string}[]>} ids as INDEXER_MANAGER_INDEXERS takes them
 */
function listManagerIndexers() {
  if (INDEXER_MANAGER === 'none' || !INDEXER_MANAGER_BASE_URL) return Promise.resolve([]);
  if (!managerIndexerList || managerIndexerList.expiresAt < Date.now()) {
    const list = { promise: fetchManagerIndexers(), expiresAt: Date.now() + MANAGER_LIST_TTL_MS };
    list.promise.catch(() => { if (managerIndexerList === list) managerIndexerList = null; });
    managerIndexerList = list;
  }
  return managerIndexerList.promise;
}

// Prowlarr functions
function buildProwlarrIndexerIdList() {
  if (!INDEXER_MANAGER_INDEXERS) return null;
  if (INDEXER_MANAGER_INDEXERS === '-1') return ['-1'];
  const tokens = INDEXER_MANAGER_INDEXERS.split(',')
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  return tokens.length > 0 ? tokens : null;
}

// -1 stands for all usenet indexers.
function pickProwlarrIndexers(list, ids) {
  if (!ids || ids.includes('-1')) return list;
  return list.filter(({ id }) => ids.includes(id));
}

function buildProwlarrSearchParams(plan, indexerIds = null) {
  return {
    limit: String(PROWLARR_SEARCH_LIMIT),
    offset: '0',
    type: plan.type,
    query: plan.query,
    indexerIdsList: indexerIds || buildProwlarrIndexerIdList()
  };
}

/**
 * Asks every indexer through its own address in Prowlarr, the way Sonarr and
 * Radarr do. The results are those of Prowlarr's search page, which leaves out
 * some details, such as the languages.
 * @param {string[]|null} [indexerIds] - only these, instead of the configured ones
 * @returns {Promise<{results: object[], errors: string[]}>}
 */
async function executeProwlarrSearch(plan, indexerIds = null) {
  let list;
  try {
    list = await listManagerIndexers();
  } catch (error) {
    console.warn(`[PROWLARR] No list of indexers (${error.message}), using the search page`);
    return { results: await executeProwlarrPageSearch(plan, indexerIds), errors: [] };
  }
  let indexers = indexerIds ? pickProwlarrIndexers(list, indexerIds) : [];
  if (indexers.length === 0) indexers = pickProwlarrIndexers(list, buildProwlarrIndexerIdList());
  console.log('[PROWLARR] Searching', { query: plan.query, indexers: indexers.map(({ name }) => name) });

  const answers = await Promise.allSettled(indexers.map(({ id, name }) => fetchIndexerResults({
    displayName: name,
    dedupeKey: Number(id),
    baseUrl: `${INDEXER_MANAGER_BASE_URL}/${id}/api`,
    apiKey: INDEXER_MANAGER_API_KEY,
    proxy: INDEXER_MANAGER_PROXY,
  }, plan, { extraParams: { limit: PROWLARR_SEARCH_LIMIT, offset: 0 }, useGuidLink: false, timeoutMs: 60000 })));

  const failures = answers.map(({ reason }) => reason).filter(Boolean);
  // Nobody answered at all: Prowlarr itself is gone.
  if (failures.length > 0 && failures.length === answers.length && failures.every((error) => error.isAxiosError)) throw failures[0];
  return {
    results: answers.flatMap(({ value }) => (value ? value.items : [])).map(({ _sourceType, ...result }) => result),
    errors: answers.flatMap(({ reason }, index) => (reason ? [`${indexers[index].name}: ${reason.message}`] : [])),
  };
}

async function executeProwlarrPageSearch(plan, indexerIds = null) {
  const params = buildProwlarrSearchParams(plan, indexerIds);
  const urlSearchParams = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null) return;
    if (key === 'indexerIdsList' && Array.isArray(value)) {
      value.forEach((id) => {
        if (id !== undefined && id !== null && String(id).length > 0) {
          urlSearchParams.append('indexerIds', String(id));
        }
      });
    } else {
      urlSearchParams.append(key, String(value));
    }
  });
  const serializedParams = urlSearchParams.toString();
  const requestUrl = `${INDEXER_MANAGER_BASE_URL}/api/v1/search`;
  const fullUrl = serializedParams ? `${requestUrl}?${serializedParams}` : requestUrl;
  console.log('[PROWLARR] Requesting search', { url: fullUrl });
  const response = await axios.get(fullUrl, {
    headers: { 'X-Api-Key': INDEXER_MANAGER_API_KEY },
    timeout: 60000,
    proxy: false,
    ...(buildProxyAgents(INDEXER_MANAGER_PROXY, fullUrl) || {}),
  });
  return Array.isArray(response.data) ? response.data : [];
}

// NZBHydra functions
function mapHydraSearchType(planType) {
  if (planType === 'tvsearch' || planType === 'movie' || planType === 'search' || planType === 'book') {
    return planType;
  }
  return 'search';
}

function applyTokenToHydraParams(token, params) {
  const match = token.match(/^\{([^:]+):(.*)\}$/);
  if (!match) return;
  
  const key = match[1].trim().toLowerCase();
  const rawValue = match[2].trim();

  switch (key) {
    case 'imdbid': {
      const value = rawValue.replace(/^tt/i, '');
      if (value) params.imdbid = value;
      break;
    }
    case 'tmdbid':
      if (rawValue) params.tmdbid = rawValue;
      break;
    case 'tvdbid':
      if (rawValue) params.tvdbid = rawValue;
      break;
    case 'season':
      if (rawValue) params.season = rawValue;
      break;
    case 'episode':
      if (rawValue) params.ep = rawValue;
      break;
    default:
      break;
  }
}

function buildHydraSearchParams(plan, indexerNames = null) {
  const params = {
    apikey: INDEXER_MANAGER_API_KEY,
    t: mapHydraSearchType(plan.type),
    o: 'json'
  };

  const indexers = indexerNames ? indexerNames.join(',') : INDEXER_MANAGER_INDEXERS;
  if (indexers) {
    params.indexers = indexers;
  }

  if (INDEXER_MANAGER_CACHE_MINUTES > 0) {
    params.cachetime = String(INDEXER_MANAGER_CACHE_MINUTES);
  }

  if (Array.isArray(plan.tokens)) {
    plan.tokens.forEach((token) => applyTokenToHydraParams(token, params));
  }

  if (plan.rawQuery) {
    params.q = plan.rawQuery;
  } else if ((!plan.tokens || plan.tokens.length === 0) && plan.query) {
    params.q = plan.query;
  }

  return params;
}

function extractHydraAttrMap(item) {
  const attrMap = {};
  const attrSources = [];

  const collectSource = (source) => {
    if (!source) return;
    if (Array.isArray(source)) {
      source.forEach((entry) => attrSources.push(entry));
    } else {
      attrSources.push(source);
    }
  };

  collectSource(item.attr);
  collectSource(item.attrs);
  collectSource(item.attributes);
  collectSource(item['newznab:attr']);
  collectSource(item['newznab:attrs']);

  attrSources.forEach((attr) => {
    if (!attr) return;
    const entry = attr['@attributes'] || attr.attributes || attr.$ || attr;
    const rawName =
      entry.name ?? entry.Name ?? entry['@name'] ?? entry['@Name'] ??
      entry.key ?? entry.Key ?? entry['@key'] ?? entry['@Key'] ??
      entry.field ?? entry.Field ?? '';
    const name = rawName.toString().trim().toLowerCase();
    if (!name) return;
    const value =
      entry.value ?? entry.Value ?? entry['@value'] ?? entry['@Value'] ??
      entry.val ?? entry.Val ?? entry.content ?? entry.Content ??
      entry['#text'] ?? entry.text ?? entry['@text'];
    if (value !== undefined && value !== null) {
      attrMap[name] = value;
    }
  });

  return attrMap;
}

// NZBHydra (and the newznab spec) report failures as an <error code= description=/>
// body while STILL returning HTTP 200 — so a bad API key (code 100), suspended
// account (101) or insufficient privileges (102) look like a normal response and
// would otherwise be swallowed as "0 results". Detect that payload so callers can
// surface it. Returns { code, description } or null. Handles the JSON shape NZBHydra
// emits with o=json plus common parsed-XML variants.
function extractNewznabError(data) {
  if (!data || typeof data !== 'object') return null;
  // Shape 1: an <error code= description=/> wrapper (parsed-XML variants).
  let err = data.error ?? data.Error ?? data['newznab:error'] ?? null;
  // Shape 2: NZBHydra with o=json puts the error at the TOP LEVEL, e.g.
  //   { searchType: null, code: "100", description: "Wrong api key", ... }
  // Treat top-level code+description as an error ONLY when there is no result
  // payload (channel/rss/items), so a normal search response never false-matches.
  if (!err && data.code != null && data.description != null
      && !data.channel && !data.rss && !data.item) {
    err = data;
  }
  if (!err) return null;
  if (typeof err === 'string') return { code: null, description: err.trim() || 'Unknown error' };
  const attrs = err['@attributes'] || err.attributes || err.$ || err;
  const code = attrs.code ?? attrs.Code ?? attrs['@code'] ?? err.code ?? null;
  const description = attrs.description ?? attrs.Description ?? attrs['@description']
    ?? err.description ?? err['#text'] ?? null;
  if (code == null && !description) return null;
  return {
    code: code != null ? String(code).trim() : null,
    description: description ? String(description).trim() : 'Unknown error',
  };
}

function normalizeHydraResults(data) {
  if (!data) return [];

  const resolveItems = (payload) => {
    if (!payload) return [];
    if (Array.isArray(payload)) return payload;
    if (payload.item) return resolveItems(payload.item);
    return [payload];
  };

  const channel = data.channel || data.rss?.channel || data['rss']?.channel;
  const items = resolveItems(channel || data.item || []);
  const results = [];

  for (const item of items) {
    if (!item) continue;
    const title = item.title || item['title'] || null;

    let downloadUrl = null;
    const enclosure = item.enclosure || item['enclosure'];
    if (enclosure) {
      const enclosureObj = Array.isArray(enclosure) ? enclosure[0] : enclosure;
      downloadUrl = enclosureObj?.url || enclosureObj?.['@url'] || enclosureObj?.href || enclosureObj?.link;
    }
    if (!downloadUrl) {
      downloadUrl = item.link || item['link'];
    }
    if (!downloadUrl) {
      const guid = item.guid || item['guid'];
      if (typeof guid === 'string') {
        downloadUrl = guid;
      } else if (guid && typeof guid === 'object') {
        downloadUrl = guid._ || guid['#text'] || guid.url || guid.href;
      }
    }
    if (!downloadUrl) continue;

    const attrMap = extractHydraAttrMap(item);
    const resolveFirst = (...candidates) => {
      for (const candidate of candidates) {
        if (candidate === undefined || candidate === null) continue;
        if (Array.isArray(candidate)) {
          const inner = resolveFirst(...candidate);
          if (inner !== undefined && inner !== null) return inner;
          continue;
        }
        if (typeof candidate === 'string') {
          const trimmed = candidate.trim();
          if (!trimmed) continue;
          return trimmed;
        }
        return candidate;
      }
      return undefined;
    };

    const enclosureObj = Array.isArray(enclosure) ? enclosure?.[0] : enclosure;
    const enclosureLength = enclosureObj?.length || enclosureObj?.['@length'] || 
                           enclosureObj?.['$']?.length || enclosureObj?.['@attributes']?.length;

    const sizeValue = resolveFirst(
      attrMap.size, attrMap.filesize, attrMap['contentlength'],
      attrMap['content-length'], attrMap.length, attrMap.nzbsize,
      item.size, item.Size, enclosureLength
    );
    const parsedSize = sizeValue !== undefined ? Number.parseInt(String(sizeValue), 10) : NaN;
    
    const indexer = resolveFirst(
      attrMap.indexername, attrMap.indexer, attrMap['hydraindexername'], attrMap['hydraindexer'],
      item.hydraIndexerName, item.hydraindexername, item.hydraIndexer, item.hydraindexer,
      item.indexer, item.Indexer
    );
    const indexerId = resolveFirst(
      attrMap.indexerid, attrMap['hydraindexerid'],
      item.hydraIndexerId, item.hydraindexerid, indexer
    ) || 'nzbhydra';

    const guidRaw = item.guid || item['guid'];
    let guidValue = null;
    if (typeof guidRaw === 'string') {
      guidValue = guidRaw;
    } else if (guidRaw && typeof guidRaw === 'object') {
      guidValue = guidRaw._ || guidRaw['#text'] || guidRaw.url || guidRaw.href || null;
    }

    const publishDateCandidate = resolveFirst(
      item.pubDate, item.pubdate, item.PublishDate,
      attrMap.pubdate, attrMap['pub-date'], attrMap.publishdate, attrMap['publish-date'],
      attrMap.usenetdate, attrMap['usenet-date']
    );
    const filesCandidate = resolveFirst(
      item.files, item.filecount, item.fileCount,
      attrMap.files, attrMap.filecount, attrMap['file_count']
    );
    const grabsCandidate = resolveFirst(
      item.grabs,
      attrMap.grabs
    );
    const groupCandidate = resolveFirst(
      item.group, item.groups, item.usenetGroup,
      attrMap.group, attrMap.groups
    );
    const parsedFiles = filesCandidate !== undefined && filesCandidate !== null
      ? Number.parseInt(String(filesCandidate), 10)
      : NaN;
    const parsedGrabs = grabsCandidate !== undefined && grabsCandidate !== null
      ? Number.parseInt(String(grabsCandidate), 10)
      : NaN;
    const publishDateNumeric = publishDateCandidate !== undefined && publishDateCandidate !== null
      ? Number(publishDateCandidate)
      : NaN;
    const publishDateMs = Number.isFinite(publishDateNumeric)
      ? (publishDateNumeric >= 1e12 ? publishDateNumeric : publishDateNumeric * 1000)
      : undefined;

    results.push({
      title: title || downloadUrl,
      downloadUrl,
      guid: guidValue,
      size: Number.isFinite(parsedSize) ? parsedSize : undefined,
      files: Number.isFinite(parsedFiles) && parsedFiles > 0 ? parsedFiles : undefined,
      grabs: Number.isFinite(parsedGrabs) && parsedGrabs >= 0 ? parsedGrabs : undefined,
      group: groupCandidate || undefined,
      indexer,
      indexerId,
      publishDate: publishDateCandidate || undefined,
      publishDateMs,
      pubDate: publishDateCandidate || undefined,
      publish_date: attrMap.publishdate || undefined,
      age: resolveFirst(attrMap.age, attrMap.age_days, attrMap['age-days']),
      ageDays: resolveFirst(attrMap.age_days, attrMap['age-days']),
      ageHours: resolveFirst(attrMap.agehours, attrMap['age-hours']),
      ageMinutes: resolveFirst(attrMap.ageminutes, attrMap['age-minutes']),
    });
  }

  return results;
}

async function executeNzbhydraSearch(plan, indexerNames = null) {
  const params = buildHydraSearchParams(plan, indexerNames);
  const url = `${INDEXER_MANAGER_BASE_URL}/api`;
  const response = await axios.get(url, {
    params,
    timeout: 60000,
    proxy: false,
    ...(buildProxyAgents(INDEXER_MANAGER_PROXY, url) || {}),
  });
  // NZBHydra returns HTTP 200 with a newznab <error> body on failures (e.g. a
  // bad API key → code 100). Throw so the failure surfaces in the search log's
  // `errors` (manager: …) instead of silently looking like 0 results.
  const apiError = extractNewznabError(response.data);
  if (apiError) {
    const codePart = apiError.code ? ` (code ${apiError.code})` : '';
    throw new Error(`NZBHydra: ${apiError.description}${codePart}`);
  }
  return normalizeHydraResults(response.data);
}

/**
 * Main execution function
 * @param {string[]|null} [indexerIds] - ids from listManagerIndexers, instead of the configured ones
 * @returns {Promise<{results: object[], errors: string[]}>}
 */
async function executeIndexerPlan(plan, indexerIds = null) {
  if (INDEXER_MANAGER === 'none') return { results: [], errors: [] };
  if (isUsingNzbhydra()) return { results: await executeNzbhydraSearch(plan, indexerIds), errors: [] };
  return executeProwlarrSearch(plan, indexerIds);
}

// Result annotation
function annotateIndexerResult(result) {
  const publishMeta = getPublishMetadataFromResult(result);
  const ageDays = publishMeta.ageDays ?? (Number.isFinite(result.age) ? Number(result.age) : null);
  const publishDateMs = publishMeta.publishDateMs ?? result.publishDateMs ?? null;
  const publishDateIso = publishMeta.publishDateIso || result.publishDateIso || 
                        result.publishDate || result.publish_date || null;
  const resolvedAge = Number.isFinite(result.age) ? Number(result.age) :
                     (ageDays !== null ? Math.round(ageDays) : undefined);

  return {
    ...result,
    publishDateMs,
    publishDateIso,
    ageDays,
    age: resolvedAge,
  };
}

function canShareDecision(decisionPublishDateMs, candidatePublishDateMs) {
  if (!TRIAGE_DECISION_SHARING_WINDOW_DAYS || TRIAGE_DECISION_SHARING_WINDOW_DAYS <= 0) {
    return true;
  }
  if (!decisionPublishDateMs || !candidatePublishDateMs) {
    return true;
  }
  return areReleasesWithinDays(
    decisionPublishDateMs,
    candidatePublishDateMs,
    TRIAGE_DECISION_SHARING_WINDOW_DAYS,
  );
}

module.exports = {
  ensureIndexerManagerConfigured,
  executeIndexerPlan,
  listManagerIndexers,
  annotateIndexerResult,
  canShareDecision,
  isUsingProwlarr,
  isUsingNzbhydra,
  // Export for testing/direct use
  executeProwlarrSearch,
  executeNzbhydraSearch,
  extractNewznabError,
  buildProwlarrSearchParams,
  buildHydraSearchParams,
  getManagerProxy,
  reloadConfig,
};
