require('./helpers');
const { test, mock } = require('node:test');
const assert = require('node:assert');
const runner = require('../src/services/triage/runner');
const { AutoAdvanceSession } = require('../src/services/autoAdvanceQueue');

// Health checks finish in the order of size: the .nzb of a small release is small too.
let broken = new Set();
mock.method(runner, 'triageAndRank', async (batch, { onDecision }) => {
  [...batch].sort((a, b) => a.size - b.size).forEach(({ downloadUrl }) => {
    onDecision(downloadUrl, { status: broken.has(downloadUrl) ? 'blocked' : 'verified' });
  });
});
const backgroundTriage = require('../src/services/backgroundTriage');

const list = (...sizes) => sizes.map((size, rank) => ({ downloadUrl: `${size}GB`, title: `${size}GB`, size, rank }));
const FAILS = new Error('missing articles');

// The files that take the place of `clicked` one after the other, when each of them fails as well.
async function collectReplacements(session, clicked, count) {
  const played = [];
  while (played.length < count) {
    const { downloadUrl } = await session.waitForReplacement(clicked, null, 5000);
    played.push(downloadUrl);
    session.markFailed(downloadUrl);
  }
  return played;
}

for (const smartPlayMode of ['top-ranked', 'fastest']) {
  for (const prefetchEnabled of [true, false]) {
    test(`a broken pick is replaced by the closest in the list (${smartPlayMode}, prefetch ${prefetchEnabled})`, async () => {
      broken = new Set(['32GB']);
      const candidates = list(35, 34, 33, 32, 31, 4);
      const session = backgroundTriage.start(`${smartPlayMode}${prefetchEnabled}`, candidates, {}, {
        queueToNzbdav: async () => ({ viewPath: 'file' }),
        smartPlayMode,
        prefetchEnabled,
        backupCount: 1,
        initialBatchSize: 6,
        rankByUrl: new Map(candidates.map(({ downloadUrl, rank }) => [downloadUrl, rank])),
      });
      const played = [];
      for (let i = 0; i < 4; i += 1) {
        const slot = await session.waitForReplacement('34GB', 5000);
        played.push(slot.downloadUrl);
        session.markFailed(slot.downloadUrl);
      }
      // Never the one that failed its health check, and the small one last.
      assert.deepStrictEqual(played, ['33GB', '35GB', '31GB', '4GB']);
      session.close();
    });
  }
}

test('without health checks the closest one comes first as well', async () => {
  const session = new AutoAdvanceSession('key', list(35, 34, 33, 32), { queueToNzbdav: async () => ({ viewPath: 'file' }) });
  assert.deepStrictEqual(await collectReplacements(session, '34GB', 3), ['33GB', '35GB', '32GB']);
});

test('verified releases come before unchecked ones, and blocked ones last', async () => {
  const candidates = list(35, 34, 33, 32).map((candidate, index) => ({
    ...candidate, triageStatus: ['verified', 'verified', 'blocked', 'not-run'][index],
  }));
  const session = new AutoAdvanceSession('key', candidates, { queueToNzbdav: async () => ({ viewPath: 'file' }) });
  assert.deepStrictEqual(await collectReplacements(session, '34GB', 3), ['35GB', '32GB', '33GB']);
});

test('several requests for one broken pick get the same file', async () => {
  const session = new AutoAdvanceSession('key', list(35, 34, 33), { queueToNzbdav: async () => ({ viewPath: 'file' }) });
  const slots = await Promise.all([1, 2, 3].map(() => session.waitForReplacement('34GB', null, 5000)));
  assert.deepStrictEqual(slots.map((slot) => slot.downloadUrl), ['33GB', '33GB', '33GB']);
  // A better one that turns up later must not change the file while it plays.
  session.addCandidate({ downloadUrl: '33.5GB', rank: 1.5, triageStatus: 'verified' });
  assert.strictEqual((await session.waitForReplacement('34GB', null, 5000)).downloadUrl, '33GB');
});

test('two broken picks at once each get their own neighbour', async () => {
  const session = new AutoAdvanceSession('key', list(35, 34, 33, 4, 3.5, 3), { queueToNzbdav: async () => ({ viewPath: 'file' }) });
  const slots = await Promise.all(['35GB', '3.5GB'].map((url) => session.waitForReplacement(url, null, 5000)));
  assert.deepStrictEqual(slots.map((slot) => slot.downloadUrl), ['34GB', '3GB']);
});

test('releases that do not mount are skipped, and the end is an error', async () => {
  const session = new AutoAdvanceSession('key', list(35, 34, 33, 32), {
    queueToNzbdav: async ({ downloadUrl }) => {
      if (downloadUrl !== '32GB') throw FAILS;
      return { viewPath: 'file' };
    },
  });
  assert.strictEqual((await session.waitForReplacement('34GB', null, 5000)).downloadUrl, '32GB');
  session.markFailed('32GB');
  await assert.rejects(session.waitForReplacement('34GB', null, 5000), /exhausted/);
});

test('a ready backup steps in when the next release takes too long', async (t) => {
  const session = new AutoAdvanceSession('key', list(35, 34, 33), { queueToNzbdav: () => new Promise(() => {}) });
  session.markExternallyReady('35GB');
  let now = Date.now();
  t.mock.method(Date, 'now', () => { now += 5000; return now; });
  assert.strictEqual((await session.waitForReplacement('34GB', null, 60000)).downloadUrl, '35GB');
});

test('Smart Play starts with the best verified release and keeps to it', async () => {
  const session = new AutoAdvanceSession('key', list(35, 34, 4), { queueToNzbdav: async () => ({ viewPath: 'file' }), backupCount: 1 });
  assert.strictEqual((await session.waitForReady(5000)).downloadUrl, '35GB');
  await new Promise((resolve) => setTimeout(resolve, 20)); // the backup is ready as well now
  assert.strictEqual(session.peekReady().downloadUrl, '35GB');
  session.markFailed('35GB');
  assert.strictEqual((await session.waitForReady(5000)).downloadUrl, '34GB');
});
