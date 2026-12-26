// Every protection mode and the native mode, with a best release that is broken.
const { test } = require('node:test');
const assert = require('node:assert');
const { startWorld, until } = require('./world');

const MOVIE = 'tt0000001';
const CINEMETA = JSON.stringify({ [MOVIE]: { imdb_id: MOVIE, name: 'Mock Movie', year: '2024' } });
const [BROKEN, GOOD, SMALL] = ['ALPHA', 'BRAVO', 'CHARLIE'].map((group) => `Mock.Movie.2024.1080p.WEB-DL.x264-${group}`);

async function start(t, settings) {
  // These cases assert rank-based winners; fastest mode is timing-dependent.
  const world = await startWorld(t, {
    TEST_CINEMETA: CINEMETA,
    NZB_SORT_ORDER: 'size',
    NZB_SMART_PLAY_MODE: 'top-ranked',
    ...settings,
  });
  world.indexer.releases = [
    { title: BROKEN, size: 9e9, files: [{ name: `${BROKEN}.mkv`, missing: [1, 2, 3] }] },
    { title: GOOD, size: 8e9 },
    { title: SMALL, size: 7e9 },
  ];
  world.infinidysk.failing.add(BROKEN);
  return world;
}

const linkOf = (streams, name) => streams.find(({ url }) => url.includes('/stream/') && url.includes(name))?.url;
const smartPlayOf = (streams) => streams.find(({ url }) => url.includes('/smartplay/'))?.url;

// mode → [has Smart Play, checks before the list is shown, what a click on the broken one plays]
const MODES = {
  none: [false, false, undefined],
  'auto-advance': [false, false, GOOD],
  'health-check': [false, true, undefined],
  'health-check-auto-advance': [false, true, GOOD],
  'smart-play-only': [true, false, undefined],
  'smart-play': [true, false, GOOD],
};

Object.entries(MODES).forEach(([mode, [hasSmartPlay, checksFirst, replacement]]) => {
  test(`protection mode ${mode}`, async (t) => {
    const world = await start(t, { NZB_STREAM_PROTECTION: mode });
    let streams = await world.streams('movie', MOVIE);
    assert.strictEqual(Boolean(smartPlayOf(streams)), hasSmartPlay);
    if (hasSmartPlay) {
      await until(() => /BG-TRIAGE\] Complete/.test(world.getLog()));
      assert.strictEqual((await world.play(smartPlayOf(streams))).file, GOOD);
    }
    if (checksFirst) {
      const statusOf = (name) => streams.find(({ url }) => url.includes(name))?.meta.healthCheck.status;
      assert.deepStrictEqual([statusOf(BROKEN), statusOf(GOOD)], ['blocked', 'verified']);
    }
    // The working release plays, from the start and from the middle.
    const link = linkOf(streams, GOOD);
    assert.strictEqual((await world.play(link)).file, GOOD);
    assert.strictEqual((await world.play(link, 'bytes=900-')).file, GOOD);
    // The broken one gives way to the next best, or shows why it does not play.
    const clicked = await world.play(linkOf(streams, BROKEN));
    assert.strictEqual(clicked.file, replacement);
    assert.ok([200, 206].includes(clicked.status));
    // The list is still complete the next time, without the one that failed.
    streams = await world.streams('movie', MOVIE);
    assert.ok(linkOf(streams, GOOD) && linkOf(streams, SMALL));
  });
});

const NATIVE = {
  STREAMING_MODE: 'native', NZB_STREAM_PROTECTION: 'none', NZBDAV_URL: '', NZBDAV_WEBDAV_URL: '', NZBDAV_API_KEY: '',
  NZB_TRIAGE_NNTP_USER: 'user', NZB_TRIAGE_NNTP_PASS: 'pass',
};

test('native mode hands out the address of the indexer on plain HTTP', async (t) => {
  const world = await start(t, NATIVE);
  const streams = await world.streams('movie', MOVIE);
  assert.strictEqual(streams.length, 3);
  streams.forEach(({ url, nzbUrl, servers }) => {
    assert.ok(!url && nzbUrl.startsWith(`${world.indexer.url}/nzb/`));
    assert.strictEqual(servers.length, 1);
    assert.match(servers[0], /^nntps?:\/\/user:pass@127\.0\.0\.1:\d+\/\d+$/);
  });
  assert.deepStrictEqual(world.infinidysk.added, []);
});

test('native mode serves the NZB itself on HTTPS', async (t) => {
  const world = await start(t, { ...NATIVE, ADDON_BASE_URL: 'https://addon.test' });
  const streams = await world.streams('movie', MOVIE);
  const [{ nzbUrl }] = streams;
  assert.match(nzbUrl, /^https:\/\/addon\.test\/stream-token\/nzb\/fetch\//);
  assert.ok(!nzbUrl.includes('key-one'));
  const response = await fetch(nzbUrl.replace('https://addon.test', world.base));
  assert.strictEqual(response.status, 200);
  assert.match(await response.text(), /<nzb /);
  assert.strictEqual(world.indexer.grabs.length, 1);
});

test('a profile in native mode next to a default with Infinidysk', async (t) => {
  const world = await start(t, { NZB_STREAM_PROTECTION: 'smart-play' });
  await world.admin('/profiles', { name: 'phone', overrides: { STREAMING_MODE: 'native', STREAM_PROTECTION: 'none' } });
  const native = await world.streams('movie', MOVIE, 'phone');
  assert.deepStrictEqual(native.map(({ url, nzbUrl }) => [Boolean(url), Boolean(nzbUrl)]), Array(3).fill([false, true]));
  const streams = await world.streams('movie', MOVIE);
  assert.strictEqual((await world.play(smartPlayOf(streams))).file, GOOD);
});
