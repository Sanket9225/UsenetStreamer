require('./helpers');
const test = require('node:test');
const assert = require('node:assert');
const util = require('node:util');
const { redact, refreshSecrets, installLogRedaction } = require('../src/utils/logRedactor');

const KEY = 'abcdef0123456789abcdef0123456789';

test('masks keys in download links, whatever the parameter is called', () => {
  const cases = {
    [`https://idx.test/api?t=get&id=1&apikey=${KEY}`]: 'https://idx.test/api?t=get&id=1&apikey=***',
    [`https://idx.test/getnzb/9f.nzb&i=42&r=${KEY}`]: 'https://idx.test/getnzb/9f.nzb&i=42&r=***',
    [`https://api.tmdb.test/3/find?api_key=${KEY}&language=en`]: 'https://api.tmdb.test/3/find?api_key=***&language=en',
    [`https://x.test/go?u=https%3A%2F%2Fidx.test%2Fapi%3Ft%3Dget%26apikey%3D${KEY}%26id%3D5`]:
      'https://x.test/go?u=https%3A%2F%2Fidx.test%2Fapi%3Ft%3Dget%26apikey%3D***%26id%3D5',
    'socks5://me:hunter2@vpn.test:1080': 'socks5://***@vpn.test:1080',
  };
  Object.entries(cases).forEach(([input, expected]) => assert.strictEqual(redact(input), expected));
});

test('masks fields of printed objects and JSON', () => {
  assert.strictEqual(redact(`{ apikey: '${KEY}', limit: 5 }`), "{ apikey: '***', limit: 5 }");
  assert.strictEqual(redact('{"user":"me","password":"p\\"w","port":563}'), '{"user":"me","password":"***","port":563}');
  assert.strictEqual(redact(`{ 'X-Api-Key': '${KEY}' }`), "{ 'X-Api-Key': '***' }");
  assert.strictEqual(redact('Authorization: Basic dXNlcjpwYXNzd29yZA=='), 'Authorization: Basic ***');
});

test('masks the configured secrets wherever they appear', () => {
  refreshSecrets({
    NEWZNAB_API_KEY_07: 'Zx9-secret-key',
    ADDON_STREAM_TOKEN: 'tok_en-1234567890',
    NZB_TRIAGE_NNTP_PASS: 'p&ss w/rd!',
    EASYNEWS_USERNAME: 'someone@mail.test',
    ADDON_SHARED_SECRET: 'admin',
    NZB_TRIAGE_NNTP_USER: 'plainuser',
    NZB_PREFERRED_KEYWORDS: 'remux,atmos',
    NEWZNAB_API_KEY_08: 'ab',
  });
  assert.strictEqual(redact('GET /tok_en-1234567890/manifest.json'), 'GET /***/manifest.json');
  assert.strictEqual(redact('key Zx9-secret-key!'), 'key ***!');
  assert.strictEqual(redact('login p&ss w/rd! and p%26ss%20w%2Frd!'), 'login *** and ***');
  assert.strictEqual(redact('user someone@mail.test'), 'user ***');
  // A short secret is masked as a word, not inside other words.
  assert.strictEqual(redact('/admin/api administrator'), '/***/api administrator');
  assert.strictEqual(redact('plainuser remux ab'), 'plainuser remux ab');
});

test('a changed key is masked, and so is the old one', () => {
  refreshSecrets({ NEWZNAB_API_KEY_01: 'first-key-value' });
  refreshSecrets({ NEWZNAB_API_KEY_01: 'second-key-value' });
  assert.strictEqual(redact('first-key-value second-key-value'), '*** ***');
});

test('leaves ordinary log lines alone', () => {
  [
    '[NZB TRIAGE] Decision { status: \'verified\', blockers: [], indexerId: \'nzbgeek\' }',
    'Fetching https://idx.test/api?t=movie&imdbid=0111161&cat=2000',
    'Keyboard.Monkey.2024.1080p.PASS.r=5 token count: 3',
    "TMDB_API_KEY: '(32 chars)'",
    'http://localhost:7000/assets/icon.png user@host',
    '',
  ].forEach((line) => assert.strictEqual(redact(line), line));
});

test('console output is formatted as before, only masked', () => {
  const lines = [];
  const fake = Object.fromEntries(['log', 'info', 'debug', 'warn', 'error', 'trace']
    .map((name) => [name, (...args) => lines.push(util.format(...args))]));
  installLogRedaction(fake);
  fake.log('%s took %d ms', 'search', 12, { downloadUrl: `https://i.test/api?apikey=${KEY}` });
  fake.error('100% broken', new Error(`GET https://i.test/api?apikey=${KEY} failed`).message);
  const plain = util.format('%s took %d ms', 'search', 12, { downloadUrl: `https://i.test/api?apikey=${KEY}` });
  assert.strictEqual(lines[0], plain.replace(KEY, '***'));
  assert.strictEqual(lines[1], '100% broken GET https://i.test/api?apikey=*** failed');
});

test('stays fast on very long lines', () => {
  const line = `key ${'a'.repeat(200000)} apikey=${'b'.repeat(200000)} '${'\\'.repeat(100000)}`;
  const start = Date.now();
  redact(line);
  assert.ok(Date.now() - start < 1000);
});
