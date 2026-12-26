// How to fetch an .nzb: which proxy to go through and which User-Agent to send.
// Every NZB download must use this, so none can bypass the indexer's proxy.

const axios = require('axios');
const { getDownloadUserAgentForIndexer, getProxyForIndexer, findIndexerIdByUrl } = require('./newznab');
const { getManagerProxy } = require('./indexer');
const { proxiedGet } = require('../utils/proxyAgent');

/**
 * @param {object} grab
 * @param {string|null} grab.indexerId  slug/dedupeKey/display name of the source.
 *   Without one, the link's host decides: a grab that lost its indexer id must
 *   not fall back to a direct connection.
 * @param {string} grab.downloadUrl
 * @returns {{proxy: string, userAgent: string}} proxy is '' for a direct connection.
 */
function resolveDownloadRoute({ indexerId = null, downloadUrl }) {
  const identifier = String(indexerId ?? '').trim() || findIndexerIdByUrl(downloadUrl);
  // null = no direct indexer matches, so the link came from the indexer manager.
  // '' = this indexer has no proxy, and must not inherit the manager's.
  const rowProxy = getProxyForIndexer(identifier);
  return {
    proxy: (rowProxy === null ? getManagerProxy() : rowProxy) || '',
    userAgent: getDownloadUserAgentForIndexer(identifier),
  };
}

// Far more than the NZB of any release.
const MAX_NZB_BYTES = 200 * 1024 * 1024;

/**
 * GET an .nzb along its route. With a proxy, redirects are followed by hand and
 * the proxy is applied to every hop: managers redirect to the real indexer, and
 * axios would follow that directly. A broken proxy setting throws.
 */
function fetchNzb(downloadUrl, route, axiosConfig) {
  const config = { maxContentLength: MAX_NZB_BYTES, ...axiosConfig };
  return route.proxy
    ? proxiedGet(downloadUrl, route.proxy, config)
    : axios.get(downloadUrl, config);
}

module.exports = { resolveDownloadRoute, fetchNzb };
