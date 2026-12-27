// Searches and the list of results, against the real server.js.
const { test } = require('node:test');
const assert = require('node:assert');
const { startWorld, until } = require('./world');
const { spellWithoutAccents, matchesStrictSearch } = require('../src/utils/stringUtils');
const { isLikelyNzb } = require('../src/services/newznab');

const MOVIE = 'tt0000001';
const SHOW = 'tt0000002';
const CINEMETA = JSON.stringify({
  [MOVIE]: { imdb_id: MOVIE, name: 'Mock Movie', year: '2024' },
  [SHOW]: { imdb_id: SHOW, tvdb_id: 4242, name: 'Mock Show', year: '2024' },
});
const movie = (group, resolution = '1080p') => `Mock.Movie.2024.${resolution}.WEB-DL.x264-${group}`;

const start = (t, settings = {}) => startWorld(t, {
  TEST_CINEMETA: CINEMETA, NZB_SORT_ORDER: 'size', NZB_STREAM_PROTECTION: 'none', ...settings,
});
const titles = (streams) => streams.map(({ url }) => decodeURIComponent(url.split('/').pop()).replace(/\.mkv$/, ''));

test('a show is searched by its TVDB number and by its name', async (t) => {
  const world = await start(t);
  world.indexer.releases = [{ title: 'Mock.Show.S01E05.1080p.WEB-DL.x264-ALPHA' }];
  assert.strictEqual((await world.streams('series', `${SHOW}:1:5`)).length, 1);
  const { searches } = world.indexer;
  assert.ok(searches.some(({ tvdbid }) => tvdbid === '4242'), JSON.stringify(searches));
  assert.ok(searches.some(({ q }) => /^mock show s01e05$/i.test(q)), JSON.stringify(searches));
});

test('an indexer that answers with the whole season does not add other episodes', async (t) => {
  const world = await start(t);
  const names = ['S01E05', 'S01E06', 'S01E05E06', 'S01', 'S01E15'].map((episode) => `Mock.Show.${episode}.1080p.WEB-DL.x264-ALPHA`);
  world.indexer.releases = names.map((title, index) => ({ title, size: (9 - index) * 1e9 }));
  assert.deepStrictEqual(
    titles(await world.streams('series', `${SHOW}:1:5`)),
    [names[0], names[2], names[3]],
  );
});

test('releases that failed before do not take the places of others', async (t) => {
  const world = await start(t, { NZB_RESOLUTION_LIMIT_PER_QUALITY: '2' });
  const names = ['ALPHA', 'BRAVO', 'CHARLIE', 'DELTA', 'ECHO'].map((group) => movie(group));
  world.indexer.releases = names.map((title, index) => ({ title, size: (9 - index) * 1e9 }));
  world.infinidysk.addJob(names[0], 'Movies', { status: 'Failed' });
  world.infinidysk.addJob(names[1], 'Movies', { status: 'Failed' });
  // This one worked when it was added again.
  world.infinidysk.addJob(names[1], 'Movies');
  assert.deepStrictEqual(titles(await world.streams('movie', MOVIE)), [names[1], names[2]]);
});

test('Smart Play respects a low grab limit for the whole title', async (t) => {
  const world = await start(t, { NZB_STREAM_PROTECTION: 'smart-play', NEWZNAB_PAID_LIMIT_01: '2' });
  world.indexer.releases = ['ALPHA', 'BRAVO', 'CHARLIE', 'DELTA', 'ECHO'].map((group) => ({
    // Nothing here is a video, so it keeps looking.
    title: movie(group), files: [{ name: `${group}.mkv`, data: Buffer.alloc(9000, 7) }],
  }));
  await world.streams('movie', MOVIE);
  await until(() => /BG-TRIAGE\] Complete/.test(world.getLog()), 'the checks never finished');
  assert.strictEqual(world.indexer.grabs.length, 2);
});

test('files that are already in Infinidysk are at the top, unless this is switched off', async (t) => {
  const world = await start(t, { NZB_SORT_ORDER: 'resolution,size', NZB_DISPLAY_NAME_PATTERN: 'instant, filename' });
  const [best, second, ready, last] = [movie('ALPHA', '2160p'), movie('BRAVO', '2160p'), movie('CHARLIE'), movie('DELTA')];
  world.indexer.releases = [best, second, ready, last].map((title, index) => ({ title, size: (9 - index) * 1e9 }));
  world.infinidysk.addJob(ready, 'Movies');
  const { values } = await world.admin('/config');
  assert.strictEqual(values.NZB_INSTANT_FIRST, 'true');
  const streams = await world.streams('movie', MOVIE);
  assert.deepStrictEqual(titles(streams), [ready, best, second, last]);
  assert.deepStrictEqual(streams.map(({ name }) => name), [`⚡ ${ready}`, best, second, last]);

  // The list from before must not come back out of the cache.
  assert.strictEqual((await world.admin('/config', { values: { ...values, NZB_INSTANT_FIRST: 'false' } })).code, 200);
  assert.deepStrictEqual(titles(await world.streams('movie', MOVIE)), [best, second, ready, last]);

  // A profile follows the default until it has its own setting.
  const save = (overrides) => world.admin('/profiles', { name: 'tv', slug: 'tv', overrides });
  assert.strictEqual((await world.admin('/profiles', { name: 'tv', overrides: {} })).code, 200);
  assert.deepStrictEqual(titles(await world.streams('movie', MOVIE, 'tv')), [best, second, ready, last]);
  assert.strictEqual((await save({ INSTANT_FIRST: 'true' })).code, 200);
  assert.deepStrictEqual(titles(await world.streams('movie', MOVIE, 'tv')), [ready, best, second, last]);
  assert.deepStrictEqual(titles(await world.streams('movie', MOVIE)), [best, second, ready, last]);
});

test('a file that is already in Infinidysk is sorted among the checked releases', async (t) => {
  const world = await start(t, { NZB_STREAM_PROTECTION: 'health-check', NZB_INSTANT_FIRST: 'false' });
  const [broken, good, ready, last] = ['ALPHA', 'BRAVO', 'CHARLIE', 'DELTA'].map((group) => movie(group));
  world.indexer.releases = [broken, good, ready, last].map((title, index) => ({ title, size: (9 - index) * 1e9 }));
  world.indexer.releases[0].files = [{ name: `${broken}.mkv`, missing: [1, 2, 3] }];
  world.infinidysk.addJob(ready, 'Movies');
  assert.deepStrictEqual(titles(await world.streams('movie', MOVIE)), [good, ready, last, broken]);
});

// A movie with a name of its own in another language, as TMDb describes it.
const translated = (language, title) => ({
  TMDB_ENABLED: 'true',
  TMDB_API_KEY: 'test-key',
  TMDB_SEARCH_MODE: 'english_and_regional',
  TMDB_SEARCH_LANGUAGES: language,
  TEST_TMDB: JSON.stringify({
    [`/find/${MOVIE}`]: { movie_results: [{ id: 7, title: 'Mock Movie', original_title: 'Mock Movie', original_language: 'en', release_date: '2024-01-01' }] },
    '/movie/7 en-US': {
      id: 7, title: 'Mock Movie', original_title: 'Mock Movie', original_language: 'en', release_date: '2024-01-01',
      translations: { translations: [{ iso_639_1: language.slice(0, 2), iso_3166_1: language.slice(3), data: { title } }] },
    },
  }),
});

test('a German name is found however a release spells its umlauts', async (t) => {
  const world = await start(t, translated('de-DE', 'Mock Löwe - Plötzlich groß!'));
  const names = ['Mock.Loewe.Ploetzlich.gross.2024.German.1080p.WEB.x264-ALPHA', 'Mock.Lowe.Plotzlich.gross.2024.1080p.WEB.x264-BRAVO'];
  const others = ['Mock.Loewe.Ploetzlich.klein.2024.German.1080p.WEB.x264-CHARLIE'];
  world.indexer.releases = [...names, ...others].map((title, index) => ({ title, size: (9 - index) * 1e9, byName: true }));
  assert.deepStrictEqual(titles(await world.streams('movie', MOVIE)), names);
  assert.deepStrictEqual(
    world.indexer.searches.map(({ q }) => q).filter(Boolean).sort(),
    ['Mock Loewe Ploetzlich gross 2024', 'Mock Lowe Plotzlich gross 2024', 'Mock Movie 2024'],
  );
});

test('a release that keeps its accents counts as the same name', async (t) => {
  const world = await start(t, translated('sv-SE', 'Män som hatar bio'));
  world.indexer.releases = ['Män.som.hatar.bio.2024.1080p.WEB.x264-ALPHA', 'Man.som.hatar.bio.2024.1080p.WEB.x264-BRAVO']
    .map((title, index) => ({ title, size: (9 - index) * 1e9, byName: true }));
  assert.strictEqual((await world.streams('movie', MOVIE)).length, 2);
  assert.deepStrictEqual(world.indexer.searches.map(({ q }) => q).filter(Boolean).sort(), ['Man som hatar bio 2024', 'Mock Movie 2024']);
});

test('accents disappear the way they do in release names', () => {
  const cases = [
    ['de-DE', 'Schöne Grüße für Jäger', ['Schoene Gruesse fuer Jaeger', 'Schone Grusse fur Jager']],
    ['de', 'Die weiße Straße', ['Die weisse Strasse']],
    ['da-DK', 'Så længe dagen går', ['Saa laenge dagen gaar', 'Sa laenge dagen gar']],
    ['no', 'Den røde døren', ['Den roede doeren', 'Den rode doren']],
    ['sv-SE', 'Män från skogen', ['Man fran skogen']],
    ['pl-PL', 'Miły żółw', ['Mily zolw']],
    ['tr-TR', 'Ağır taşlı yol', ['Agir tasli yol']],
    ['en-US', 'Æther Café', ['Aether Cafe']],
    ['fr-FR', 'L’été de Noël', ['L’ete de Noel']],
  ];
  cases.forEach(([language, title, spellings]) => assert.deepStrictEqual(spellWithoutAccents(title, language), spellings));
  // The dots can arrive as a letter of their own.
  assert.deepStrictEqual(spellWithoutAccents('Plötzlich'.normalize('NFD'), 'de'), ['Ploetzlich', 'Plotzlich']);
  ['schone grusse', 'schoene gruesse'].forEach((phrase) => assert.ok(matchesStrictSearch('Schöne Grüße', phrase)));
  assert.ok(!matchesStrictSearch('Schöne Grüße 2', 'schoene gruesse'));
});

test('an indexer with ".nzb" in its address: the NZB is downloaded, not the page about it', async (t) => {
  const world = await start(t);
  world.indexer.releases = [{ title: movie('ALPHA'), guid: 'https://api.nzb.life/details/0a1b2c' }];
  const [stream] = await world.streams('movie', MOVIE);
  assert.strictEqual((await world.play(stream.url)).status, 206);
  assert.deepStrictEqual(world.indexer.grabs, [movie('ALPHA')]);
});

test('links to an NZB file are told from links to a page', () => {
  const files = [
    'https://indexer.test/getnzb/0a1b2c.nzb&i=1&r=key', 'https://indexer.test/api?t=get&id=0a1b2c&apikey=key', 'https://indexer.test/api?apikey=key&t=get',
    'https://indexer.test/api?t=getnzb&id=1', 'https://indexer.test/index.php?mode=getnzb&id=1', 'https://indexer.test/?action=getnzb', 'https://indexer.test/Some.Release.NZB',
    'https://api.nzb.life/getnzb/0a1b2c.nzb&i=1&r=key', '/getnzb/0a1b2c',
  ];
  const pages = ['https://api.nzb.life/details/0a1b2c', 'https://www.nzbindexer.test/details/0a1b2c', 'https://indexer.test/details/0a1b2c', 'https://indexer.test/?t=getinfo', '0a1b2c', '', null];
  assert.deepStrictEqual(files.filter((url) => !isLikelyNzb(url)), []);
  assert.deepStrictEqual(pages.filter((url) => isLikelyNzb(url)), []);
});
