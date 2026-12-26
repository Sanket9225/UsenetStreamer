// Parsing utilities for releases, episodes, and titles
const path = require('path');
const { VIDEO_EXTENSIONS } = require('../config/constants');
const { parseTorrentTitle } = require('./lib/parse-torrent-title/index.js');

const posixPath = path.posix;

function normalizeReleaseTitle(title) {
  if (title === undefined || title === null) return '';
  const raw = title.toString().trim();
  if (!raw) return '';

  let working = raw.replace(/\.(nzb|zip)$/i, '');
  working = working
    .replace(/[._-]+/g, ' ')
    .replace(/['"`]+/g, ' ')
    .replace(/[()\[\]{}]/g, ' ')
    .replace(/[^a-z0-9\s]+/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .toLowerCase();

  return working;
}

function parseRequestedEpisode(type, id, query = {}) {
  if (type !== 'series') return null;

  // The links we hand out carry the episode that was searched for. The ID can
  // say something else: kitsu:123:5 is not season 123.
  if (query.season && query.episode) {
    const season = Number(query.season);
    const episode = Number(query.episode);
    if (Number.isFinite(season) && Number.isFinite(episode)) return { season, episode };
  }

  // Use the last two segments as season and episode (handles tmdb:<id>:S:E).
  const parts = String(id || '').split(':');
  if (parts.length >= 2) {
    const season = Number(parts[parts.length - 2]);
    const episode = Number(parts[parts.length - 1]);
    if (Number.isFinite(season) && Number.isFinite(episode)) {
      return { season, episode };
    }
  }

  return null;
}

function isVideoFileName(fileName = '') {
  if (!fileName) return false;
  const ext = posixPath.extname(fileName.toLowerCase());
  return VIDEO_EXTENSIONS.has(ext);
}

// The parser reads one range. This finds the episode in S01E03.S01E04 as well.
function namesEpisode(name, { season, episode }) {
  return new RegExp(`s0*${season}[ ._-]*e0*${episode}(?!\\d)|(?<!\\d)0*${season}x0*${episode}(?!\\d)`, 'i').test(name);
}

/**
 * What a release or file name says about an episode.
 * @returns {{matches: boolean, seasons: number[], episodes: number[]}}
 *   The numbers in the name; empty when it has none.
 */
function readEpisode(name, requestedEpisode) {
  const { season, episode } = requestedEpisode;
  let parsed = {};
  try {
    parsed = parseTorrentTitle(String(name || '')) || {};
  } catch { /* a name nobody can read has no numbers */ }
  const { seasons = [], episodes = [] } = parsed;
  return {
    seasons,
    episodes,
    matches: namesEpisode(name, requestedEpisode) || (seasons.includes(season) && episodes.includes(episode)),
  };
}

/**
 * True when a release says it holds another episode of the requested season.
 * Season packs, and names that count in another way, are not judged.
 */
function isOtherEpisode(title, requestedEpisode) {
  if (!Number.isFinite(requestedEpisode?.season) || !Number.isFinite(requestedEpisode?.episode)) return false;
  if (namesEpisode(title, requestedEpisode)) return false; // most of them, without a full parse
  const { matches, seasons, episodes } = readEpisode(title, requestedEpisode);
  return !matches && episodes.length > 0 && seasons.length === 1 && seasons[0] === requestedEpisode.season;
}

/**
 * Picks the video to play: the requested episode, or the largest file when the
 * names do not tell the episodes apart.
 * @param {{name: string, size: number}[]} files
 * @returns {object|null} null when every file is another episode
 */
function pickEpisodeFile(files, requestedEpisode) {
  const largest = (list) => list.reduce((best, file) => (!best || file.size > best.size ? file : best), null);
  if (!Number.isFinite(requestedEpisode?.season) || !Number.isFinite(requestedEpisode?.episode)) return largest(files);

  const { season, episode } = requestedEpisode;
  const matching = [];
  const unclear = [];
  const others = new Map(); // numbers in the name → files
  files.forEach((file) => {
    const { matches, seasons, episodes } = readEpisode(file.name, requestedEpisode);
    // "Show - 05" counts from the first season on, so it only tells for that one.
    const isClear = episodes.length > 0 && (seasons.length > 0 || season === 1);
    if (matches || (isClear && seasons.length === 0 && episodes.includes(episode))) {
      matching.push(file);
    } else if (!isClear) {
      unclear.push(file);
    } else {
      const key = `${seasons}|${episodes}`;
      others.set(key, [...(others.get(key) || []), file]);
    }
  });
  if (matching.length > 0) return largest(matching);
  if (unclear.length > 0) return largest(unclear);
  // One episode, numbered in another way than the request.
  return others.size === 1 ? largest([...others.values()][0]) : null;
}

function normalizeNzbdavPath(pathValue) {
  if (!pathValue) return '/';
  const normalized = pathValue.replace(/\\/g, '/');
  return normalized.startsWith('/') ? normalized : `/${normalized}`;
}

function inferMimeType(fileName) {
  if (!fileName) return 'application/octet-stream';
  const VIDEO_MIME_MAP = new Map([
    ['.mp4', 'video/mp4'],
    ['.m4v', 'video/mp4'],
    ['.mkv', 'video/x-matroska'],
    ['.webm', 'video/webm'],
    ['.avi', 'video/x-msvideo'],
    ['.mov', 'video/quicktime'],
    ['.wmv', 'video/x-ms-wmv'],
    ['.flv', 'video/x-flv'],
    ['.ts', 'video/mp2t'],
    ['.m2ts', 'video/mp2t'],
    ['.mts', 'video/mp2t'],
    ['.mpg', 'video/mpeg'],
    ['.mpeg', 'video/mpeg'],
  ]);
  const ext = posixPath.extname(fileName.toLowerCase());
  return VIDEO_MIME_MAP.get(ext) || 'application/octet-stream';
}

function normalizeIndexerToken(value) {
  if (value === undefined || value === null) return null;
  const token = String(value).trim().toLowerCase();
  return token.length > 0 ? token : null;
}

function nzbMatchesIndexer(result, tokenSet) {
  if (!tokenSet || tokenSet.size === 0) return true;
  const idToken = normalizeIndexerToken(result?.indexerId);
  if (idToken && tokenSet.has(idToken)) return true;
  const nameToken = normalizeIndexerToken(result?.indexer);
  if (nameToken && tokenSet.has(nameToken)) return true;
  return false;
}

function cleanSpecialSearchTitle(rawTitle) {
  if (!rawTitle) return '';
  const noiseTokens = new Set([
    'mb', 'gb', 'kb', 'tb', 'xxx', 'hevc', 'x265', 'x264', 'h265', 'h264',
    'hdr', 'dv', 'uhd', 'web', 'webdl', 'web-dl', 'webrip', 'bluray', 'bdrip',
    'remux', 'prt', 'aac', 'ddp', 'ddp5', 'ddp5.1', 'ddp51', 'atmos', 'dts'
  ]);
  const removeEverywherePatterns = [
    /^\d+(mb|gb|kb|tb)$/i,
    /^[0-9]{3,4}p$/i,
    /^s\d{2}e\d{2}$/i,
    /^\d+x\d+$/,
    /^x?26[45]$/i,
    /^h26[45]$/i
  ];

  const normalizeChunk = (value) =>
    value
      .replace(/[\[\](){}]/g, ' ')
      .replace(/[._]/g, ' ')
      .replace(/[:\-–—]/g, ' ')
      .replace(/[^a-z0-9\s]/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const normalized = normalizeChunk(rawTitle);
  if (!normalized) return '';

  const tokens = normalized.split(' ');
  const filteredTokens = [];
  let contentStarted = false;

  const isRemovableToken = (token, phase) => {
    const lower = token.toLowerCase();
    if (!lower) return true;
    if (noiseTokens.has(lower)) return true;
    if (/^\d+$/.test(lower)) return true;
    if (removeEverywherePatterns.some((pattern) => pattern.test(lower))) return true;
    if (phase === 'prefix') {
      if (/^\d{1,3}mb$/i.test(lower)) return true;
      if (/^\d{1,4}$/.test(lower)) return true;
    }
    return false;
  };

  for (const token of tokens) {
    if (!token) continue;
    if (!contentStarted && isRemovableToken(token, 'prefix')) {
      continue;
    }
    contentStarted = true;
    if (isRemovableToken(token, 'anywhere')) {
      continue;
    }
    filteredTokens.push(token);
  }

  if (filteredTokens.length === 0) {
    filteredTokens.push(tokens[tokens.length - 1]);
  }

  return normalizeChunk(filteredTokens.join(' '));
}

function stripTrailingSlashes(url) {
  return url.replace(/\/+$/, '');
}

function parseFilterList(value) {
  if (!value) return [];
  const list = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : [];
  return list
    .map((item) => (item === undefined || item === null ? '' : String(item).trim()))
    .filter((item) => item.length > 0);
}

function parseFilterSet(value) {
  const list = parseFilterList(value);
  return new Set(list.map((item) => item.toLowerCase()));
}

module.exports = {
  normalizeReleaseTitle,
  parseRequestedEpisode,
  isVideoFileName,
  isOtherEpisode,
  pickEpisodeFile,
  normalizeNzbdavPath,
  inferMimeType,
  normalizeIndexerToken,
  nzbMatchesIndexer,
  cleanSpecialSearchTitle,
  stripTrailingSlashes,
  parseFilterList,
  parseFilterSet,
  normalizeResolutionToken,
};

function normalizeResolutionToken(token) {
  if (!token) return null;
  const lower = token.toLowerCase();
  if (lower === '4k' || lower === 'uhd' || lower === '2160p') return '4k';
  if (lower === '8k' || lower === '4320p') return '8k';
  return lower;
}
