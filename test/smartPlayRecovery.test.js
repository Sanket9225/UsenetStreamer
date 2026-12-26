const test = require('node:test');
const assert = require('node:assert');
const { createSmartPlayRecovery, MAX_TARGETS, TARGET_TTL_MS } = require('../src/services/smartPlayRecovery');

const KEY = 'movie:tt1';
const REQUEST = { type: 'movie', id: 'tt1' };
const stream = (name, meta = {}) => ({ url: `http://addon.test/token/nzb/stream/${name}/file.mkv`, meta });

function setup({ streams = [], startsSession = false } = {}) {
  const sessions = new Set();
  const calls = [];
  const recovery = createSmartPlayRecovery({
    listStreams: async (request) => {
      calls.push(request);
      await new Promise((resolve) => setImmediate(resolve));
      if (startsSession) sessions.add(KEY);
      return streams;
    },
    getSession: (contentKey) => (sessions.has(contentKey) ? {} : null),
    decodeParams: (encoded) => ({ title: encoded }),
  });
  return { recovery, calls };
}

test('a rebuilt list that starts a session needs no target', async () => {
  const { recovery, calls } = setup({ streams: [stream('first')], startsSession: true });
  await recovery.recover(KEY, REQUEST);
  assert.deepStrictEqual(calls, [REQUEST]);
  assert.strictEqual(recovery.getTarget(KEY), null);
});

test('without a session the best playable stream is remembered', async () => {
  const { recovery } = setup({
    streams: [
      { url: 'http://addon.test/token/nzb/smartplay/x/file.mkv', meta: { smartPlay: true } },
      stream('blocked', { healthCheck: { status: 'blocked' } }),
      stream('second', { healthCheck: { status: 'verified' } }),
      stream('third'),
    ],
  });
  await recovery.recover(KEY, REQUEST);
  assert.deepStrictEqual(recovery.getTarget(KEY), { title: 'second' });
  recovery.forgetTarget(KEY);
  assert.strictEqual(recovery.getTarget(KEY), null);
});

test('requests that arrive together share one rebuild', async () => {
  const { recovery, calls } = setup({ streams: [stream('first')] });
  const both = [recovery.recover(KEY, REQUEST), recovery.recover(KEY, REQUEST)];
  assert.strictEqual(recovery.isRunning(KEY), true);
  await Promise.all(both);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(recovery.isRunning(KEY), false);
});

test('nothing to play leaves no target', async () => {
  const { recovery } = setup({ streams: [stream('blocked', { healthCheck: { status: 'blocked' } })] });
  await recovery.recover(KEY, REQUEST);
  assert.strictEqual(recovery.getTarget(KEY), null);
});

test('targets expire when unused, and their number is limited', async (t) => {
  let now = 1e12;
  t.mock.method(Date, 'now', () => now);
  const { recovery } = setup({ streams: [stream('first')] });
  await recovery.recover(KEY, REQUEST);
  now += TARGET_TTL_MS - 1;
  assert.ok(recovery.getTarget(KEY)); // counts as use
  now += TARGET_TTL_MS - 1;
  assert.ok(recovery.getTarget(KEY));
  now += TARGET_TTL_MS + 1;
  assert.strictEqual(recovery.getTarget(KEY), null);

  await recovery.recover(KEY, REQUEST);
  for (let i = 0; i < MAX_TARGETS; i += 1) await recovery.recover(`movie:${i}`, REQUEST);
  assert.strictEqual(recovery.getTarget(KEY), null);
  assert.ok(recovery.getTarget('movie:0'));
});
