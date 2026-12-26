// Searches and the list of results, against the real server.js.
const { test } = require('node:test');
const assert = require('node:assert');
const { startWorld, until } = require('./world');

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
