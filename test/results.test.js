require('./helpers');
const test = require('node:test');
const assert = require('node:assert');
const cache = require('../src/cache');
const autoAdvanceQueue = require('../src/services/autoAdvanceQueue');
const { buildConfigFromLegacy } = require('../src/services/sort/legacyConfigAdapter');
const { sortStreams } = require('../src/services/sort/sortEngine');
const { buildStreamCacheKey } = require('../src/utils/helpers');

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
