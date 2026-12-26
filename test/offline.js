// Loaded ahead of server.js by test/world.js: nothing leaves this machine.
const axios = require('axios');

const metadata = JSON.parse(process.env.TEST_CINEMETA || '{}');
const isLocal = (url) => new URL(url).hostname === '127.0.0.1';

axios.interceptors.request.use((config) => {
  const url = axios.getUri(config);
  if (isLocal(url)) return config;
  const id = /\/meta\/\w+\/([^/]+)\.json/.exec(url)?.[1];
  config.adapter = async () => {
    if (!metadata[id]) throw new Error(`offline: ${url}`);
    return { data: { meta: metadata[id] }, status: 200, statusText: 'OK', headers: {}, config };
  };
  return config;
});
