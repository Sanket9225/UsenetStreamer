// Remembers which file a link is playing.
//
// A player fetches a video in many pieces, and every piece has to come from the
// same file: byte 1,000,000 of another release is a different moment in another
// container. A Smart Play link picks its release when playback starts, and a
// release that does not play is replaced by another one, so the pieces that
// follow have to be told which file that was.
//
// Links belong to a profile: a release one profile fell back to may be one that
// another profile's settings rule out.

const PIN_TTL_MS = 72 * 60 * 60 * 1000;
const MAX_PINS = 1000;

const pins = new Map(); // key -> { file, contentKey, usedAt, playingOnly }

function buildPinKey(contentKey, link = 'smartplay') {
  return `${contentKey}|${link}`;
}

/**
 * @param {string} key
 * @param {object} [options]
 * @param {boolean} [options.isStart] - Playback starts, so another file may still be picked.
 * @returns {object|null} the file given to set()
 */
function get(key, { isStart = false } = {}) {
  const pin = pins.get(key);
  if (!pin) return null;
  // Re-inserting keeps the map in order of use.
  pins.delete(key);
  if (Date.now() - pin.usedAt > PIN_TTL_MS) return null;
  pin.usedAt = Date.now();
  pins.set(key, pin);
  return isStart && pin.playingOnly ? null : pin.file;
}

function set(key, contentKey, file) {
  pins.delete(key);
  pins.set(key, { file, contentKey, usedAt: Date.now(), playingOnly: false });
  if (pins.size > MAX_PINS) pins.delete(pins.keys().next().value);
}

// Forgets a file that does not play, unless another one has taken its place.
function remove(key, file) {
  if (pins.get(key)?.file === file) pins.delete(key);
}

/**
 * After a change of settings, what is playing goes on, and the next start picks
 * again.
 * @param {string|null} [profileName] - only the links of this profile
 */
function settingsChanged(profileName = null) {
  for (const pin of pins.values()) {
    if (!profileName || pin.contentKey.endsWith(`:${profileName}`)) pin.playingOnly = true;
  }
}

module.exports = { buildPinKey, get, set, remove, settingsChanged, PIN_TTL_MS, MAX_PINS };
