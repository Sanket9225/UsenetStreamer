// Saving settings on the dashboard, against the real server.js.
const { test } = require('node:test');
const assert = require('node:assert');
const { startWorld } = require('./world');

const ID = 'tt0000001';
const CINEMETA = JSON.stringify({ [ID]: { imdb_id: ID, name: 'Mock Movie', year: '2024' } });

async function start(t, settings = {}) {
  const world = await startWorld(t, { TEST_CINEMETA: CINEMETA, NZB_STREAM_PROTECTION: 'none', ...settings });
  world.indexer.releases = [{ title: 'Mock.Movie.2024.1080p.WEB-DL.x264-ALPHA' }];
  // The API keys a search uses now.
  world.getKeysInUse = async () => {
    world.indexer.searches = [];
    await world.streams('movie', ID);
    return [...new Set(world.indexer.searches.map(({ apikey }) => apikey))].sort();
  };
  world.getValues = async () => (await world.admin('/config')).values;
  world.save = (values) => world.admin('/config', { values });
  return world;
}

const ROW_FIELDS = ['ENDPOINT', 'API_KEY', 'API_PATH', 'NAME', 'INDEXER_ENABLED', 'PAID', 'PAID_LIMIT', 'SEARCH_UA', 'DOWNLOAD_UA', 'PROXY'];

// What the page sends after its rows were dragged or removed: `order` lists the old numbers.
function moveRows(values, order) {
  const moved = { ...values };
  for (let row = 1; row <= 3; row += 1) {
    ROW_FIELDS.forEach((field) => {
      const from = order[row - 1];
      moved[`NEWZNAB_${field}_0${row}`] = from ? values[`NEWZNAB_${field}_0${from}`] : '';
    });
  }
  return moved;
}

async function addRows(world) {
  const values = await world.getValues();
  ['two', 'three'].forEach((name, index) => Object.assign(values, {
    [`NEWZNAB_ENDPOINT_0${index + 2}`]: `${world.indexer.url}/${name}`,
    [`NEWZNAB_API_KEY_0${index + 2}`]: `key-${name}`,
    [`NEWZNAB_NAME_0${index + 2}`]: name,
    [`NEWZNAB_INDEXER_ENABLED_0${index + 2}`]: 'true',
  }));
  assert.strictEqual((await world.save(values)).code, 200);
}

test('indexers keep their own API keys when rows are moved or removed', async (t) => {
  const world = await start(t);
  await addRows(world);
  assert.deepStrictEqual(await world.getKeysInUse(), ['key-one', 'key-three', 'key-two']);

  const page = await world.getValues();
  assert.doesNotMatch(JSON.stringify(page), /key-(one|two|three)/);

  // The first row is removed, the page is saved, and the same page once more.
  const withoutFirst = moveRows(page, [2, 3]);
  for (let i = 0; i < 2; i += 1) {
    assert.strictEqual((await world.save(withoutFirst)).code, 200);
    assert.deepStrictEqual(await world.getKeysInUse(), ['key-three', 'key-two']);
  }
  // Then the two that are left change places, and only one of them stays on.
  const swapped = moveRows(await world.getValues(), [2, 1]);
  swapped.NEWZNAB_INDEXER_ENABLED_02 = 'false';
  assert.strictEqual((await world.save(swapped)).code, 200);
  assert.deepStrictEqual(await world.getKeysInUse(), ['key-three']);
});

test('a key that was replaced on another page is not guessed', async (t) => {
  const world = await start(t);
  await addRows(world);
  const oldPage = await world.getValues();
  assert.strictEqual((await world.save({ ...oldPage, NEWZNAB_API_KEY_01: 'key-new' })).code, 200);
  const answer = await world.save(oldPage);
  assert.strictEqual(answer.code, 409);
  assert.match(answer.error, /Reload this page/);
  assert.deepStrictEqual(await world.getKeysInUse(), ['key-new', 'key-three', 'key-two']);
});

test('the test button uses the key of the row it belongs to', async (t) => {
  const world = await start(t);
  await addRows(world);
  // The third row was moved to the top, and only that one is tested.
  const page = moveRows(await world.getValues(), [3, 1, 2]);
  const row = Object.fromEntries(Object.entries(page).filter(([key]) => /^NEWZNAB_.*_01$/.test(key)));
  world.indexer.keys.clear();
  const answer = await world.admin('/test-connections', { type: 'newznab', values: row });
  assert.strictEqual(answer.status, 'ok', answer.message);
  assert.deepStrictEqual([...world.indexer.keys], ['key-three']);
});

test('clearing a setting brings back the value of the container', async (t) => {
  const world = await start(t, { NZB_MAX_RESULT_SIZE_GB: '20' });
  assert.strictEqual((await world.save({ ...await world.getValues(), NZB_MAX_RESULT_SIZE_GB: '5' })).code, 200);
  assert.strictEqual((await world.getValues()).NZB_MAX_RESULT_SIZE_GB, '5');
  assert.strictEqual((await world.save({ ...await world.getValues(), NZB_MAX_RESULT_SIZE_GB: '' })).code, 200);
  assert.strictEqual((await world.getValues()).NZB_MAX_RESULT_SIZE_GB, '20');
});

test('what an indexer can do is looked up again on every save', async (t) => {
  const world = await start(t);
  world.indexer.caps = 'q';
  assert.strictEqual((await world.save(await world.getValues())).code, 200);
  await world.getKeysInUse();
  assert.ok(world.indexer.searches.every(({ imdbid }) => !imdbid));
  world.indexer.caps = 'q,imdbid';
  assert.strictEqual((await world.save(await world.getValues())).code, 200);
  await world.getKeysInUse();
  assert.ok(world.indexer.searches.some(({ imdbid }) => imdbid));
});
