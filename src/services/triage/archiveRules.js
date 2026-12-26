// What a streaming server can play from an archive, judged by entry names and
// storage flags alone.
//
// The rules follow Infinidysk (https://github.com/infinidysk/infinidysk), which
// serves the bytes straight from the Usenet articles:
//  - Archive members must be stored. One compressed member fails the whole
//    import, unless it is a file the import leaves out anyway.
//  - Stored RAR and 7z archives inside a stored archive are opened too.
//  - ZIP archives are never opened.
//  - Disc images and disc folders import at best, but no player can use them.

const { isVideoFileName } = require('../../utils/parsers');

// Archives inside archives, counted from the posted one.
const MAX_NESTED_DEPTH = 3;
const SAMPLE_ENTRY_LIMIT = 5;

const ISO_FILE_EXTENSIONS = ['.iso', '.m2ts', '.mts'];

// Left out of an import, so it does not matter how they are packed.
const IGNORED_ENTRY_RE = /\.(?:par2|nfo|sfv|srr|srs|exe|scr|bat|cmd|com|lnk|url|vbs|ps1)$|\.unpack\.|unpack\.mkv$/i;

const SAMPLE_FOLDER_RE = /(?:^|[\\/])(?:samples?|proof)[\\/]/i;
const SAMPLE_WORD_RE = /(?:^|[^a-z0-9])sample(?:[^a-z0-9]|$)/i;

// Numbered m2ts files are Blu-ray STREAM clips (00004.m2ts), not a playable video.
const BLURAY_STREAM_CLIP_RE = /(?:^|[\\/])\d{3,5}\.m2ts$/i;

// Actual media that is not video — NOT companion files such as subtitles.
const NON_VIDEO_MEDIA_EXTENSIONS = new Set([
  '.mp3', '.flac', '.wav', '.aac', '.ogg', '.wma', '.ape', '.opus', '.m4a', '.alac',
  '.dsf', '.dff', '.wv', // lossless audio
  '.pdf', '.epub', '.mobi', '.azw3', '.cbr', '.cbz', // ebooks/comics
]);

function isArchiveEntryName(name) {
  return /\.(?:rar|[r-z]\d{2}|7z|7z\.\d{2,3})$/i.test(name || '');
}

function isIsoFileName(name) {
  const lower = (name || '').toLowerCase();
  return ISO_FILE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function isBlurayStreamClip(name) {
  return BLURAY_STREAM_CLIP_RE.test(name || '');
}

function isDiscStructurePath(name) {
  if (!name) return false;
  const lower = name.toLowerCase().replace(/\\/g, '/');
  return /\b(?:bdmv|video_ts)\//.test(lower)
    || /\.(?:bdjo|clpi|mpls|bup|ifo|vob)$/.test(lower)
    || isBlurayStreamClip(lower);
}

function isPlayableVideoName(name) {
  return Boolean(name)
    && isVideoFileName(name)
    && !SAMPLE_WORD_RE.test(name)
    && !SAMPLE_FOLDER_RE.test(name)
    && !isBlurayStreamClip(name);
}

function isNonVideoMediaFile(name) {
  const dot = (name || '').lastIndexOf('.');
  return dot >= 0 && NON_VIDEO_MEDIA_EXTENSIONS.has(name.slice(dot).toLowerCase());
}

// Bytes that Infinidysk requires at the start of a video. A file that fails
// this is damaged, scrambled or not what its name says, and is refused.
const CONTAINER_CHECKS = {
  mkv: (b) => b.readUInt32BE(0) === 0x1A45DFA3,
  mp4: (b) => {
    const size = b.readUInt32BE(0);
    return (size >= 8 || size <= 1) && b.subarray(4, 8).every((c) => c >= 0x20 && c <= 0x7E);
  },
  ts: (b) => b[0] === 0x47 && b[188] === 0x47,
  m2ts: (b) => b[4] === 0x47 && b[196] === 0x47,
};
Object.assign(CONTAINER_CHECKS, {
  webm: CONTAINER_CHECKS.mkv,
  m4v: CONTAINER_CHECKS.mp4,
  mov: CONTAINER_CHECKS.mp4,
  mts: CONTAINER_CHECKS.m2ts,
});
const CONTAINER_CHECK_BYTES = 197;

function startsLikeItsContainer(name, start) {
  const check = CONTAINER_CHECKS[(name || '').split('.').pop().toLowerCase()];
  return !check || start.length < CONTAINER_CHECK_BYTES || check(start);
}

// Results of an inner archive that settle the outer one, too.
const FATAL_INNER_STATUSES = new Set([
  'rar-compressed',
  'rar-encrypted',
  'rar-encrypted-headers-decrypt-fail',
  'rar-disc-structure',
  'rar-iso-image',
]);

/**
 * Collects the entries of one archive and says whether it can be played.
 *
 * @param {object} options
 * @param {string|null} options.password  the NZB's archive password
 * @param {(entry: object) => ({status: string, details?: object}|null)} options.inspectInner
 *   Looks into an archive stored inside this one; null when its data is out of reach.
 */
// Archives inside an archive that are opened. The first article of a release
// reaches one at most.
const MAX_INNER_ARCHIVES = 3;

function createEntryScan({ password = null, format, inspectInner = () => null }) {
  const sampleEntries = [];
  const innerArchives = [];
  let entryCount = 0;
  let lastEntry = '';
  let lastSize = 0;
  let unknownEntry = null;
  let videoName = null;
  let sampleName = null;
  let otherMedia = false;

  const result = (status, details = {}) => ({ status, details: { format, ...details, sampleEntries } });

  return {
    /**
     * @param {{name: string, stored: boolean, size?: number, method?: number, encrypted?: boolean, dataOffset?: number|null}} entry
     * @returns a final result when this entry alone settles it, otherwise null
     */
    add(entry) {
      const { name } = entry;
      entryCount += 1;
      lastEntry = name;
      lastSize = entry.size || 0;
      if (sampleEntries.length < SAMPLE_ENTRY_LIMIT && !sampleEntries.includes(name)) sampleEntries.push(name);

      if (isIsoFileName(name)) return result('rar-iso-image', { name });
      if (isDiscStructurePath(name)) return result('rar-disc-structure', { name });
      if (IGNORED_ENTRY_RE.test(name)) return null;
      if (!entry.stored) return result('rar-compressed', { name, method: entry.method });
      if (entry.encrypted && !password) return result('rar-encrypted', { name, reason: 'no-password' });

      if (isArchiveEntryName(name)) {
        innerArchives.push(entry);
      } else if (isVideoFileName(name) && !SAMPLE_FOLDER_RE.test(name)) {
        // "sample" may also be a word of the title, so it only counts against a
        // video when the archive holds something else to play.
        if (SAMPLE_WORD_RE.test(name)) sampleName = sampleName || name;
        else videoName = videoName || name;
      } else if (isNonVideoMediaFile(name)) {
        otherMedia = true;
      } else {
        unknownEntry = entry;
      }
      return null;
    },

    /**
     * @param {boolean} exhausted  the data ended before the archive did, so
     *   there may be more entries than were seen
     */
    finish({ exhausted = false } = {}) {
      if (entryCount === 0) return result('rar-no-file-entries');

      let innerPlayable = null;
      let innerUnknown = false;
      let opened = 0;
      for (const entry of innerArchives) {
        const inner = opened < MAX_INNER_ARCHIVES ? inspectInner(entry) : null;
        if (inner) opened += 1;
        if (inner && FATAL_INNER_STATUSES.has(inner.status)) {
          return { status: inner.status, details: { ...inner.details, insideOf: entry.name } };
        }
        if (inner?.status === 'rar-stored') innerPlayable = innerPlayable || { entry, inner };
        else if (inner?.status !== 'rar-no-video') innerUnknown = true;
      }

      const nestedEntries = innerArchives.length || undefined;
      const name = videoName || (innerArchives.length === 0 ? sampleName : null);
      if (name) return result('rar-stored', { name, nestedEntries });
      if (innerPlayable) {
        return result('rar-stored', { name: innerPlayable.inner.details?.name, nestedEntries, insideOf: innerPlayable.entry.name });
      }
      if (innerUnknown) return result('rar-nested-unverified', { nestedEntries });

      // An archive under another name stays a plain file: nothing opens it.
      const hidden = unknownEntry && inspectInner(unknownEntry);
      if (hidden && hidden.status !== 'rar-header-not-found') {
        return result('rar-nested-archive', { name: unknownEntry.name });
      }

      // Only companion files so far: the video's header may lie beyond the part
      // that was downloaded. An archive that opens with a big program does not
      // get that benefit of the doubt.
      if (exhausted && !otherMedia && !IGNORED_ENTRY_RE.test(lastEntry)) {
        return result('rar-stored', { name: lastEntry, size: lastSize, nestedEntries, truncated: true });
      }
      return result('rar-no-video', { name: lastEntry, nestedEntries });
    },
  };
}

module.exports = {
  CONTAINER_CHECK_BYTES,
  MAX_NESTED_DEPTH,
  IGNORED_ENTRY_RE,
  createEntryScan,
  isArchiveEntryName,
  isBlurayStreamClip,
  isDiscStructurePath,
  isIsoFileName,
  isNonVideoMediaFile,
  isPlayableVideoName,
  startsLikeItsContainer,
};
