const crypto = require('crypto');

// Zero-width space sentinel — visually invisible, never a real env value.
const CREDENTIAL_MASK_SENTINEL = '​__MASKED_CREDENTIAL__​';

// The credentials of an indexer row carry a fingerprint of the value they hide.
// The rows are renumbered when one is removed or moved, so the field name alone
// would give an indexer the key of its neighbour.
const ROW_MASK_PATTERN = /^\u200b__MASKED_CREDENTIAL__:([0-9a-f]{16})\u200b$/;
const ROW_KEY_PATTERN = /^(NEWZNAB_(?:API_KEY|PROXY)_)\d+$/;

function fingerprint(value) {
  return crypto.createHmac('sha256', `mask:${process.env.ADDON_SHARED_SECRET || ''}`)
    .update(String(value)).digest('hex').slice(0, 16);
}

function maskFor(key, value) {
  if (!ROW_KEY_PATTERN.test(key)) return CREDENTIAL_MASK_SENTINEL;
  return `\u200b__MASKED_CREDENTIAL__:${fingerprint(value)}\u200b`;
}

function isMaskedValue(value) {
  return value === CREDENTIAL_MASK_SENTINEL || ROW_MASK_PATTERN.test(String(value ?? ''));
}

// The saved value behind a mask, or undefined when it is no longer saved.
function resolveMaskedValue(key, value) {
  const row = ROW_MASK_PATTERN.exec(String(value ?? ''));
  if (!row) return process.env[key] || '';
  const [, prefix] = ROW_KEY_PATTERN.exec(key) || [];
  if (!prefix) return undefined;
  const source = Object.keys(process.env).find((name) => name.startsWith(prefix)
    && ROW_KEY_PATTERN.test(name) && process.env[name] && fingerprint(process.env[name]) === row[1]);
  return source ? process.env[source] : undefined;
}

const SENSITIVE_KEYS = new Set([
  'INDEXER_MANAGER_API_KEY',
  'NZBDAV_API_KEY',
  'NZBDAV_WEBDAV_PASS',
  'NZB_TRIAGE_NNTP_PASS',
  'EASYNEWS_PASSWORD',
  'TMDB_API_KEY',
  'TVDB_API_KEY',
  'SPECIAL_PROVIDER_SECRET',
]);

const SENSITIVE_KEY_PATTERNS = [/^NEWZNAB_API_KEY_\d+$/];

// Indexer proxy URLs (manager + per-row). Unlike API keys these are masked
// CONDITIONALLY — only when the URL embeds credentials (user:pass@host) — so a
// plain proxy like socks5://gluetun:8388 stays visible/editable in the admin UI.
const PROXY_KEYS = new Set(['INDEXER_MANAGER_PROXY']);
const PROXY_KEY_PATTERNS = [/^NEWZNAB_PROXY_\d+$/];

function isProxyKey(key) {
  if (PROXY_KEYS.has(key)) return true;
  return PROXY_KEY_PATTERNS.some((rx) => rx.test(key));
}

// A proxy URL carries credentials when it has a userinfo segment before the host.
function proxyValueHasCredentials(value) {
  return /\/\/[^/@]+@/.test(String(value || ''));
}

function isSensitiveKey(key) {
  if (SENSITIVE_KEYS.has(key)) return true;
  return SENSITIVE_KEY_PATTERNS.some((rx) => rx.test(key));
}

function maskSensitiveValues(values) {
  const masked = { ...values };
  Object.keys(masked).forEach((key) => {
    if (!masked[key]) return;
    if (isProxyKey(key)) {
      // Only hide a proxy URL when it actually contains credentials.
      if (proxyValueHasCredentials(masked[key])) {
        masked[key] = maskFor(key, masked[key]);
      }
      return;
    }
    if (isSensitiveKey(key)) {
      masked[key] = maskFor(key, masked[key]);
    }
  });
  return masked;
}

function unsentinelValues(values) {
  if (!values || typeof values !== 'object') return values;
  const resolved = { ...values };
  Object.keys(resolved).forEach((key) => {
    if (isMaskedValue(resolved[key])) resolved[key] = resolveMaskedValue(key, resolved[key]) || '';
  });
  return resolved;
}

module.exports = {
  CREDENTIAL_MASK_SENTINEL,
  isMaskedValue,
  resolveMaskedValue,
  SENSITIVE_KEYS,
  SENSITIVE_KEY_PATTERNS,
  isSensitiveKey,
  isProxyKey,
  proxyValueHasCredentials,
  maskSensitiveValues,
  unsentinelValues,
};
