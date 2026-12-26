// Keeps credentials out of the logs.
//
// Users paste their logs into public issues and chats, and indexer download
// links carry the API key in the URL. Every console call goes through
// redact(), so no call site has to remember to mask anything.

const util = require('util');

const MASK = '***';

const SECRET_ENV_NAME = /(?:^|_)(?:API_?KEY|ENCRYPTION_KEY|PASS|PASSWORD|TOKEN|SECRET)(?:_\d+)?$/i;
const USER_ENV_NAME = /(?:^|_)(?:USER|USERNAME)(?:_\d+)?$/i;

// Shorter values are left to the URL and field rules below: replacing a
// 3-letter password everywhere would garble unrelated words.
const MIN_SECRET_LENGTH = 4;
// From this length a value is unique enough to replace wherever it appears.
const FREE_MATCH_LENGTH = 8;

// Secrets seen since startup. Rotated ones stay: old links can still be logged.
const knownSecrets = new Set();
let secretRegex = null;

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function buildSecretRegex() {
  const patterns = [];
  // Longest first, so a secret that contains another one is masked whole.
  [...knownSecrets].sort((a, b) => b.length - a.length).forEach((secret) => {
    const forms = new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)]);
    forms.forEach((form) => {
      const escaped = escapeRegex(form);
      patterns.push(form.length >= FREE_MATCH_LENGTH
        ? escaped
        : `(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`);
    });
  });
  secretRegex = patterns.length > 0 ? new RegExp(patterns.join('|'), 'g') : null;
}

// Collects the secret values from the environment. Call it again after the
// settings change.
function refreshSecrets(env = process.env) {
  const before = knownSecrets.size;
  Object.keys(env).forEach((name) => {
    const value = String(env[name] ?? '').trim();
    if (value.length < MIN_SECRET_LENGTH) return;
    const isSecret = SECRET_ENV_NAME.test(name)
      // Usernames are often an email address.
      || (USER_ENV_NAME.test(name) && value.includes('@'));
    if (isSecret) knownSecrets.add(value);
  });
  if (knownSecrets.size !== before) buildSecretRegex();
}

const SECRET_PARAM = 'api[_-]?key|apikey|passkey|password|passwd|pass|token|secret|auth|key|r';
// ?apikey=…, &r=… (Newznab "getnzb" links), also inside a percent-encoded URL.
const URL_PARAM = new RegExp(`((?:[?&]|%3F|%26)(?:${SECRET_PARAM})(?:=|%3D))((?:(?!%26|%23)[^&\\s"'<>#\\\\])+)`, 'gi');
// scheme://user:pass@host
const URL_USERINFO = /(\b[a-z][a-z0-9+.-]{0,15}:\/\/)([^\s/@"'<>]{1,500})@/gi;
// apikey: '…', "password":"…", as printed for objects and JSON.
const QUOTED_FIELD = /((?<![a-z0-9_-])(?:[a-z0-9_-]{0,40}(?:api[_-]?key|password|passwd|passkey|secret|token)|pass|authorization|cookie)["']?\s{0,5}:\s{0,5})(["'`])((?:(?!\2)[^\\\n]|\\.)+)\2/gi;
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9+/_=.-]{8,}/g;

// The patterns above are bounded on purpose: log lines can be megabytes long.

// Cheap test that lets ordinary lines skip the context rules.
const MAY_HOLD_SECRET = /key|pass|token|secret|auth|cookie|bearer|basic|:\/\/|[?&]r=|%26r%3D/i;

function redact(text) {
  if (typeof text !== 'string' || text.length === 0) return text;
  let out = secretRegex ? text.replace(secretRegex, MASK) : text;
  if (!MAY_HOLD_SECRET.test(out)) return out;
  out = out
    .replace(URL_PARAM, (_, name) => `${name}${MASK}`)
    .replace(URL_USERINFO, (_, scheme) => `${scheme}${MASK}@`)
    // "(32 chars)" and "(not set)" are hints we print ourselves, not values.
    .replace(QUOTED_FIELD, (match, name, quote, value) => (
      /^\(.*\)$/.test(value) ? match : `${name}${quote}${MASK}${quote}`))
    .replace(AUTH_SCHEME, (_, scheme) => `${scheme} ${MASK}`);
  return out;
}

let installed = false;

// Routes console output through redact(). Formats like console does itself, so
// the log text is unchanged apart from the masked values.
function installLogRedaction(target = console) {
  if (target === console) {
    if (installed) return;
    installed = true;
  }
  refreshSecrets();
  const wrap = (method, stream) => {
    const original = target[method].bind(target);
    target[method] = (...args) => {
      let line;
      try {
        line = redact(util.formatWithOptions({ colors: Boolean(stream?.isTTY) }, ...args));
      } catch (_) {
        // Never print the raw arguments: they may hold the secret.
        line = '[LOG] A log line could not be formatted';
      }
      original('%s', line);
    };
  };
  ['log', 'info', 'debug'].forEach((method) => wrap(method, process.stdout));
  ['warn', 'error', 'trace'].forEach((method) => wrap(method, process.stderr));
}

module.exports = { installLogRedaction, refreshSecrets, redact, MASK };
