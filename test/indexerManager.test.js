const { withEnv } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const indexer = require('../src/services/indexer');

const LANGUAGE_CASES = { one: ['English', 'French'], two: ['English - French, Hindi'], three: [] };
const PLAN = { type: 'tvsearch', query: '{TvdbId:7} 2026 12 16', rawQuery: '2026 12 16', tokens: ['{TvdbId:7}'] };

function feed(titles, base, id) {
  const items = titles.map((title) => `<item><title>${title}</title><guid>https://indexer.test/getnzb/${title}.nzb</guid><size>7</size>
    <link>${base}/${id}/download?file=${title}</link>${LANGUAGE_CASES[title].map((value) => `<newznab:attr name="language" value="${value}"/>`).join('')}</item>`);
  return `<?xml version="1.0"?><rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>${items.join('')}</channel></rss>`;
}

async function useManager(t, manager, handle, run, env = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    requests.push(`${req.method} ${url.pathname}`);
    const [status, body] = handle(url, `http://127.0.0.1:${server.address().port}`) || [404, ''];
    res.statusCode = status;
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  await withEnv({ INDEXER_MANAGER: manager, INDEXER_MANAGER_URL: url, INDEXER_MANAGER_API_KEY: 'key', ...env }, async () => {
    indexer.reloadConfig();
    await run({ requests, url, server });
  });
  indexer.reloadConfig();
}

const LIST = [
  { id: 3, name: 'Geek ', enable: true, protocol: 'usenet' },
  { id: 14, name: 'España', enable: true, protocol: 'usenet' },
  { id: 15, name: 'Off', enable: false, protocol: 'usenet' },
  { id: 16, name: 'Torrents', enable: true, protocol: 'torrent' },
];
const prowlarr = (url, base) => {
  if (url.pathname === '/api/v1/indexer') return [200, LIST];
  if (url.pathname === '/3/api') return [200, feed(['one', 'two'], base, 3)];
  if (url.pathname === '/14/api') return [200, feed(['three'], base, 14)];
  return null;
};

test('Prowlarr is asked indexer by indexer, and keeps all details', async (t) => {
  await useManager(t, 'prowlarr', (url, base) => {
    if (url.pathname !== '/api/v1/indexer') {
      assert.deepStrictEqual(['t', 'tvdbid', 'q', 'limit', 'apikey'].map((name) => url.searchParams.get(name)), ['tvsearch', '7', '2026 12 16', '1000', 'key']);
    }
    return prowlarr(url, base);
  }, async ({ requests, url }) => {
    const { results, errors } = await indexer.executeIndexerPlan(PLAN);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(results.map((r) => [r.title, r.indexer, r.indexerId, r.size, (r.indexerLanguages || []).map((l) => l.trim()).join()]), [
      ['one', 'Geek', 3, 7, 'English,French'], ['two', 'Geek', 3, 7, 'English,French,Hindi'], ['three', 'España', 14, 7, ''],
    ]);
    // The .nzb has to come from Prowlarr, which counts grabs and has the proxy.
    assert.strictEqual(results[0].downloadUrl, `${url}/3/download?file=one`);
    // The list of indexers is asked for once.
    await indexer.executeIndexerPlan(PLAN);
    assert.strictEqual(requests.filter((request) => request.endsWith('/api/v1/indexer')).length, 1);
  });
});

test('configured and selected Prowlarr indexers are respected', async (t) => {
  await useManager(t, 'prowlarr', prowlarr, async () => {
    const search = async (ids) => [...new Set((await indexer.executeIndexerPlan(PLAN, ids)).results.map((r) => r.indexerId))].join();
    assert.strictEqual(await search(null), '14');
    assert.strictEqual(await search(['3']), '3');
    assert.strictEqual(await search(['99']), '14'); // removed in Prowlarr since
  }, { INDEXER_MANAGER_INDEXERS: '14' });
});

test('an indexer that fails does not take the others with it', async (t) => {
  await useManager(t, 'prowlarr', (url, base) => (url.pathname === '/14/api' ? [429, 'disabled'] : prowlarr(url, base)), async () => {
    const { results, errors } = await indexer.executeIndexerPlan(PLAN);
    assert.strictEqual(results.length, 2);
    assert.deepStrictEqual(errors, ['España: HTTP 429']);
  });
});

test('without a list of indexers the search page of Prowlarr is used', async (t) => {
  await useManager(t, 'prowlarr', (url) => (url.pathname === '/api/v1/search' ? [200, [{ title: 'page' }]] : [500, '']), async () => {
    assert.deepStrictEqual(await indexer.executeIndexerPlan(PLAN), { results: [{ title: 'page' }], errors: [] });
  });
});

test('a manager that is gone is an error', async (t) => {
  await useManager(t, 'prowlarr', prowlarr, async ({ server }) => {
    await indexer.listManagerIndexers();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await assert.rejects(indexer.executeIndexerPlan(PLAN), /ECONNREFUSED|ECONNRESET|socket hang up/);
  });
});

test('NZBHydra lists its indexers and searches the selected ones', async (t) => {
  let asked = null;
  await useManager(t, 'nzbhydra', (url) => {
    if (url.pathname === '/api/stats/indexers') return [200, [{ indexer: 'Geek', state: 'ENABLED' }, { indexer: 'Rest', state: 'DISABLED_SYSTEM_TEMPORARY' }, { indexer: 'Off', state: 'DISABLED_USER' }]];
    asked = url.searchParams.get('indexers');
    return [200, { channel: { item: [] } }];
  }, async () => {
    assert.deepStrictEqual((await indexer.listManagerIndexers()).map(({ id }) => id), ['Geek', 'Rest']);
    await indexer.executeIndexerPlan(PLAN, ['Geek', 'Rest']);
    assert.strictEqual(asked, 'Geek,Rest');
    await indexer.executeIndexerPlan(PLAN);
    assert.strictEqual(asked, 'Configured');
  }, { INDEXER_MANAGER_INDEXERS: 'Configured' });
});

test('the search page of Prowlarr is asked for the same indexers', async (t) => {
  let asked = null;
  // Without its list of indexers, only that page is left.
  await useManager(t, 'prowlarr', (url) => {
    if (url.pathname !== '/api/v1/search') return [500, ''];
    asked = url.searchParams.getAll('indexerIds').join();
    return [200, []];
  }, async () => {
    await indexer.executeIndexerPlan(PLAN, [3, 14]);
    assert.strictEqual(asked, '3,14');
  });
});
