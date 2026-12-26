// A tiny Usenet for the tests: archive builders, NZB files, and a local NNTP
// server that holds their articles.
const net = require('node:net');

const ARTICLE_BYTES = 4096;

function crc32(buffer) {
  let crc = 0xFFFFFFFF;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? 0xEDB88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

const u16 = (value) => { const b = Buffer.alloc(2); b.writeUInt16LE(value & 0xFFFF); return b; };
const u32 = (value) => { const b = Buffer.alloc(4); b.writeUInt32LE(value >>> 0); return b; };
const u64 = (value) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; };

const video = (size = 9000) => Buffer.concat([Buffer.from('1A45DFA3A3428681', 'hex'), Buffer.alloc(size - 8, 0x5A)]);

// --- RAR5: every block is crc32, size, type, flags, ... with vint numbers ---
function vint(value) {
  const bytes = [];
  let rest = value;
  do {
    bytes.push((rest & 0x7F) | (rest > 0x7F ? 0x80 : 0));
    rest = Math.floor(rest / 128);
  } while (rest > 0);
  return Buffer.from(bytes);
}

function rar5Block(...parts) {
  const body = Buffer.concat(parts);
  const sized = Buffer.concat([vint(body.length), body]);
  return Buffer.concat([u32(crc32(sized)), sized]);
}

// method: 0 = stored, 1-5 = compressed. version: the unpacker it needs.
function rar5(entries) {
  const files = entries.flatMap(({ name, data = video(), method = 0, version = 0 }) => {
    const nameBytes = Buffer.from(name);
    return [rar5Block(
      vint(2), vint(2), vint(data.length), // file header with data
      vint(4), vint(data.length), vint(0x20), u32(crc32(data)),
      vint(version | (method << 7)), vint(1), vint(nameBytes.length), nameBytes,
    ), data];
  });
  return Buffer.concat([
    Buffer.from('526172211A070100', 'hex'), rar5Block(vint(1), vint(0), vint(0)),
    ...files, rar5Block(vint(5), vint(0), vint(0)),
  ]);
}

// --- RAR4 ---
function rar4(entries) {
  const block = (type, flags, rest) => {
    const header = Buffer.concat([Buffer.from([type]), u16(flags), u16(rest.length + 7), rest]);
    return Buffer.concat([u16(crc32(header)), header]);
  };
  const files = entries.flatMap(({ name, data = video(), method = 0, encrypted = false }) => {
    const nameBytes = Buffer.from(name);
    return [block(0x74, 0x8000 | (encrypted ? 4 : 0), Buffer.concat([
      u32(data.length), u32(data.length), Buffer.from([3]), u32(crc32(data)), u32(0),
      Buffer.from([29, 0x30 + method]), u16(nameBytes.length), u32(0x20), nameBytes,
    ])), data];
  });
  return Buffer.concat([
    Buffer.from('526172211A0700', 'hex'), block(0x73, 0, Buffer.alloc(6)), ...files, block(0x7B, 0x4000, Buffer.alloc(0)),
  ]);
}

// --- 7z with one packed stream per file ---
// `claimed`: the number of files it says it has.
function sevenZip(entries, { claimed = entries.length } = {}) {
  const num = (value) => (value < 0x80 ? Buffer.from([value]) : Buffer.concat([Buffer.from([0xFF]), u64(value)]));
  const files = entries.map(({ name, data = video(), coder = 'copy' }) => ({ name, data, coder }));
  const coders = { copy: '0100', lzma: '23030101055D00000001' };
  const names = Buffer.concat([Buffer.from([0]), ...files.map(({ name }) => Buffer.from(`${name}\0`, 'utf16le'))]);
  const header = Buffer.concat([
    Buffer.from([0x01, 0x04]),
    Buffer.from([0x06, 0x00]), num(claimed), Buffer.from([0x09]), ...files.map(({ data }) => num(data.length)), Buffer.from([0]),
    Buffer.from([0x07, 0x0B]), num(claimed), Buffer.from([0]),
    ...files.map(({ coder }) => Buffer.concat([Buffer.from([1]), Buffer.from(coders[coder], 'hex')])),
    Buffer.from([0x0C]), ...files.map(({ data }) => num(data.length)), Buffer.from([0]),
    Buffer.from([0]),
    Buffer.from([0x05]), num(files.length), Buffer.from([0x11]), num(names.length), names, Buffer.from([0]),
    Buffer.from([0]),
  ]);
  const packed = Buffer.concat(files.map(({ data }) => data));
  const start = Buffer.concat([u64(packed.length), u64(header.length), u32(crc32(header))]);
  return Buffer.concat([Buffer.from('377ABCAF271C0004', 'hex'), u32(crc32(start)), start, packed, header]);
}

// --- Articles ---
function yencArticle(name, data, part, total, offset, size) {
  const out = [];
  let column = 0;
  for (const byte of data) {
    let value = (byte + 42) & 0xFF;
    if ([0, 10, 13, 61].includes(value) || (value === 46 && column === 0)) {
      out.push(61);
      value = (value + 64) & 0xFF;
      column += 1;
    }
    out.push(value);
    column += 1;
    if (column >= 128) {
      out.push(13, 10);
      column = 0;
    }
  }
  return Buffer.concat([
    Buffer.from(`=ybegin part=${part} total=${total} line=128 size=${size} name=${name}\r\n`),
    Buffer.from(`=ypart begin=${offset + 1} end=${offset + data.length}\r\n`),
    Buffer.from(out), Buffer.from(`\r\n=yend size=${data.length} part=${part}\r\n`),
  ]);
}

const escapeXml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

class Usenet {
  constructor() {
    this.articles = new Map();
    this.sockets = new Set(); // open connections
    this.stalls = false; // start sending an article, and never finish
    this.commands = []; // every line that was sent to the server
    this.server = net.createServer((socket) => this.serve(socket));
  }

  listen() {
    return new Promise((resolve) => {
      this.server.listen(0, '127.0.0.1', () => {
        this.nntpConfig = { host: '127.0.0.1', port: this.server.address().port, user: 'u', pass: 'p', secure: false };
        resolve(this);
      });
    });
  }

  close() {
    this.server.close();
  }

  serve(socket) {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    socket.write('200 ready\r\n');
    let pending = '';
    socket.on('data', (chunk) => {
      pending += chunk.toString('latin1');
      const lines = pending.split('\r\n');
      pending = lines.pop();
      lines.forEach((line) => {
        this.commands.push(line);
        const [command, argument = ''] = line.split(' ');
        const article = this.articles.get(argument.replace(/[<>]/g, ''));
        switch (command.toUpperCase()) {
          case 'AUTHINFO': socket.write(/user/i.test(argument) ? '381 more\r\n' : '281 ok\r\n'); break;
          case 'QUIT': if (!this.stalls) socket.end('205 bye\r\n'); break;
          case 'STAT': socket.write(article ? `223 0 ${argument}\r\n` : '430 no such article\r\n'); break;
          case 'BODY':
            if (this.stalls) {
              socket.write(`222 0 ${argument}\r\nhalf`);
              break;
            }
            socket.write(article ? Buffer.concat([Buffer.from(`222 0 ${argument}\r\n`), article, Buffer.from('.\r\n')]) : '430 no such article\r\n');
            break;
          default: socket.write('200 ok\r\n');
        }
      });
    });
  }

  /**
   * Posts files and returns their NZB.
   *
   * @param files  [{ name, data, missing: [part], unlisted: [part], twice: [part] }]
   *   `missing` articles are listed in the NZB but gone from the server;
   *   `unlisted` ones are not even in the NZB, `twice` ones have a second entry.
   * @param options.heads  <head> blocks as [{ type: value }]
   * @param options.shuffle  list every file's articles backwards
   */
  post(files, { heads = [], shuffle = false } = {}) {
    const listed = files.map(({ name, data = video(), missing = [], unlisted = [], twice = [] }) => {
      const total = Math.ceil(data.length / ARTICLE_BYTES);
      const segments = [];
      for (let part = 1; part <= total; part += 1) {
        const offset = (part - 1) * ARTICLE_BYTES;
        const id = `${this.articles.size + 1}.${part}.${Math.random().toString(36).slice(2)}@usenet.test`;
        const body = yencArticle(name, data.subarray(offset, offset + ARTICLE_BYTES), part, total, offset, data.length);
        this.articles.set(id, missing.includes(part) ? null : body);
        if (!unlisted.includes(part)) segments.push(`<segment bytes="${body.length}" number="${part}">${id}</segment>`);
        if (twice.includes(part)) segments.push(`<segment bytes="${body.length}" number="${part}">again-${id}</segment>`);
      }
      if (shuffle) segments.reverse();
      return `<file poster="p" date="1700000000" subject="&quot;${escapeXml(name)}&quot; yEnc (1/${total})">`
        + `<groups><group>alt.test</group></groups><segments>${segments.join('')}</segments></file>`;
    });
    const metas = heads.map((head) => `<head>${Object.entries(head).map(([type, value]) => `<meta type="${type}">${escapeXml(value)}</meta>`).join('')}</head>`);
    return `<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">${metas.join('')}${listed.join('')}</nzb>`;
  }
}

module.exports = { ARTICLE_BYTES, Usenet, rar4, rar5, rar5Block, sevenZip, video, vint };
