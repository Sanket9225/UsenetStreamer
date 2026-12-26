// Playback as a player sees it: the real server.js next to a fake indexer, a
// fake Infinidysk and a fake Usenet server.
const { test } = require('node:test');
const assert = require('node:assert');
const { startWorld, until } = require('./world');

const MOVIE = 'tt0000001';
const SHOW = 'tt0000002';
const CINEMETA = JSON.stringify({
  [MOVIE]: { imdb_id: MOVIE, name: 'Mock Movie', year: '2024' },
  [SHOW]: { imdb_id: SHOW, name: 'Mock Show', year: '2024' },
});
const [A, B, C] = ['ALPHA', 'BRAVO', 'CHARLIE'].map((group) => `Mock.Movie.2024.1080p.WEB-DL.x264-${group}`);

async function start(t, protection, settings = {}) {
  const world = await startWorld(t, {
    TEST_CINEMETA: CINEMETA, NZB_SORT_ORDER: 'size', NZB_STREAM_PROTECTION: protection, ...settings,
  });
  world.indexer.releases = [{ title: A, size: 9e9 }, { title: B, size: 8e9 }, { title: C, size: 7e9 }];
  return world;
}

const linkOf = (streams, name) => streams.find(({ url }) => url.includes('/stream/') && url.includes(name))?.url;

async function getSmartPlayLink(world, profile) {
  const streams = await world.streams('movie', MOVIE, profile);
  return streams.find(({ url }) => url.includes('/smartplay/')).url;
}

test('Smart Play sends every piece of a video from the same file', async (t) => {
  const world = await start(t, 'smart-play');
  const link = await getSmartPlayLink(world);
  const { file } = await world.play(link);
  assert.ok([A, B, C].includes(file));
  assert.strictEqual((await world.play(link, 'bytes=500-')).file, file);

  // Its file disappears while it plays: no piece of another release may follow.
  world.infinidysk.jobs = world.infinidysk.jobs.filter(({ name }) => name !== file);
  assert.strictEqual((await world.play(link, 'bytes=600-')).status, 502);

  // From the start it is a new choice, and that one is kept as well.
  const again = await world.play(link);
  assert.strictEqual(again.status, 206);
  assert.strictEqual((await world.play(link, 'bytes=700-')).file, again.file);
});

test('Smart Play does not start in the middle of a video', async (t) => {
  const world = await start(t, 'smart-play');
  const link = await getSmartPlayLink(world);
  assert.strictEqual((await world.play(link, 'bytes=400-')).status, 502);
  assert.deepStrictEqual(world.infinidysk.plays, []);
});

test('Smart Play picks again after the settings have changed', async (t) => {
  const world = await start(t, 'smart-play', { NZB_SMART_PLAY_MODE: 'top-ranked' });
  const link = await getSmartPlayLink(world);
  assert.strictEqual((await world.play(link)).file, A);

  const { values } = await world.admin('/config');
  assert.strictEqual((await world.admin('/config', { values: { ...values, NZB_MAX_RESULT_SIZE_GB: '7' } })).code, 200);
  // What plays goes on, the next start follows the new settings.
  assert.strictEqual((await world.play(link, 'bytes=500-')).file, A);
  assert.strictEqual((await world.play(link)).file, C);
});

test('a replacement counts for one title and one profile only', async (t) => {
  const world = await start(t, 'auto-advance');
  world.infinidysk.failing.add(A);
  const link = linkOf(await world.streams('movie', MOVIE), A);
  assert.strictEqual((await world.play(link)).file, B);
  assert.strictEqual((await world.play(link, 'bytes=500-')).file, B);

  // This profile does not want B.
  await world.admin('/profiles', { name: 'other', overrides: { EXCLUDED_RELEASE_GROUPS: 'BRAVO' } });
  world.infinidysk.jobs = world.infinidysk.jobs.filter(({ status }) => status !== 'Failed');
  const other = linkOf(await world.streams('movie', MOVIE, 'other'), A);
  assert.strictEqual((await world.play(other)).file, C);
  assert.strictEqual((await world.play(other, 'bytes=500-')).file, C);
  assert.strictEqual((await world.play(link, 'bytes=600-')).file, B);
});

test('a release that was removed from Infinidysk is added again', async (t) => {
  const world = await start(t, 'none');
  const link = linkOf(await world.streams('movie', MOVIE), A);
  assert.strictEqual((await world.play(link)).file, A);
  world.infinidysk.jobs = [];
  assert.strictEqual((await world.play(link)).file, A);
  assert.deepStrictEqual(world.infinidysk.added, [A, A]);
});

test('an error of Infinidysk does not reach the player as a video', async (t) => {
  const world = await start(t, 'none');
  const link = linkOf(await world.streams('movie', MOVIE), A);
  for (const status of [403, 503]) {
    world.infinidysk.broken.set(A, status);
    const refused = await world.play(link);
    assert.ok(refused.status >= 500, `got ${refused.status}`);
    assert.doesNotMatch(refused.body, /an error page/);
  }

  // It works again a moment later, with the size of the video, not of that page.
  world.infinidysk.broken.clear();
  const played = await world.play(link);
  assert.deepStrictEqual([played.status, played.file], [206, A]);
  const head = await fetch(link, { method: 'HEAD' });
  assert.strictEqual(Number(head.headers.get('content-length')), `[${A}]`.length * 100);
});

test('Infinidysk is not kept busy for a player that has left', async (t) => {
  const world = await start(t, 'none');
  const link = linkOf(await world.streams('movie', MOVIE), A);
  await world.play(link);
  let release;
  world.infinidysk.hold = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const player = new AbortController();
  const request = world.play(link, 'bytes=500-', { signal: player.signal }).catch(() => {});
  await until(() => world.infinidysk.plays.length === 2);
  player.abort();
  await request;
  await until(() => world.infinidysk.aborted === 1, 'the request to Infinidysk stayed open', 3000);
});

test('an old item of the catalog still plays', async (t) => {
  const world = await start(t, 'none');
  const old = world.infinidysk.addJob('Old.Movie.2020.1080p', 'Movies');
  for (let i = 0; i < 80; i += 1) world.infinidysk.addJob(`Newer.Movie.${i}`, 'Movies');
  const [{ url }] = await world.streams('movie', `nzbdav:${old.id}`);
  assert.strictEqual((await world.play(url)).file, 'Old.Movie.2020.1080p');

  // One that was removed since fails at once instead of after 80 seconds.
  const gone = world.infinidysk.addJob('Gone.Movie.2020.1080p', 'Movies');
  const [{ url: goneUrl }] = await world.streams('movie', `nzbdav:${gone.id}`);
  world.infinidysk.jobs = [];
  const startedAt = Date.now();
  assert.notStrictEqual((await world.play(goneUrl)).file, 'Gone.Movie.2020.1080p');
  assert.ok(Date.now() - startedAt < 5000);
});

test('the requested episode plays out of a season pack', async (t) => {
  const world = await start(t, 'none');
  const pack = 'Mock.Show.S01.1080p.WEB-DL.x264-A';
  world.indexer.releases = [{ title: pack, size: 9e9 }];
  world.infinidysk.contentsOf = () => ['1', '10', '100', '11'].map((episode) => ({
    name: `Mock.Show.S01E${episode.padStart(2, '0')}.mkv`, data: Buffer.from(`[E${episode}]`.repeat(100 + Number(episode))),
  }));
  const playEpisode = async (episode) => {
    const link = linkOf(await world.streams('series', `${SHOW}:1:${episode}`), pack);
    return (await world.play(link)).file;
  };
  assert.strictEqual(await playEpisode(10), 'E10');
  assert.strictEqual(await playEpisode(1), 'E1');
  assert.notStrictEqual(await playEpisode(7), 'E100');
});
