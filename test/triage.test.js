require('./helpers');
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { ARTICLE_BYTES, Usenet, rar4, rar5, sevenZip, video } = require('./usenet');
const { triageAndRank } = require('../src/services/triage/runner');
const { closeSharedNntpPool } = require('../src/services/triage');

const MOVIE = 'Mock.Movie.2024.1080p.mkv';
const SUBTITLES = { name: 'subs.rar', data: rar5([{ name: 'a.srt', data: Buffer.alloc(90) }]) };
let usenet;

before(async () => { usenet = await new Usenet().listen(); });
after(async () => {
  await closeSharedNntpPool('test');
  usenet.close();
});

async function check(files, { title = 'Mock Movie 2024 1080p', ...nzbOptions } = {}) {
  const url = 'http://indexer.test/1';
  const { decisions } = await triageAndRank([{ title, downloadUrl: url, size: 1e9 }], {
    nzbPayloadCache: new Map([[url, usenet.post(files, nzbOptions)]]),
    triageOptions: { nntpConfig: usenet.nntpConfig, nntpMaxConnections: 2, statSampleCount: 1, archiveSampleCount: 1 },
  });
  const { status, blockers } = decisions.get(url);
  return blockers.length > 0 ? `${status}: ${blockers.join(', ')}` : status;
}

// Each case: what is posted, and what the check has to say about it.
const cases = {
  'RAR5, stored': [[{ name: 'a.rar', data: rar5([{ name: MOVIE }]) }], 'verified'],
  // The version of the unpacker used to be mistaken for the compression method.
  'RAR5, compressed': [[{ name: 'a.rar', data: rar5([{ name: MOVIE, method: 3 }]) }], 'blocked: rar-compressed'],
  'RAR5, compressed with the RAR7 unpacker': [[{ name: 'a.rar', data: rar5([{ name: MOVIE, method: 5, version: 1 }]) }], 'blocked: rar-compressed'],
  'RAR5, stored with the RAR7 unpacker': [[{ name: 'a.rar', data: rar5([{ name: MOVIE, version: 1 }]) }], 'verified'],
  'RAR5, only the nfo compressed': [[{ name: 'a.rar', data: rar5([{ name: 'a.nfo', data: Buffer.alloc(90), method: 3 }, { name: MOVIE }]) }], 'verified'],
  'RAR5, subtitles compressed': [[{ name: 'a.rar', data: rar5([{ name: 'a.srt', data: Buffer.alloc(90), method: 3 }, { name: MOVIE }]) }], 'blocked: rar-compressed'],
  'RAR4, stored': [[{ name: 'a.rar', data: rar4([{ name: MOVIE }]) }], 'verified'],
  'RAR4, compressed': [[{ name: 'a.rar', data: rar4([{ name: MOVIE, method: 3 }]) }], 'blocked: rar-compressed'],
  'a stored RAR inside a stored RAR': [[{ name: 'a.rar', data: rar4([{ name: 'inner.rar', data: rar4([{ name: MOVIE }]) }]) }], 'verified'],
  'a compressed RAR inside a stored RAR': [[{ name: 'a.rar', data: rar4([{ name: 'inner.rar', data: rar4([{ name: MOVIE, method: 3 }]) }]) }], 'blocked: rar-compressed'],
  'a disc image inside a RAR': [[{ name: 'a.rar', data: rar5([{ name: 'movie.iso' }]) }], 'blocked: rar-iso-image'],
  'music inside a RAR': [[{ name: 'a.rar', data: rar5([{ name: '01.flac' }, { name: '02.flac' }]) }], 'blocked: rar-no-video'],
  'a big file without a name inside a RAR': [[{ name: 'a.rar', data: rar5([{ name: 'k3Jd92ls' }]) }], 'blocked: rar-no-video'],
  'the same inside a RAR4': [[{ name: 'a.rar', data: rar4([{ name: 'k3Jd92ls' }]) }], 'blocked: rar-no-video'],
  'a cover picture ahead of the video': [
    [{ name: 'a.rar', data: rar5([{ name: 'cover.jpg' }, { name: MOVIE, data: video(20000) }]) }], 'verified',
  ],
  '7z, stored': [[{ name: 'a.7z', data: sevenZip([{ name: MOVIE }]) }], 'verified'],
  '7z, compressed': [[{ name: 'a.7z', data: sevenZip([{ name: MOVIE, coder: 'lzma' }]) }], 'blocked: sevenzip-unsupported'],
  '7z, music only': [[{ name: 'a.7z', data: sevenZip([{ name: '01.flac' }]) }], 'blocked: sevenzip-no-video'],
  'a ZIP': [[{ name: 'a.zip', data: Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(9000)]) }], 'blocked: rar-no-video'],
  'scrambled volume names': [[
    { name: 'd41d8cd98f00b204.10', data: Buffer.alloc(9500, 1) },
    { name: 'd41d8cd98f00b204.9', data: rar5([{ name: MOVIE }]) },
    { name: 'd41d8cd98f00b204.vol062+064.par2', data: Buffer.alloc(40000, 2) },
  ], 'verified'],

  'a plain video': [[{ name: MOVIE }], 'verified'],
  'a plain video with "proof" in its title': [[{ name: 'Water.Proof.2024.mkv' }], 'verified'],
  'a plain video that is not one': [[{ name: MOVIE, data: Buffer.alloc(9000, 7) }], 'blocked: invalid-video'],
  'a plain video without its first article': [[{ name: MOVIE, missing: [1] }], 'blocked: missing-articles'],
  'a plain video without its last article': [[{ name: MOVIE, data: video(ARTICLE_BYTES * 40), missing: [40] }], 'blocked: missing-articles'],
  'a plain video whose NZB skips an article': [[{ name: MOVIE, data: video(ARTICLE_BYTES * 9), unlisted: [5] }], 'blocked: missing-articles'],
  'a plain disc image': [[{ name: 'movie.iso' }], 'blocked: rar-iso-image'],
  'a book': [[{ name: 'book.pdf' }], 'blocked: rar-no-video'],

  // The archive says nothing about the video, and the video nothing about the archive.
  'a plain video next to a subtitle archive': [[{ name: MOVIE }, SUBTITLES], 'verified'],
  'a broken plain video next to a subtitle archive': [[{ name: MOVIE, missing: [1] }, SUBTITLES], 'blocked: missing-articles'],
  'the end of the video is missing next to a subtitle archive': [
    [{ name: MOVIE, data: video(ARTICLE_BYTES * 40), missing: [40] }, SUBTITLES], 'blocked: missing-articles',
  ],
  'a 7z that claims billions of files': [[{ name: 'a.7z', data: sevenZip([{ name: MOVIE }], { claimed: 2 ** 40 }) }], 'unverified_7z'],

  'an archive without its first article': [[{ name: 'a.rar', data: rar5([{ name: MOVIE }]), missing: [1] }], 'blocked: missing-articles'],
  'a volume that the NZB leaves out': [
    [1, 2, 4, 5].map((part) => ({ name: `a.part0${part}.rar`, data: rar5([{ name: MOVIE }]) })),
    'blocked: missing-articles',
  ],
  'volumes cut out of a bigger set': [
    [68, 69, 70, 71].map((part) => ({ name: `a.part0${part}.rar`, data: rar5([{ name: MOVIE }]) })),
    'blocked: missing-articles',
  ],
  'a complete set of volumes': [
    [3, 1, 2].map((part) => ({ name: `a.part0${part}.rar`, data: rar5([{ name: MOVIE }]) })),
    'verified',
  ],
  'volumes with some articles listed twice': [
    [1, 2, 3, 4].map((part) => ({ name: `a.part0${part}.rar`, data: rar5([{ name: MOVIE }]), twice: part % 2 ? [1, 2] : [] })),
    'verified',
  ],
  'articles listed in the wrong order': [[{ name: 'a.rar', data: rar5([{ name: MOVIE }]) }], 'verified', { shuffle: true }],

  'an encrypted RAR without a password': [[{ name: 'a.rar', data: rar4([{ name: MOVIE, encrypted: true }]) }], 'blocked: rar-encrypted'],
  'an encrypted RAR, password in the second head block': [
    [{ name: 'a.rar', data: rar4([{ name: MOVIE, encrypted: true }]) }], 'verified',
    { heads: [{ category: 'Movies' }, { password: 'secret' }] },
  ],
  'an encrypted RAR, password in the release name': [
    [{ name: 'a.rar', data: rar4([{ name: MOVIE, encrypted: true }]) }], 'verified',
    { title: 'Mock Movie 2024 1080p {{secret}}' },
  ],
};

Object.entries(cases).forEach(([name, [files, expected, options]]) => {
  test(`health check: ${name}`, async () => {
    assert.strictEqual(await check(files, options), expected);
  });
});
