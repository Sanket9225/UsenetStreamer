// Loaded ahead of server.js by test/world.js: nothing leaves this machine.
const axios = require('axios');

const metadata = JSON.parse(process.env.TEST_CINEMETA || '{}');
const tmdb = JSON.parse(process.env.TEST_TMDB || '{}'); // by path and language, such as "/movie/7 de-DE"
const isLocal = (url) => new URL(url).hostname === '127.0.0.1';

axios.interceptors.request.use((config) => {
  const url = axios.getUri(config);
  if (isLocal(url)) return config;
  const { hostname, pathname, searchParams } = new URL(url);
  const id = /\/meta\/\w+\/([^/]+)\.json/.exec(url)?.[1];
  const data = hostname === 'api.themoviedb.org'
    ? tmdb[[pathname.slice(2), searchParams.get('language')].filter(Boolean).join(' ')]
    : metadata[id] && { meta: metadata[id] };
  config.adapter = async () => {
    if (!data) throw new Error(`offline: ${url}`);
    return { data, status: 200, statusText: 'OK', headers: {}, config };
  };
  return config;
});
