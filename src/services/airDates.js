// Talk shows, news, soaps, quiz shows and wrestling are released under the day
// they aired ("Jimmy.Fallon.2026.12.16..."), while players ask for a season and
// an episode. This finds that day and what to search for.
const { toBoolean } = require('../utils/config');
const { parseReleaseMetadata } = require('./metadata/releaseParser');
const {
  cleanSearchTitle,
  spellWithoutAccents,
  sanitizeStrictSearchPhrase,
  matchesStrictSearch,
  normaliseTitle,
  titleSimilarityCheck,
} = require('../utils/stringUtils');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DAILY_GENRE = /^(talk|talk[- ]show|news|soap|game[- ]show)$/i;
// Weekly shows that air all year have 52 episodes a season, others at most about 26.
const LONG_SEASON = 40;
const MAX_QUERIES = 3;
const FILLER_WORDS = new Set(['the', 'a', 'an']);

function isEnabled() {
  return toBoolean(process.env.DAILY_SHOWS_ENABLED, true);
}

// The list holds IMDb IDs, or links to IMDb pages.
function isListedShow(imdbId) {
  return (process.env.DAILY_SHOWS_IDS || '').match(/tt\d+/gi)?.some((id) => id.toLowerCase() === imdbId) || false;
}

/**
 * The day an episode aired where the show comes from. Cinemeta gives a time in
 * UTC, which for shows from the United States is 8 hours later than their own: a
 * show at 11 PM lands on the next day. Midnight means "time unknown", plus a
 * second for each further episode of that day to keep them in order.
 */
function toBroadcastDay(released, country) {
  const time = Date.parse(released);
  if (!Number.isFinite(time)) return null;
  const isTimeKnown = !/T00:0\d:/.test(released);
  const isUnitedStates = /^(united states|usa\b)/i.test(country || '');
  return new Date(time - (isTimeKnown && isUnitedStates ? 8 * HOUR_MS : 0)).toISOString().slice(0, 10);
}

/** The episodes of the requested season with their days. */
function listCinemetaSeason(cinemeta, { season }) {
  return (cinemeta?.videos || [])
    .filter((video) => Number(video.season) === season)
    .map((video) => ({
      episode: Number(video.episode ?? video.number),
      day: toBroadcastDay(video.released || video.firstAired, cinemeta.country),
    }));
}

/**
 * Cinemeta comes first: players number episodes the way it does, and TMDb puts a
 * show that airs after midnight on the next day. Only an ID from TMDb itself
 * follows TMDb's numbering, so there a day that is far off belongs to another
 * episode.
 */
function findAirDate({ requestedEpisode, tmdb, cinemeta, usesTmdbNumbering = false }) {
  const tmdbDay = tmdb?.airDate || null;
  const cinemetaDay = listCinemetaSeason(cinemeta, requestedEpisode)
    .find(({ episode }) => episode === requestedEpisode.episode)?.day;
  if (!cinemetaDay || !tmdbDay) return cinemetaDay || tmdbDay;
  const daysApart = Math.abs(Date.parse(cinemetaDay) - Date.parse(tmdbDay)) / DAY_MS;
  return usesTmdbNumbering && daysApart > 1 ? tmdbDay : cinemetaDay;
}

function isDailyShow({ imdbId = null, requestedEpisode: { season }, tmdb = null, cinemeta = null }) {
  if (isListedShow(imdbId)) return true;
  // Only shows without real seasons use the year as the season.
  if (season >= 1900) return true;
  const genres = [...(tmdb?.genres || []), ...(cinemeta?.genres || cinemeta?.genre || [])];
  if (genres.some((genre) => DAILY_GENRE.test(genre))) return true;
  if (genres.includes('Animation')) return false;
  const countEpisodes = (number) => Math.max(
    tmdb?.seasonSizes?.get(number) || 0,
    (cinemeta?.videos || []).filter((video) => Number(video.season) === number).length,
  );
  // A season that just began is still short. Season 0 is the list of specials.
  return [season, season - 1].some((number) => number > 0 && countEpisodes(number) >= LONG_SEASON);
}

function getWords(title) {
  const words = sanitizeStrictSearchPhrase(title).split(' ');
  const telling = words.filter((word) => !FILLER_WORDS.has(word));
  return telling.length > 0 ? telling : words;
}
const containsAll = (words, others) => others.every((word) => words.includes(word));

function isSameShow(words, mainWords) {
  if (words.join('') === mainWords.join('')) return true; // "NewsHour" and "News Hour"
  return containsAll(words, mainWords) || (words.length > 1 && containsAll(mainWords, words));
}

// Late-night releases go by the host: "The Tonight Show Starring Jimmy Fallon"
// is "Jimmy.Fallon", "Jimmy Kimmel Live!" is "Jimmy.Kimmel".
function getShortName(title) {
  const match = title.match(/\b(?:starring|with)\s+(\S+\s+\S.*)$/i) || title.match(/^(\S+\s+\S+)\s+live\W*$/i);
  return match ? match[1] : null;
}

/** All names a release of the show can have. */
function collectNames({ title, tmdb, cinemeta }) {
  const names = new Map();
  const add = (name, language) => spellWithoutAccents(name, language).forEach((spelling) => {
    const cleaned = cleanSearchTitle(spelling, language);
    if (/[a-z]{2}/i.test(cleaned) && !/[^\x00-\x7F]/.test(cleaned)) names.set(cleaned.toLowerCase(), cleaned);
  });
  add(title);
  (tmdb?.titles || []).forEach((entry) => add(entry.title, entry.language));
  add(tmdb?.originalTitle, tmdb?.originalLanguage);
  add(cinemeta?.name);

  // TMDb lists versions from other countries there too, so a name has to extend
  // one of the names above or be a part of it. One word is too little to go by.
  const mainNames = [...names.values()];
  (tmdb?.alternativeTitles || [])
    .filter((name) => mainNames.some((main) => isSameShow(getWords(name), getWords(main))))
    .forEach((name) => add(name));
  mainNames.forEach((name) => add(getShortName(name)));
  return [...names.values()];
}

// Indexers look for all words, so a name that contains another one finds nothing more.
function pickSearchNames(names) {
  const picked = [];
  [...names]
    .map((name) => ({ name, words: getWords(name) }))
    .sort((a, b) => a.words.length - b.words.length)
    .forEach(({ name, words }) => {
      if (!picked.some((shorter) => containsAll(words, shorter.words))) picked.push({ name, words });
    });
  return picked.slice(0, MAX_QUERIES).map(({ name }) => name);
}

/**
 * What to search for to find an episode by its air date.
 * @param {object} show
 * @param {string} show.title
 * @param {{season: number, episode: number}} show.requestedEpisode
 * @param {object|null} show.tmdb - result of tmdb.getMetadataAndTitles
 * @param {object|null} show.cinemeta - series meta from Cinemeta
 * @param {boolean} [show.usesTmdbNumbering]
 * @returns {{airDate: string, dateQuery: string, names: string[], queries: string[], onlyEpisode: object|null}|null}
 *   null when the day is unknown or still to come; `onlyEpisode` is the requested
 *   one when the day has several
 */
function buildAirDateSearch(show) {
  const airDate = findAirDate(show);
  // Somewhere on earth it is tomorrow already.
  if (!airDate || Date.parse(airDate) > Date.now() + DAY_MS) return null;
  const names = collectNames(show);
  const dateQuery = airDate.replace(/-/g, ' ');
  const { requestedEpisode, cinemeta } = show;
  const isSharedDay = listCinemetaSeason(cinemeta, requestedEpisode).filter(({ day }) => day === airDate).length > 1;
  return {
    airDate,
    dateQuery,
    names,
    queries: pickSearchNames(names).map((name) => `${name} ${dateQuery}`),
    onlyEpisode: isSharedDay ? requestedEpisode : null,
  };
}

// A release can count its episodes in other seasons than the player, so only a
// number from the same season says that it is another episode.
function isOtherEpisode(release, { season, episode }) {
  return release.episodeCount === 1 && release.episode !== episode
    && (release.seasonCount === 0 || release.season === season);
}

/**
 * Is this the release that an air date search looks for? Results of a search by
 * ID need no `checkName`: the indexer has already tied them to the show.
 */
function isReleaseOfDay(releaseTitle, { airDate, names, onlyEpisode }, { checkName }) {
  const release = parseReleaseMetadata(releaseTitle);
  if (release.airDate !== airDate) return false;
  if (onlyEpisode && isOtherEpisode(release, onlyEpisode)) return false;
  const { parsedTitle } = release;
  return !checkName || names.some((name) => {
    const phrase = sanitizeStrictSearchPhrase(name);
    return normaliseTitle(parsedTitle) === normaliseTitle(name) // "FridayNight" and "Friday Night"
      || (matchesStrictSearch(parsedTitle, phrase) && titleSimilarityCheck(parsedTitle, name))
      // Wrestling shows sometimes share an evening: "Dynamite and Collision".
      || sanitizeStrictSearchPhrase(parsedTitle).startsWith(`${phrase} and `);
  });
}

/**
 * Some indexers answer a request for season 2025, episode 17 with whatever aired
 * on a 17th. A day in the name that is not the requested one gives them away.
 */
function isReleaseOfOtherDay(releaseTitle, { airDate }) {
  const releaseDay = parseReleaseMetadata(releaseTitle).airDate;
  return Boolean(releaseDay) && Math.abs(Date.parse(releaseDay) - Date.parse(airDate)) > DAY_MS;
}

module.exports = {
  isEnabled,
  isDailyShow,
  buildAirDateSearch,
  isReleaseOfDay,
  isReleaseOfOtherDay,
};
