const { withEnv } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert');
const {
  isDailyShow, buildAirDateSearch, isReleaseOfDay, isReleaseOfOtherDay,
} = require('../src/services/airDates');

const EPISODE = { season: 14, episode: 42 };
const cinemeta = (released, country = 'United States', extra = {}) => ({
  name: 'The Mock Show', country, videos: [{ season: 14, episode: 42, released }], ...extra,
});
const findDay = (show) => buildAirDateSearch({ title: 'The Mock Show', requestedEpisode: EPISODE, ...show })?.airDate;

test('the air date is the day at the place where the show airs', () => {
  // 11:30 PM and 12:30 AM in the United States.
  assert.strictEqual(findDay({ cinemeta: cinemeta('2026-12-17T07:30:00.000Z') }), '2026-12-16');
  assert.strictEqual(findDay({ cinemeta: cinemeta('2026-12-16T08:30:00.000Z') }), '2026-12-16');
  // Midnight stands for an unknown time, here of the second episode that day.
  assert.strictEqual(findDay({ cinemeta: cinemeta('2026-12-16T00:00:01.000Z') }), '2026-12-16');
  assert.strictEqual(findDay({ cinemeta: cinemeta('2026-12-16T03:00:00.000Z', 'Germany') }), '2026-12-16');
});

test('TMDb fills in, and leads only for its own IDs', () => {
  const tmdb = { airDate: '2026-12-17' };
  const sameEpisode = cinemeta('2026-12-16T08:30:00.000Z');
  const otherEpisode = cinemeta('2026-11-02T08:30:00.000Z');
  assert.strictEqual(findDay({ tmdb }), '2026-12-17');
  assert.strictEqual(findDay({ tmdb, cinemeta: sameEpisode }), '2026-12-16');
  assert.strictEqual(findDay({ tmdb, cinemeta: otherEpisode }), '2026-11-02');
  assert.strictEqual(findDay({ tmdb, cinemeta: sameEpisode, usesTmdbNumbering: true }), '2026-12-16');
  assert.strictEqual(findDay({ tmdb, cinemeta: otherEpisode, usesTmdbNumbering: true }), '2026-12-17');
});

test('unknown and future days are not searched', () => {
  assert.strictEqual(buildAirDateSearch({ title: 'The Mock Show', requestedEpisode: EPISODE, tmdb: null, cinemeta: null }), null);
  const nextWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  assert.strictEqual(findDay({ cinemeta: cinemeta(nextWeek) }), undefined);
});

test('daily shows are told by genre, year numbering or the length of a season', () => {
  const isDaily = (show, season = 14) => isDailyShow({ requestedEpisode: { season, episode: 2 }, ...show });
  const sizes = (...entries) => ({ genres: ['Scripted', 'Drama'], seasonSizes: new Map(entries) });
  assert.ok(isDaily({ tmdb: { genres: ['Talk Show', 'Comedy'] } }));
  assert.ok(isDaily({ cinemeta: cinemeta('2026-12-16T00:00:00.000Z', 'Germany', { genres: ['Drama', 'Soap'] }) }));
  assert.ok(isDaily({ tmdb: sizes([2026, 5]) }, 2026));
  assert.ok(isDaily({ tmdb: sizes([14, 52]) }));
  assert.ok(isDaily({ tmdb: sizes([13, 52], [14, 2]) })); // a new season just began
  const videos = Array.from({ length: 52 }, (_, index) => ({ season: 14, episode: index + 1 }));
  assert.ok(isDaily({ cinemeta: { genres: ['Sport'], videos } }));

  assert.ok(!isDaily({ tmdb: sizes([13, 24], [14, 22]) }));
  assert.ok(!isDaily({ tmdb: sizes([0, 90], [1, 10]) }, 1)); // specials
  assert.ok(!isDaily({ tmdb: { genres: ['Animation'], seasonSizes: new Map([[14, 60]]) } }));
  assert.ok(!isDaily({ tmdb: null, cinemeta: null }));
});

test('listed shows count as daily', async () => {
  const isListed = (list, imdbId) => withEnv({ DAILY_SHOWS_IDS: list }, () => isDailyShow({ imdbId, requestedEpisode: EPISODE }));
  for (const list of ['tt0000123', 'tt9, TT0000123', 'https://www.imdb.com/title/tt0000123/?ref_=x']) {
    assert.strictEqual(await isListed(list, 'tt0000123'), true, list);
  }
  for (const list of ['tt00001234', '0000123', 'The Mock Show', '', undefined]) {
    assert.strictEqual(await isListed(list, 'tt0000123'), false, list);
  }
  assert.strictEqual(await isListed('tt0000123', null), false);
});

test('searches use the short names that releases go by', () => {
  const search = (show) => buildAirDateSearch({
    requestedEpisode: EPISODE, tmdb: { airDate: '2026-12-16', ...show.tmdb }, cinemeta: null, title: show.title,
  }).queries;
  assert.deepStrictEqual(search({ title: 'The Mock Show Starring Jane Doe' }), ['Jane Doe 2026 12 16']);
  assert.deepStrictEqual(search({ title: 'Late Mock with John O\'Doe' }), ['John ODoe 2026 12 16']);
  assert.deepStrictEqual(search({ title: 'Jane Doe Live!' }), ['Jane Doe 2026 12 16']);
  // Of the alternative titles only those that belong to this very show.
  const tmdb = { alternativeTitles: ['MBC Mock', 'MockLate', 'Le Show de Mock', 'Late', 'Другое шоу'] };
  assert.deepStrictEqual(search({ title: 'Mock Late', tmdb }), ['MockLate 2026 12 16', 'Mock Late 2026 12 16']);
  // A title in another script leaves only the ID to search for.
  assert.deepStrictEqual(search({ title: '深夜番組' }), []);
});

test('a release has to be of that day, and of that show when found by name', () => {
  const search = { airDate: '2026-12-16', names: ['The Mock Show Starring Jane Doe', 'Jane Doe'], onlyEpisode: null };
  const byName = (title) => isReleaseOfDay(title, search, { checkName: true });
  const byId = (title) => isReleaseOfDay(title, search, { checkName: false });
  assert.ok(byName('Jane.Doe.2026.12.16.Some.Guest.1080p.WEB.h264-GRP'));
  assert.ok(byName('The Mock Show Starring Jane Doe S14E42 2026-12-16 1080p WEB h264-GRP'));
  assert.ok(byName('JaneDoe.2026.12.16.1080p.WEB.h264-GRP'));
  assert.ok(byName('Jane.Doe.and.Late.Mock.2026.12.16.1080p.WEB.h264-GRP'));
  assert.ok(byId('Whatever.2026.12.16.1080p.WEB.h264-GRP'));
  assert.ok(!byName('Whatever.2026.12.16.1080p.WEB.h264-GRP'));
  assert.ok(!byName('Jane.Doe.Overtime.2026.12.16.1080p.WEB.h264-GRP'));
  assert.ok(!byName('Jane.Doe.2026.12.15.Some.Guest.1080p.WEB.h264-GRP'));
  assert.ok(!byName('Jane.Doe.S14E42.1080p.WEB.h264-GRP'));

  assert.ok(isReleaseOfOtherDay('Mock.2026.11.16.1080p.WEB.h264-GRP', search));
  assert.ok(!isReleaseOfOtherDay('Mock.2026.12.17.1080p.WEB.h264-GRP', search)); // time zones
  assert.ok(!isReleaseOfOtherDay('Mock.S14E42.1080p.WEB.h264-GRP', search));
});

test('the episode number tells two episodes of one day apart', () => {
  const videos = [41, 42].map((episode) => ({ season: 14, episode, released: `2026-12-16T00:00:0${episode - 41}.000Z` }));
  const search = buildAirDateSearch({ title: 'Mock Show', requestedEpisode: EPISODE, cinemeta: { country: 'Germany', videos } });
  const isMatch = (title) => isReleaseOfDay(title, search, { checkName: false });
  assert.ok(isMatch('Mock.Show.2026.12.16.E42.1080p.WEB.h264-GRP'));
  assert.ok(isMatch('Mock.Show.2026.12.16.1080p.WEB.h264-GRP'));
  assert.ok(isMatch('Mock.Show.S14E41E42.2026.12.16.1080p.WEB.h264-GRP'));
  assert.ok(isMatch('Mock.Show.S43E07.2026.12.16.1080p.WEB.h264-GRP')); // counts in other seasons
  assert.ok(!isMatch('Mock.Show.2026.12.16.E41.1080p.WEB.h264-GRP'));
  assert.ok(!isMatch('Mock.Show.S14E41.2026.12.16.1080p.WEB.h264-GRP'));
  // With one episode a day the number is of no use, whatever it says.
  const single = { ...search, onlyEpisode: null };
  assert.ok(isReleaseOfDay('Mock.Show.S14E41.2026.12.16.1080p.WEB.h264-GRP', single, { checkName: false }));
});
