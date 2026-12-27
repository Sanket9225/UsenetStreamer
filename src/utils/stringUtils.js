const TITLE_SIMILARITY_THRESHOLD = 0.85;

// Release names have no accents. Most letters just lose theirs, but German, Danish
// and Norwegian names mostly write these as two letters ("Plötzlich" → "Ploetzlich").
// Other languages never do: the Swedish "Män" is "Man".
const TWO_LETTER_SPELLINGS = { 'Ä': 'Ae', 'ä': 'ae', 'Ö': 'Oe', 'ö': 'oe', 'Ü': 'Ue', 'ü': 'ue', 'Ø': 'Oe', 'ø': 'oe', 'Å': 'Aa', 'å': 'aa' };
const TWO_LETTER_LANGUAGES = new Set(['de', 'da', 'no', 'nb', 'nn']);

// NFD splits "é" into a letter and an accent, but not these.
const PLAIN_LETTERS = {
  'ß': 'ss', 'ẞ': 'Ss', 'Æ': 'Ae', 'æ': 'ae', 'Œ': 'Oe', 'œ': 'oe', 'Ø': 'O', 'ø': 'o',
  'Ł': 'L', 'ł': 'l', 'Đ': 'D', 'đ': 'd', 'Ð': 'D', 'ð': 'd', 'Þ': 'Th', 'þ': 'th', 'ı': 'i',
};

// The word "&" expands to depends on the title's language, the way release names
// spell it out (Dutch "en", German "und", French "et", …). Falls back to English
// "and" when the language is unknown, preserving the previous behaviour.
const AMPERSAND_MAP = { nl: 'en', de: 'und', fr: 'et', es: 'y', it: 'e', pt: 'e', en: 'and' };

const languageCode = (lang) => String(lang || '').slice(0, 2).toLowerCase();

function ampersandWord(lang) {
  return AMPERSAND_MAP[languageCode(lang)] || 'and';
}

// "Café" → "Cafe", "Über" → "Uber", "Łódź" → "Lodz"
function stripAccents(text) {
  return String(text || '')
    .replace(/[ßẞÆæŒœØøŁłĐđÐðÞþı]/g, (letter) => PLAIN_LETTERS[letter])
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

// The same, but "Über" → "Ueber".
function foldAccents(text) {
  // NFC first: a title can arrive with the letter and its dots already split.
  return stripAccents(String(text || '').normalize('NFC').replace(/[ÄäÖöÜüØøÅå]/g, (letter) => TWO_LETTER_SPELLINGS[letter]));
}

/**
 * The ways a release name can spell a title without its accents, the usual one
 * first. Without a language, both are possible.
 */
function spellWithoutAccents(text, lang) {
  const plain = stripAccents(text);
  if (lang && !TWO_LETTER_LANGUAGES.has(languageCode(lang))) return [plain];
  return [...new Set([foldAccents(text), plain])];
}

/** What is left of a title for a text search. Letters of other alphabets are dropped. */
function normalizeToAscii(text) {
  return stripAccents(text).replace(/[^\x00-\x7F]/g, '').trim();
}

function sanitizeStrictSearchPhrase(text, lang) {
  if (!text) return '';
  return spellWithoutAccents(text, lang)[0]
    .replace(/&/g, ` ${ampersandWord(lang)} `)
    // Treat separators — including slash/backslash — as a single space so a
    // title like "A/B" tokenizes as ["a","b"] (matching dotted release names
    // "A.B...") instead of collapsing into "ab".
    .replace(/[\.\-_:/\\\s]+/g, ' ')
    // Accents are already folded above, so drop the À-ÿ allowance — any leftover
    // non-ASCII letter is removed, matching the ASCII query sent to indexers.
    .replace(/[^\w\s]/g, '')
    .toLowerCase()
    .trim();
}

// Turn a human/metadata title (e.g. a TMDb title) into the token string we send
// to indexers/Easynews for a TEXT search. Release names are whitespace/dot
// separated alphanumerics, so a punctuated title like
//   "A Title, Part 1 & 2 (Director's Cut)"
// must become
//   "A Title Part 1 and 2 Directors Cut"
// or the indexer returns nothing. Rules:
//   - accents are removed the way releases in that language do it
//   - apostrophes are REMOVED, not spaced ("Director's" → "Directors", not "Director s")
//   - "&" → language-specific word ("and"/"en"/"und"/… via ampersandWord)
//   - every other punctuation/symbol → space ("A/B" → "A B",
//     commas, parens, colons, dots, hyphens, music glyphs, …)
//   - collapse whitespace; case is preserved (indexer text search is
//     case-insensitive). The result lines up with sanitizeStrictSearchPhrase so
//     the query we send and the phrase we match on stay consistent.
function cleanSearchTitle(title, lang) {
  if (!title) return '';
  return spellWithoutAccents(title, lang)[0]
    .replace(/['‘’ʼ]/g, '') // straight/curly/modifier apostrophes → removed
    .replace(/&/g, ` ${ampersandWord(lang)} `)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')          // any other punctuation/symbol → space
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesStrictSearch(title, strictPhrase) {
  if (!strictPhrase) return true;
  return spellWithoutAccents(title).some((spelling) => phraseMatches(sanitizeStrictSearchPhrase(spelling), strictPhrase));
}

function phraseMatches(candidate, strictPhrase) {
  if (!candidate) return false;
  if (candidate === strictPhrase) return true;
  const candidateTokens = candidate.split(' ').filter(Boolean);
  const phraseTokens = strictPhrase.split(' ').filter(Boolean);
  if (phraseTokens.length === 0) return true;

  // Nothing before first query token, nothing after last query token, gaps allowed in between
  if (candidateTokens[0] !== phraseTokens[0]) return false;
  if (candidateTokens[candidateTokens.length - 1] !== phraseTokens[phraseTokens.length - 1]) return false;
  // Remaining tokens must appear in order, gaps allowed
  let candidateIdx = 1;
  for (let i = 1; i < phraseTokens.length; i += 1) {
    const token = phraseTokens[i];
    let found = false;
    while (candidateIdx < candidateTokens.length) {
      if (candidateTokens[candidateIdx] === token) {
        found = true;
        candidateIdx += 1;
        break;
      }
      candidateIdx += 1;
    }
    if (!found) return false;
  }
  return true;
}

function normaliseTitle(text, lang) {
  if (!text) return '';
  return spellWithoutAccents(String(text).replace(/&/g, ampersandWord(lang)), lang)[0]
    .replace(/[^\p{L}\p{N}]/gu, '')   // strip ALL non-alphanumeric
    .toLowerCase();
}

function levenshteinDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost
      );
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

function levenshteinRatio(a, b) {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshteinDistance(a, b) / maxLen;
}

function titleSimilarityCheck(candidateParsedTitle, queryParsedTitle) {
  if (!candidateParsedTitle || !queryParsedTitle) return true;
  const queries = spellWithoutAccents(queryParsedTitle).map((spelling) => normaliseTitle(spelling));
  return spellWithoutAccents(candidateParsedTitle).some((spelling) => {
    const candidate = normaliseTitle(spelling);
    return queries.some((query) => !candidate || !query || levenshteinRatio(candidate, query) >= TITLE_SIMILARITY_THRESHOLD);
  });
}

module.exports = {
  TITLE_SIMILARITY_THRESHOLD,
  stripAccents,
  spellWithoutAccents,
  normalizeToAscii,
  ampersandWord,
  sanitizeStrictSearchPhrase,
  cleanSearchTitle,
  matchesStrictSearch,
  normaliseTitle,
  levenshteinDistance,
  levenshteinRatio,
  titleSimilarityCheck,
};
