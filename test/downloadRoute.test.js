const { withEnv } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { resolveDownloadRoute } = require('../src/services/downloadRoute');
const indexer = require('../src/services/indexer');
const nzbdav = require('../src/services/nzbdav');

const PROXY = 'socks5h://vpn.test:1080';
const ENV = {
  NEWZNAB_ENDPOINT_01: 'https://api.proxied.test',
  NEWZNAB_API_KEY_01: 'k1',
  NEWZNAB_NAME_01: 'Proxied One',
  NEWZNAB_PROXY_01: PROXY,
  NEWZNAB_DOWNLOAD_UA_01: 'CustomUA/1.0',
  NEWZNAB_ENDPOINT_02: 'https://www.direct.test',
  NEWZNAB_API_KEY_02: 'k2',
  NEWZNAB_NAME_02: 'Direct Two',
};

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('the route follows the indexer id, then the host of the link', () => withEnv(ENV, () => {
  const proxied = { proxy: PROXY, userAgent: 'CustomUA/1.0' };
  assert.deepStrictEqual(resolveDownloadRoute({ indexerId: 'proxied-one', downloadUrl: 'https://cdn.other.test/1' }), proxied);
  assert.deepStrictEqual(resolveDownloadRoute({ indexerId: 'Proxied One', downloadUrl: 'https://api.proxied.test/1' }), proxied);
  // The grab lost its indexer id: this used to connect directly.
  assert.deepStrictEqual(resolveDownloadRoute({ downloadUrl: 'https://api.proxied.test/api?t=get' }), proxied);
  assert.deepStrictEqual(resolveDownloadRoute({ indexerId: '', downloadUrl: 'https://dl.proxied.test/get' }), proxied);
  assert.strictEqual(resolveDownloadRoute({ downloadUrl: 'https://notproxied.test/1' }).proxy, '');
}));

test('an indexer without a proxy does not inherit the manager proxy', () => withEnv(
  { ...ENV, INDEXER_MANAGER: 'prowlarr', INDEXER_MANAGER_PROXY: 'http://manager-vpn.test:8888' },
  () => {
    indexer.reloadConfig();
    assert.strictEqual(resolveDownloadRoute({ indexerId: 'direct-two', downloadUrl: 'https://www.direct.test/1' }).proxy, '');
    assert.strictEqual(resolveDownloadRoute({ downloadUrl: 'https://direct.test/1' }).proxy, '');
    // Manager results: unknown id, or no id and an unknown host.
    assert.strictEqual(resolveDownloadRoute({ indexerId: '17', downloadUrl: 'http://prowlarr:9696/17/download' }).proxy, 'http://manager-vpn.test:8888');
    assert.strictEqual(resolveDownloadRoute({ downloadUrl: 'http://prowlarr:9696/17/download' }).proxy, 'http://manager-vpn.test:8888');
  },
).finally(() => indexer.reloadConfig()));

test('a grab without an indexer id goes through the proxy, redirects included', async () => {
  const seen = [];
  const proxy = await listen((req, res) => {
    seen.push({ url: req.url, userAgent: req.headers['user-agent'] });
    if (req.url.endsWith('/first')) {
      res.writeHead(302, { Location: 'http://files.proxied.test/second' }).end();
      return;
    }
    res.end('<nzb/>');
  });
  const uploads = [];
  const dav = await listen((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      uploads.push({ url: req.url, body });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: true, nzo_ids: ['job-1'] }));
    });
  });
  try {
    await withEnv({
      ...ENV,
      NEWZNAB_ENDPOINT_01: 'http://api.proxied.test',
      NEWZNAB_PROXY_01: `http://127.0.0.1:${proxy.port}`,
      NZBDAV_URL: `http://127.0.0.1:${dav.port}`,
      NZBDAV_API_KEY: 'dav-key',
    }, async () => {
      nzbdav.reloadConfig();
      const grab = { downloadUrl: 'http://api.proxied.test/first', category: 'movies', jobLabel: 'Some.Movie' };
      assert.deepStrictEqual(await nzbdav.addNzbToNzbdav(grab), { nzoId: 'job-1' });
      assert.deepStrictEqual(seen, [
        { url: 'http://api.proxied.test/first', userAgent: 'CustomUA/1.0' },
        { url: 'http://files.proxied.test/second', userAgent: 'CustomUA/1.0' },
      ]);
      assert.match(uploads[0].url, /mode=addfile/);
      assert.match(uploads[0].body, /<nzb\/>/);

      // With the proxy down the grab fails. It must not fall back to addurl,
      // where the streaming server would fetch the link itself.
      await new Promise((resolve) => { proxy.server.close(resolve); proxy.server.closeAllConnections(); });
      await assert.rejects(nzbdav.addNzbToNzbdav(grab), /refusing addurl/);
      assert.strictEqual(uploads.length, 1);
    });
  } finally {
    proxy.server.close();
    dav.server.close();
    dav.server.closeAllConnections();
    nzbdav.reloadConfig();
  }
});
