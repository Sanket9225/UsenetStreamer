const path = require('path');
const { LANGUAGE_FILTERS, LANGUAGE_SYNONYMS } = require('../services/metadata/releaseParser');

const SORT_MODE_OPTIONS = new Set(['quality_then_size', 'language_quality_size', 'custom_priority']);

const LANGUAGE_PREFERENCE_ALIASES = {
  en: 'English', 'en-us': 'English', 'en-gb': 'English', 'en-au': 'English',
  ta: 'Tamil', hi: 'Hindi', 'hi-in': 'Hindi', ml: 'Malayalam', kn: 'Kannada',
  te: 'Telugu', mr: 'Marathi', gu: 'Gujarati', pa: 'Punjabi', bn: 'Bengali',
  ne: 'Nepali', ur: 'Urdu', tl: 'Tagalog', fil: 'Filipino', ms: 'Malay',
  zh: 'Chinese', 'zh-cn': 'Chinese', 'zh-hans': 'Chinese', 'zh-hant': 'Taiwanese',
  'zh-tw': 'Taiwanese', ja: 'Japanese', ko: 'Korean', de: 'German', 'de-de': 'German',
  fr: 'French', it: 'Italian', es: 'Spanish', 'es-es': 'Spanish', 'es-419': 'Latino',
  'es-mx': 'Latino', 'es-ar': 'Latino', pt: 'Portuguese', 'pt-br': 'Portuguese',
  'pt-pt': 'Portuguese', ru: 'Russian', uk: 'Ukrainian', pl: 'Polish', cs: 'Czech',
  tr: 'Turkish', el: 'Greek', nl: 'Dutch', sv: 'Swedish', no: 'Norwegian',
  nb: 'Norwegian', nn: 'Norwegian', da: 'Danish', fi: 'Finnish', ro: 'Romanian',
  hu: 'Hungarian', th: 'Thai', id: 'Indonesian', vi: 'Vietnamese', ar: 'Arabic',
  he: 'Hebrew', iw: 'Hebrew', lt: 'Lithuanian', mn: 'Mongolian', hy: 'Armenian',
  ka: 'Georgian', 'la': 'Latino',
};

const LANGUAGE_ALIAS_MAP = (() => {
  const map = new Map();
  LANGUAGE_FILTERS.forEach((language) => {
    if (!language) return;
    map.set(language.toLowerCase(), language);
  });
  if (LANGUAGE_SYNONYMS) {
    Object.entries(LANGUAGE_SYNONYMS).forEach(([language, tokens]) => {
      if (!language || !Array.isArray(tokens)) return;
      tokens.forEach((token) => {
        if (!token) return;
        map.set(token.toLowerCase(), language);
      });
    });
  }
  Object.entries(LANGUAGE_PREFERENCE_ALIASES).forEach(([alias, language]) => {
    if (!language) return;
    map.set(alias.toLowerCase(), language);
  });
  return map;
})();

function decodeBase64Value(value) {
  if (!value) return '';
  try {
    return Buffer.from(value, 'base64').toString('utf8');
  } catch (error) {
    console.warn('[SPECIAL META] Failed to decode base64 value');
    return '';
  }
}

function stripTrailingSlashes(value) {
  if (!value) return '';
  let result = value;
  while (result.endsWith('/')) {
    result = result.slice(0, -1);
  }
  return result;
}

function toFiniteNumber(value, defaultValue = undefined) {
  if (value === undefined || value === null || value === '') return defaultValue;
  const num = Number(value);
  return Number.isFinite(num) ? num : defaultValue;
}

function toPositiveInt(value, defaultValue) {
  const parsed = toFiniteNumber(value, undefined);
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultValue;
  return Math.floor(parsed);
}

// How many extra articles a health check looks at. Each costs a request to the
// provider for every release, so there is a limit.
function toSampleCount(value, defaultValue) {
  const parsed = toFiniteNumber(value, null);
  if (parsed === null || parsed < 0) return defaultValue;
  return Math.min(50, Math.floor(parsed));
}

function toBoolean(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return defaultValue;
}

function parseCommaList(value) {
  if (typeof value !== 'string') return [];
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parsePathList(value) {
  if (typeof value !== 'string' || value.trim() === '') return [];
  return value
    .split(path.delimiter)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)
    .map((segment) => (path.isAbsolute(segment) ? segment : path.resolve(process.cwd(), segment)));
}

function normalizeSortMode(value, fallback = 'quality_then_size') {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (SORT_MODE_OPTIONS.has(normalized)) {
      return normalized;
    }
  }
  return fallback;
}

function resolvePreferredLanguages(value, fallback = []) {
  const fallbackList = Array.isArray(fallback)
    ? fallback.filter((entry) => typeof entry === 'string' && entry.trim().length > 0)
    : (fallback ? [fallback] : []);
  const tokens = [];
  if (Array.isArray(value)) {
    tokens.push(...value);
  } else if (typeof value === 'string') {
    tokens.push(...value.split(','));
  } else if (value !== undefined && value !== null) {
    tokens.push(String(value));
  }
  const resolved = [];
  const seen = new Set();
  tokens.forEach((token) => {
    const trimmed = token === undefined || token === null ? '' : String(token).trim();
    if (!trimmed) return;
    const normalized = trimmed.toLowerCase();
    let canonical = LANGUAGE_ALIAS_MAP.get(normalized);
    if (!canonical && normalized.includes('-')) {
      const short = normalized.split('-')[0];
      canonical = LANGUAGE_ALIAS_MAP.get(short);
    }
    if (!canonical) {
      canonical = trimmed;
    }
    const signature = canonical.toLowerCase();
    if (!seen.has(signature)) {
      seen.add(signature);
      resolved.push(canonical);
    }
  });
  if (resolved.length > 0) {
    return resolved;
  }
  return fallbackList.slice();
}

function resolvePreferredLanguage(value, fallback = '') {
  const list = resolvePreferredLanguages(value, fallback ? [fallback] : []);
  if (list.length > 0) {
    return list[0];
  }
  return fallback;
}

function resolveLanguageLabel(value) {
  if (value === undefined || value === null) return '';
  const raw = String(value).trim();
  if (!raw) return '';
  const normalized = raw.toLowerCase();
  const canonical = LANGUAGE_ALIAS_MAP.get(normalized)
    || LANGUAGE_ALIAS_MAP.get(normalized.split(/[-_]/)[0]);
  return canonical || raw;
}

function resolveLanguageLabels(values) {
  if (!Array.isArray(values)) return [];
  const labels = [];
  const seen = new Set();
  values.forEach((value) => {
    const label = resolveLanguageLabel(value);
    if (!label) return;
    const key = label.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    labels.push(label);
  });
  return labels;
}

function toSizeBytesFromGb(value) {
  const numeric = toFiniteNumber(value, null);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return numeric * 1024 * 1024 * 1024;
}

function toSizeBytesFromMb(value) {
  const numeric = toFiniteNumber(value, null);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return numeric * 1024 * 1024;
}

function collectConfigValues(keys) {
  const values = {};
  keys.forEach((key) => {
    values[key] = process.env[key] ?? '';
  });
  return values;
}

function computeManifestUrl() {
  const baseUrl = (process.env.ADDON_BASE_URL || '').trim();
  const streamToken = (process.env.ADDON_STREAM_TOKEN || '').trim();
  if (!baseUrl) return '';
  const normalizedBase = baseUrl.replace(/\/$/, '');
  const tokenSegment = streamToken ? `/${streamToken}` : '';
  return `${normalizedBase}${tokenSegment}/manifest.json`;
}

// Backward compat: derive sort order from legacy NZB_SORT_MODE when NZB_SORT_ORDER is not set
function deriveSortOrder(rawSortOrder, sortMode) {
  const explicit = (rawSortOrder || '').trim();
  if (explicit) return parseCommaList(explicit);
  switch (sortMode) {
    case 'language_quality_size': return ['language', 'resolution', 'size'];
    case 'quality_then_size':    return ['resolution', 'size', 'files'];
    default:                     return ['resolution', 'size', 'files'];
  }
}

module.exports = {
  decodeBase64Value,
  stripTrailingSlashes,
  toFiniteNumber,
  toPositiveInt,
  toSampleCount,
  toBoolean,
  parseCommaList,
  parsePathList,
  normalizeSortMode,
  resolvePreferredLanguages,
  resolvePreferredLanguage,
  resolveLanguageLabel,
  resolveLanguageLabels,
  toSizeBytesFromGb,
  toSizeBytesFromMb,
  collectConfigValues,
  computeManifestUrl,
  deriveSortOrder,
};
