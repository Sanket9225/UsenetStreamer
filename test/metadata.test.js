const { withEnv } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const axios = require('axios');
const { annotateNzbResult } = require('../src/utils/helpers');

const GB = 1e9;
const TMDB_ENV = { TMDB_ENABLED: 'true', TMDB_API_KEY: 'test-key', TMDB_SEARCH_MODE: 'english_only' };

// A TMDb whose show has no runtime of its own, as nearly all of them.
function fakeTmdb(t, { blockedHost = null, details = {} } = {}) {
  const requests = [];
  t.mock.method(axios, 'get', async (url) => {
    const { host, pathname } = new URL(url);
    requests.push(`${host}${pathname}`);
    if (host === blockedHost) throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const reply = (data) => ({ status: 200, data });
    if (pathname.startsWith('/3/find/')) {
      return reply({ tv_results: [{ id: 7, name: 'Mock Show', original_name: 'Mock Show', original_language: 'en', first_air_date: '2020-01-01' }], movie_results: [] });
    }
    if (pathname === '/3/tv/7/season/2') {
      return reply({ episodes: [{ episode_number: 1, runtime: 60 }, { episode_number: 2, runtime: 40 }, { episode_number: 3, runtime: null }, { episode_number: 4, runtime: 50 }] });
    }
    if (pathname === '/3/tv/7' && details) return reply({ id: 7, name: 'Mock Show', original_name: 'Mock Show', original_language: 'en', first_air_date: '2020-01-01', episode_run_time: [], ...details });
    return { status: 404, data: null };
  });
  const tmdb = require('../src/services/tmdb');
  tmdb.reloadConfig();
  tmdb.clearCache();
  return { tmdb, requests };
}

const lookup = (tmdb, season, episode) => tmdb.getMetadataAndTitles({
  imdbId: 'tt7', type: 'series', requestedEpisode: { season, episode },
});

test('episodes get their own runtime, or the median of the season', (t) => withEnv(TMDB_ENV, async () => {
  const { tmdb } = fakeTmdb(t);
  const first = await lookup(tmdb, 2, 1);
  assert.strictEqual(first.runtimeMinutes, 60);
  assert.strictEqual(first.seasonRuntimeMinutes, 150);
  assert.strictEqual((await lookup(tmdb, 2, 3)).runtimeMinutes, 50);
  // A season TMDb does not know must not break the lookup.
  const unknown = await lookup(tmdb, 9, 1);
  assert.strictEqual(unknown.runtimeMinutes, null);
  assert.strictEqual(unknown.originalTitle, 'Mock Show');
}));

test('one answer of TMDb has the titles in all languages', async (t) => {
  const find = async (mode, languages, details) => withEnv({ ...TMDB_ENV, TMDB_SEARCH_MODE: mode, TMDB_SEARCH_LANGUAGES: languages }, async () => {
    const { tmdb, requests } = fakeTmdb(t, { details });
    const { titles } = await lookup(tmdb, 2, 1);
    t.mock.restoreAll();
    return [titles.map(({ language, asciiTitle }) => `${language} ${asciiTitle}`), requests.filter((url) => url.endsWith('/tv/7')).length];
  });
  const translation = (locale, name) => ({ iso_639_1: locale.slice(0, 2), iso_3166_1: locale.slice(3), data: { name } });
  const details = { translations: { translations: [translation('de-DE', 'Größe'), translation('fr-FR', 'Été'), translation('en-US', '')] } };
  assert.deepStrictEqual(await find('english_and_regional', 'de-DE,fr-FR', details), [['en-US Mock Show', 'de-DE Groesse', 'de-DE Grosse', 'fr-FR Ete'], 1]);
  // Nothing in Danish: the original title stands in, and is not listed twice.
  assert.deepStrictEqual(await find('english_only', 'da-DK', details), [['en-US Mock Show'], 1]);
  // Without that answer the search still has the title that came with the ID.
  assert.deepStrictEqual((await find('english_only', 'de-DE', null))[0], ['en-US Mock Show']);
});

test('a TMDb address that cuts connections is left for the other one', (t) => withEnv(TMDB_ENV, async () => {
  const { tmdb, requests } = fakeTmdb(t, { blockedHost: 'api.themoviedb.org' });
  assert.strictEqual((await lookup(tmdb, 2, 1)).runtimeMinutes, 60);
  assert.strictEqual(requests.filter((url) => url.startsWith('api.themoviedb.org')).length, 1);
}));

test('bitrate counts the episodes that a release contains', () => {
  const context = { isSeries: true, runtimeMinutes: 50, seasonRuntimeMinutes: 500 };
  const mbps = (title, size, ctx = context) => {
    const { bitrate } = annotateNzbResult({ title, size: size * GB }, 0, ctx);
    return bitrate ? Math.round(bitrate / 1e5) / 10 : null;
  };
  assert.strictEqual(mbps('Mock.Show.S02E01.1080p.WEB.H264-GRP', 3), 8);
  assert.strictEqual(mbps('Mock.Show.S02E01E02.1080p.WEB.H264-GRP', 6), 8);
  assert.strictEqual(mbps('Mock.Show.S02.1080p.WEB.H264-GRP', 30), 8);
  assert.strictEqual(mbps('Mock.Show.S01-S03.1080p.WEB.H264-GRP', 90), null);
  assert.strictEqual(mbps('Mock.Show.S02.1080p.WEB.H264-GRP', 30, { isSeries: true, runtimeMinutes: 50 }), null);
  assert.strictEqual(mbps('Mock.Movie.2024.1080p.WEB.H264-GRP', 6, { runtimeMinutes: 100 }), 8);
  assert.strictEqual(mbps('Mock.Show.S02E01.1080p.WEB.H264-GRP', 3, {}), null);
});

// Its files live inside the app folder, so the test keeps them in memory.
function fakeDisk(t) {
  const files = new Map();
  const missing = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const read = (file) => { if (!files.has(file)) throw missing(); return files.get(file); };
  t.mock.method(fs, 'existsSync', (file) => files.has(file));
  t.mock.method(fs.promises, 'mkdir', async () => {});
  t.mock.method(fs.promises, 'stat', async (file) => { read(file); return { mtimeMs: Date.now() }; });
  t.mock.method(fs.promises, 'readFile', async (file) => read(file).toString());
  t.mock.method(fs.promises, 'writeFile', async (file, data) => { files.set(file, data); });
  t.mock.method(fs.promises, 'rename', async (from, to) => { files.set(to, read(from)); files.delete(from); });
  return files;
}

test('the anime database tries again after a failed download', async (t) => {
  const files = fakeDisk(t);
  let now = 1e12;
  t.mock.method(Date, 'now', () => now);
  let online = false;
  const downloads = t.mock.method(axios, 'get', async (url) => {
    if (!online) throw new Error('offline');
    const data = /manami|anime-offline/i.test(url) ? { data: [] } : /imdb/i.test(url) ? {} : [];
    return { data: Buffer.from(JSON.stringify(data)) };
  });
  const anime = require('../src/services/animeDatabase');
  await assert.rejects(anime.ensureInitialized(), /offline/);
  const attempts = downloads.mock.callCount();
  await assert.rejects(anime.ensureInitialized(), /retrying soon/);
  assert.strictEqual(downloads.mock.callCount(), attempts);

  online = true;
  now += 61 * 1000;
  await anime.ensureInitialized();
  assert.strictEqual(files.size, 3);
  assert.ok(![...files.keys()].some((file) => file.endsWith('.tmp')));
});
