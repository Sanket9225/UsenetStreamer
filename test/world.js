// A complete little world for the addon: server.js in its own process, next to
// an indexer, an Infinidysk and a Usenet server that all run in the test.
require('./helpers');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Usenet, video } = require('./usenet');

const ROOT = path.join(__dirname, '..');
const ADMIN = 'admin-secret';
const TOKEN = 'stream-token';

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

// Below the ports that the system hands out: another program could be given it
// before server.js listens on it.
async function getFreePort() {
  const port = 20000 + Math.floor(Math.random() * 12000);
  const server = http.createServer();
  const isFree = await new Promise((resolve) => {
    server.on('error', () => resolve(false));
    server.listen(port, '0.0.0.0', () => resolve(true));
  });
  await new Promise((resolve) => server.close(resolve));
  return isFree ? port : getFreePort();
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
  });
}

/** Infinidysk: jobs finish as soon as they are added. */
class Infinidysk {
  constructor() {
    this.jobs = []; // newest first: { id, name, category, status, files }
    this.plays = []; // what was read over WebDAV: "<job> <range>"
    this.added = [];
    this.contentsOf = () => null; // job name → [{ name, data }], by default one video
    this.failing = new Set(); // names of jobs that do not work out
    this.broken = new Map(); // job name → HTTP status of its files
    this.hold = null; // set to a promise to delay the WebDAV answers
    this.aborted = 0;
    this.server = http.createServer((req, res) => this.answer(req, res));
  }

  addJob(name, category, { files, status = 'Completed' } = {}) {
    const contents = files || this.contentsOf(name) || [{ name: `${name}.mkv`, data: Buffer.from(`[${name}]`.repeat(100)) }];
    const job = { id: `job-${this.added.length + this.jobs.length + 1}`, name, category, status, files: contents };
    this.jobs.unshift(job);
    return job;
  }

  async answer(req, res) {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api') return this.answerApi(req, res, url.searchParams);
    const [, root, category, name, file] = url.pathname.split('/').map(decodeURIComponent);
    const job = this.jobs.find((entry) => entry.name === name && entry.category === category && entry.status === 'Completed');
    if (root !== 'content' || !job) return res.writeHead(404).end('gone');
    if (req.method === 'PROPFIND') return this.answerListing(res, url.pathname, job);
    const entry = job.files.find((item) => item.name === file);
    if (!entry) return res.writeHead(404).end('gone');

    this.plays.push(`${name} ${req.headers.range || req.method}`);
    if (this.broken.has(name)) return res.writeHead(this.broken.get(name)).end('an error page');
    res.on('close', () => { if (!res.writableEnded) this.aborted += 1; });
    if (this.hold) await this.hold;
    const [, start, end] = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '') || [];
    if (start === undefined) {
      res.writeHead(200, { 'content-length': entry.data.length, 'accept-ranges': 'bytes' });
      return res.end(req.method === 'HEAD' ? undefined : entry.data);
    }
    const last = end ? Number(end) : entry.data.length - 1;
    res.writeHead(206, { 'content-range': `bytes ${start}-${last}/${entry.data.length}` });
    return res.end(entry.data.subarray(Number(start), last + 1));
  }

  answerListing(res, folder, job) {
    const item = (href, props) => `<D:response><D:href>${href}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
    const items = job.files.map(({ name, data }) => item(
      `${folder.replace(/\/$/, '')}/${encodeURIComponent(name)}`,
      `<D:resourcetype/><D:getcontentlength>${data.length}</D:getcontentlength>`,
    ));
    res.writeHead(207, { 'content-type': 'application/xml' });
    res.end(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${item(folder, '<D:resourcetype><D:collection/></D:resourcetype>')}${items.join('')}</D:multistatus>`);
  }

  async answerApi(req, res, params) {
    const json = (body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (params.get('mode') === 'history') {
      const slots = this.jobs
        .filter(({ category }) => !params.get('category') || category === params.get('category'))
        .slice(0, Number(params.get('limit') || 50))
        .map((job) => ({ nzo_id: job.id, name: job.name, category: job.category, status: job.status, fail_message: '' }));
      return json({ status: true, history: { slots } });
    }
    const body = await readBody(req);
    const name = params.get('nzbname') || /filename="([^"]+)"/.exec(body)?.[1].replace(/\.nzb$/, '');
    const status = this.failing.has(name) ? 'Failed' : 'Completed';
    this.added.push(name);
    const job = this.addJob(name, params.get('cat'), { status });
    return json({ status: true, nzo_ids: [job.id] });
  }
}

/**
 * A Newznab indexer. `releases` are { title, size, files, guid }, best first. It answers
 * every search with all of them, except those with `byName`: they have no ID, so a
 * search has to consist of words from their name. Accents make no difference.
 */
class Indexer {
  constructor(usenet) {
    this.usenet = usenet;
    this.releases = [];
    this.searches = [];
    this.grabs = [];
    this.keys = new Set();
    this.caps = 'q,imdbid,tvdbid,season,ep';
    this.server = http.createServer((req, res) => this.answer(req, res));
  }

  answer(req, res) {
    const url = new URL(req.url, 'http://x');
    const params = url.searchParams;
    this.keys.add(params.get('apikey'));
    if (url.pathname.startsWith('/nzb/')) {
      const title = decodeURIComponent(url.pathname.slice(5)).replace(/\.nzb$/, '');
      this.grabs.push(title);
      const release = this.releases.find((entry) => entry.title === title);
      release.nzb ||= this.usenet.post(release.files || [{ name: `${title}.mkv`, data: video() }]);
      res.writeHead(200, { 'content-type': 'application/x-nzb' });
      return res.end(release.nzb);
    }
    res.writeHead(200, { 'content-type': 'application/xml' });
    if (params.get('t') === 'caps') {
      const search = (name) => `<${name} available="yes" supportedParams="${this.caps}"/>`;
      return res.end(`<caps><searching>${['search', 'tv-search', 'movie-search'].map(search).join('')}</searching></caps>`);
    }
    this.searches.push(Object.fromEntries(params));
    const words = (text) => (text || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const isFound = ({ title, byName }) => !byName
      || (params.has('q') && words(params.get('q')).every((word) => words(title).includes(word)));
    const items = this.releases.filter(isFound).map(({ title, size = 5e9, guid = title }) => `<item><title>${title}</title><guid>${guid}</guid>
      <pubDate>Sat, 12 Dec 2026 10:00:00 +0000</pubDate>
      <enclosure url="${this.url}/nzb/${encodeURIComponent(title)}.nzb" length="${size}" type="application/x-nzb"/></item>`);
    return res.end(`<rss><channel>${items.join('')}</channel></rss>`);
  }
}

/**
 * @param {import('node:test').TestContext} t - everything stops with this test
 * @param {object} [settings] - environment variables of the addon
 */
async function startWorld(t, settings = {}) {
  const usenet = await new Usenet().listen();
  const infinidysk = new Infinidysk();
  const indexer = new Indexer(usenet);
  infinidysk.url = `http://127.0.0.1:${await listen(infinidysk.server)}`;
  indexer.url = `http://127.0.0.1:${await listen(indexer.server)}`;

  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usenetstreamer-world-'));
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    PATH: process.env.PATH,
    PORT: String(port),
    CONFIG_DIR: configDir,
    NZB_CACHE_DIR: path.join(configDir, 'nzb'),
    ADDON_BASE_URL: base,
    ADDON_SHARED_SECRET: ADMIN,
    ADDON_STREAM_TOKEN: TOKEN,
    NZBDAV_URL: infinidysk.url,
    NZBDAV_WEBDAV_URL: infinidysk.url,
    NZBDAV_API_KEY: 'infinidysk-key',
    NEWZNAB_ENABLED: 'true',
    NEWZNAB_ENDPOINT_01: indexer.url,
    NEWZNAB_API_KEY_01: 'key-one',
    NEWZNAB_NAME_01: 'One',
    NEWZNAB_INDEXER_ENABLED_01: 'true',
    NEWZNAB_PAID_01: 'true',
    NZB_TRIAGE_NNTP_HOST: usenet.nntpConfig.host,
    NZB_TRIAGE_NNTP_PORT: String(usenet.nntpConfig.port),
    ...settings,
  };
  const child = spawn(process.execPath, ['--require', path.join(__dirname, 'offline.js'), 'server.js'], { cwd: ROOT, env });
  let log = '';
  const isUp = new Promise((resolve, reject) => {
    const read = (chunk) => {
      log += chunk;
      // The capabilities of the indexer decide how it is searched.
      if (log.includes('Addon running at') && log.includes('Startup caps loaded')) resolve();
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('exit', (code) => reject(new Error(`server.js stopped (${code}):\n${log.slice(-3000)}`)));
  });
  isUp.catch(() => {});
  t.after(async () => {
    child.kill('SIGKILL');
    [infinidysk.server, indexer.server].forEach((server) => { server.closeAllConnections?.(); server.close(); });
    usenet.close();
    fs.rmSync(configDir, { recursive: true, force: true });
  });
  await isUp;

  const world = {
    usenet, infinidysk, indexer, base, configDir,
    getLog: () => log,
    async admin(route, body) {
      const response = await fetch(`${base}/admin/api${route}`, {
        method: body ? 'POST' : 'GET',
        headers: { 'x-addon-token': ADMIN, 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
      });
      return { code: response.status, ...(await response.json()) };
    },
    async streams(type, id, profile = '') {
      const response = await fetch(`${base}/${TOKEN}${profile && `/${profile}`}/stream/${type}/${id}.json`);
      return (await response.json()).streams;
    },
    // What a player gets. `file` is the name of the job that the bytes came from.
    async play(url, range = 'bytes=0-', options = {}) {
      const response = await fetch(url, { headers: { range }, ...options });
      const body = await response.text();
      return { status: response.status, body, file: /\[([\w.-]{2,})\]/.exec(body)?.[1] };
    },
  };
  return world;
}

async function until(check, message = 'this never happened', timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(message);
}

module.exports = { startWorld, until, ADMIN, TOKEN };
