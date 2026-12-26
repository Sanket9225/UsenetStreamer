const { withEnv } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert');
const cache = require('../src/cache');
const autoAdvanceQueue = require('../src/services/autoAdvanceQueue');
const { buildConfigFromLegacy } = require('../src/services/sort/legacyConfigAdapter');
const { sortStreams } = require('../src/services/sort/sortEngine');
const { filterStreams } = require('../src/services/sort/filter');
const { annotateNzbResult, buildStreamCacheKey } = require('../src/utils/helpers');
const { dedupeResultsByTitle } = require('../src/utils/resultUtils');
const { parseRequestedEpisode, isOtherEpisode, pickEpisodeFile } = require('../src/utils/parsers');
const { toSampleCount } = require('../src/utils/config');
const { listSearchSources, selectSearchSources } = require('../src/services/searchSources');
const createCatalogHandler = require('../src/routes/catalog');

test('sorting by date puts new releases first and unknown dates last', () => {
  const day = 24 * 60 * 60 * 1000;
  const releases = [
    { title: 'old', publishDateMs: Date.now() - 900 * day },
    { title: 'unknown' },
    { title: 'new', publishDateMs: Date.now() - day },
    { title: 'middle', publishDateMs: Date.now() - 30 * day },
  ];
  const order = (sortOrder) => {
    const config = buildConfigFromLegacy({ NZB_SORT_ORDER: sortOrder });
    return sortStreams([...releases], config, { type: 'movie' }).map(({ title }) => title);
  };
  assert.deepStrictEqual(order('date'), ['new', 'middle', 'old', 'unknown']);
  assert.deepStrictEqual(order('date:asc'), ['new', 'middle', 'old', 'unknown']);
  assert.deepStrictEqual(order('date:desc'), ['old', 'middle', 'new', 'unknown']);
});

test('saving a profile drops its results and nobody else\'s', () => {
  const keys = ['tv', 'phone', null].map((profileName) => buildStreamCacheKey({ type: 'movie', id: 'tt1', profileName }));
  keys.forEach((key) => cache.setStreamCacheEntry(key, { streams: [1] }, {}));
  cache.clearStreamCacheForProfile('tv');
  assert.deepStrictEqual(keys.map((key) => Boolean(cache.getStreamCacheEntry(key))), [false, true, true]);
  keys.forEach((key) => cache.setStreamCacheEntry(key, { streams: [1] }, {}));
  assert.strictEqual(cache.getStreamCacheStats().entries, 3);

  const options = { queueToNzbdav: async () => ({}), getCachedEntry: () => null };
  ['movie:tt1:tv', 'movie:tt1:phone', 'movie:tt1'].forEach((key) => autoAdvanceQueue.createSession(key, [], options));
  autoAdvanceQueue.closeProfileSessions('tv');
  assert.strictEqual(autoAdvanceQueue.getSession('movie:tt1:tv'), null);
  assert.ok(autoAdvanceQueue.getSession('movie:tt1:phone'));
  assert.ok(autoAdvanceQueue.getSession('movie:tt1'));
  autoAdvanceQueue.closeAllSessions('test');
});

const RELEASE = 'Mock.Movie.2024.1080p.WEB.H264-GRP';

test('languages come from the indexer when the name has none', () => {
  const describe = (title, indexerLanguages, originalLanguage = 'en') => {
    const { languages, inferredLanguages } = annotateNzbResult({ title, indexerLanguages }, 0, { originalLanguage });
    return [languages.join(), inferredLanguages.join()];
  };
  assert.deepStrictEqual(describe(RELEASE, ['English', 'French']), ['en,fr', 'Dual Audio,Original']);
  assert.deepStrictEqual(describe(RELEASE, ['Tegulu', 'Deutsch', 'Hindi', 'Klingon', 'Hindi']), ['te,de,hi', 'Multi']);
  assert.deepStrictEqual(describe('Mock.Movie.2024.MULTi.1080p.WEB.H264-GRP', ['English', 'French']), ['en,fr', 'Multi,Dubbed,Original']);
  // French groups write VFi as often as VFI.
  ['VFi', 'VFI', 'VFF'].forEach((tag) => assert.strictEqual(describe(`Mock.Movie.2024.MULTi.${tag}.1080p.WEB.H264-GRP`)[0], 'fr'));
  // The name has the last word.
  assert.deepStrictEqual(describe('Mock.Movie.2024.GERMAN.1080p.WEB.H264-GRP', ['English', 'French']), ['de', '']);
  // English alone only says something about a title from elsewhere.
  assert.deepStrictEqual(describe(RELEASE, ['English']), ['', 'Unknown']);
  assert.deepStrictEqual(describe(RELEASE, ['English'], null), ['', 'Unknown']);
  assert.deepStrictEqual(describe(RELEASE, ['English'], 'ko'), ['en', '']);
  assert.deepStrictEqual(describe(RELEASE, undefined), ['', 'Unknown']);
});

test('languages from the indexer only exclude a release when none is left', () => {
  const isKept = (excluded, title, indexerLanguages) => {
    const stream = annotateNzbResult({ title, indexerLanguages }, 0, { originalLanguage: 'en' });
    return filterStreams([stream], { excluded: { languages: excluded } }).length === 1;
  };
  assert.ok(isKept(['French'], RELEASE, ['English', 'French']));
  assert.ok(isKept(['Multi', 'Dual Audio'], RELEASE, ['English', 'French']));
  assert.ok(!isKept(['French'], RELEASE, ['French']));
  assert.ok(!isKept(['French', 'English'], RELEASE, ['English', 'French']));
  // What the name says keeps counting on its own.
  assert.ok(!isKept(['Multi'], 'Mock.Movie.2024.MULTi.1080p.WEB.H264-GRP', ['English', 'French']));
  assert.ok(!isKept(['French'], 'Mock.Movie.2024.FRENCH.1080p.WEB.H264-GRP', ['English', 'French']));
});

test('duplicates keep the languages that one of the indexers lists', () => {
  const from = (indexer, extra) => ({ title: RELEASE, indexer, downloadUrl: indexer, ...extra });
  for (const results of [
    [from('a', { files: 9, indexerLanguages: ['French'] }), from('b', { files: 1 })],
    [from('b', { files: 1 }), from('a', { files: 9, indexerLanguages: ['French'] })],
  ]) {
    const [kept, ...rest] = dedupeResultsByTitle(results, new Set(), 'strict');
    assert.deepStrictEqual([kept.indexer, kept.indexerLanguages, rest.length], ['b', ['French'], 0]);
  }
});

test('a profile searches only the indexers it names', () => {
  const indexers = [{ dedupeKey: 'geek', displayName: 'Geek' }, { dedupeKey: 'espa-a', displayName: 'España' }];
  const active = { indexers, manager: true, easynews: true };
  const pick = (selection, from = active) => {
    const picked = selectSearchSources(selection, from);
    return [picked.indexers.map(({ dedupeKey }) => dedupeKey).join(), picked.manager && (picked.managerIndexers || 'all'), picked.easynews];
  };
  assert.deepStrictEqual(pick('espa-a'), ['espa-a', false, false]);
  assert.deepStrictEqual(pick(' geek, easynews '), ['geek', false, true]);
  assert.deepStrictEqual(pick('manager:3,manager:14,gone'), ['', ['3', '14'], false]);
  assert.deepStrictEqual(pick('manager'), ['', 'all', false]);
  const all = ['geek,espa-a', 'all', true];
  assert.deepStrictEqual(pick(undefined), all);
  assert.deepStrictEqual(pick('gone'), all); // the only one was renamed or removed
  assert.deepStrictEqual(pick('manager:3', { ...active, manager: false }), ['geek,espa-a', false, true]);

  const names = (managerName, managerIndexers) => listSearchSources({ ...active, managerName, managerIndexers }).map(({ id, name }) => `${id}=${name}`);
  assert.deepStrictEqual(names('Prowlarr', [{ id: '3', name: 'Slug' }]), ['geek=Geek', 'espa-a=España', 'manager:3=Slug (Prowlarr)', 'easynews=Easynews']);
  assert.deepStrictEqual(names('NZBHydra', []), ['geek=Geek', 'espa-a=España', 'manager=NZBHydra', 'easynews=Easynews']);
  assert.deepStrictEqual(names('', []), ['geek=Geek', 'espa-a=España', 'easynews=Easynews']);
});

test('a catalog that is switched off is an empty list, not an error', async () => {
  const ask = async (config, extra) => {
    const reply = { code: 200 };
    const res = { status(code) { reply.code = code; return this; }, json(body) { reply.body = body; } };
    await createCatalogHandler(() => config)({ params: { type: 'movie', id: 'nzbdav_completed', extra }, query: {} }, res);
    return reply;
  };
  const empty = { code: 200, body: { metas: [] } };
  assert.deepStrictEqual(await ask({ STREAMING_MODE: 'nzbdav', NZBDAV_HISTORY_CATALOG_LIMIT: 0 }), empty);
  assert.deepStrictEqual(await ask({ STREAMING_MODE: 'native', NZBDAV_HISTORY_CATALOG_LIMIT: 50 }), empty);
  assert.strictEqual((await ask({ profileUnknown: true })).code, 404);

  // The page after the last one: Stremio asks for it as well.
  const nextPage = { STREAMING_MODE: 'nzbdav', NZBDAV_HISTORY_CATALOG_LIMIT: 5 };
  await withEnv({ NZBDAV_URL: 'http://x', NZBDAV_API_KEY: 'k', NZBDAV_WEBDAV_URL: 'http://x' }, async () => {
    require('../src/services/nzbdav').reloadConfig();
    assert.deepStrictEqual(await ask(nextPage, 'skip=5'), empty);
  });
});

test('sample counts of the health check are read and limited', () => {
  assert.deepStrictEqual(['8', '0', '', undefined, '-1', 'x', '9999', '2.7'].map((value) => toSampleCount(value, 1)), [8, 0, 1, 1, 1, 1, 50, 2]);
});

test('results that are written to the cache again do not get younger', () => {
  const key = buildStreamCacheKey({ type: 'movie', id: 'tt9' });
  const expiresAt = Date.now() + 60000;
  cache.setStreamCacheEntry(key, { streams: [1] }, {}, { expiresAt });
  assert.strictEqual(cache.getStreamCacheEntry(key).expiresAt, expiresAt);
  cache.setStreamCacheEntry(key, { streams: [1] }, {}, { expiresAt: Date.now() - 1 });
  assert.ok(!cache.getStreamCacheEntry(key));
});

test('a link knows its episode better than its ID does', () => {
  const read = (id, query) => Object.values(parseRequestedEpisode('series', id, query)).join('x');
  assert.strictEqual(read('tt1:2:3'), '2x3');
  assert.strictEqual(read('tmdb:55:2:3'), '2x3');
  // The fifth episode of anime 123, which is season 2 elsewhere.
  assert.strictEqual(read('kitsu:123:5', { season: '2', episode: '17' }), '2x17');
  assert.strictEqual(read('tt1:0:3'), '0x3');
});

test('a special keeps season 0', () => {
  assert.deepStrictEqual(['season', 'episode'].map((key) => annotateNzbResult({ title: 'Mock.Show.S00E03.1080p.WEB.H264-GRP' }, 0)[key]), [0, 3]);
});

test('releases of another episode are recognised', () => {
  const isOther = (name) => isOtherEpisode(`Mock.Show.${name}.1080p.WEB.H264-GRP`, { season: 1, episode: 5 });
  assert.deepStrictEqual(['S01E06', 'S01E15', 'S01E50', 'S01E01-E04', '1x06'].filter((name) => !isOther(name)), []);
  // The episode itself, packs, and names that count or date in another way.
  assert.deepStrictEqual(
    ['S01E05', 'S01E005', 'S01E04E05', 'S01E05-E06', 'S01E04-E06', 'S01E04.S01E05', '1x05', 'S01', 'S01-S03', 'Season.1', '2026.12.16', '105', 'E17', 'COMPLETE']
      .filter(isOther), [],
  );
});

test('the video of the requested episode is picked', () => {
  const pick = (names, season = 1, episode = 1) => pickEpisodeFile(
    names.map((name, index) => ({ name, size: 100 + index })), { season, episode },
  )?.name;
  const pack = ['Show.S01E01.mkv', 'Show.S01E10.mkv', 'Show.S01E11.mkv', 'Show.S01E100.mkv'];
  assert.strictEqual(pick(pack, 1, 1), pack[0]);
  assert.strictEqual(pick(pack, 1, 10), pack[1]);
  assert.strictEqual(pick(pack, 1, 100), pack[3]);
  assert.strictEqual(pick(pack, 1, 7), undefined);
  assert.strictEqual(pick(['Show 1x01.mkv', 'Show 1x10.mkv'], 1, 1), 'Show 1x01.mkv');
  assert.strictEqual(pick(['[Grp] Show - 05 [1080p].mkv', '[Grp] Show - 06 [1080p].mkv'], 1, 5), '[Grp] Show - 05 [1080p].mkv');
  // Names that say nothing, or a single episode with another number: the largest.
  assert.strictEqual(pick(['sample.mkv', 'k3Jd92ls.mkv'], 1, 5), 'k3Jd92ls.mkv');
  assert.strictEqual(pick(['Show.S02E17.mkv'], 1, 5), 'Show.S02E17.mkv');
  assert.strictEqual(pickEpisodeFile([], { season: 1, episode: 5 }), null);
  assert.strictEqual(pickEpisodeFile([{ name: 'a', size: 1 }, { name: 'b', size: 2 }], null).name, 'b');
});
