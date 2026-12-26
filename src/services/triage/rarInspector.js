// Reads RAR 4 and RAR 5+ headers from the first bytes of a volume, decrypting
// them when needed. Format reference: https://www.rarlab.com/technote.htm

const crypto = require('crypto');
const { MAX_NESTED_DEPTH, createEntryScan } = require('./archiveRules');

const RAR4_SIGNATURE = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x00]);
const RAR5_SIGNATURE = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x01, 0x00]);
const SEVENZIP_SIGNATURE = Buffer.from([0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C]);
const ZIP_SIGNATURE = Buffer.from([0x50, 0x4B, 0x03, 0x04]);

// Turning a password into a key is slow on purpose. WinRAR uses 2^15 rounds for
// RAR 5. In RAR 4 it is a key per header, of which the first article holds a few.
const MAX_RAR5_KDF_POWER = 18;
const MAX_RAR4_KEYS = 16;

const startsWith = (buffer, signature) => buffer.subarray(0, signature.length).equals(signature);

/**
 * @param {Buffer} buffer  the start of an archive (or of one of its volumes)
 * @param {string|null} password
 * @returns {{status: string, details?: object}}
 */
function inspectArchiveBuffer(buffer, password = null, depth = 0) {
  if (startsWith(buffer, RAR4_SIGNATURE)) return inspectRar4(buffer, password, { depth });
  if (startsWith(buffer, RAR5_SIGNATURE)) return inspectRar5(buffer, password, { depth });
  // The file list of a 7z archive is at its end; see inspectSevenZipDeep.
  if (startsWith(buffer, SEVENZIP_SIGNATURE)) return { status: 'sevenzip-signature-ok' };
  if (startsWith(buffer, ZIP_SIGNATURE)) return { status: 'zip-unsupported' };
  return { status: 'rar-header-not-found' };
}

// Entry data is only readable in place when the headers were, too, and the
// entry is not encrypted: then the inner archive starts with its signature.
function innerInspector(buffer, password, { headersOnly, depth }) {
  return (entry) => {
    if (depth >= MAX_NESTED_DEPTH) return { status: 'rar-no-video' };
    if (headersOnly || entry.encrypted || !(entry.dataOffset < buffer.length)) return null;
    return inspectArchiveBuffer(buffer.subarray(entry.dataOffset), password, depth + 1);
  };
}

const headersFail = (format, reason) => ({ status: 'rar-encrypted-headers-decrypt-fail', details: { reason, format } });

// ---------------------------------------------------------------------------
// RAR 4 (and 3)
// ---------------------------------------------------------------------------

const RAR4_ARCHIVE = 0x73;
const RAR4_FILE = 0x74;
const RAR4_END = 0x7B;
const isRar4BlockType = (type) => type >= 0x72 && type <= RAR4_END;

// Size of the data that follows a RAR4 header. Null when the header is cut off.
function rar4DataSize(header) {
  const type = header[2];
  const flags = header.readUInt16LE(3);
  if (type === RAR4_FILE) {
    if (header.length < 32) return null;
    const high = (flags & 0x0100) && header.length >= 36 ? header.readUInt32LE(32) : 0;
    return header.readUInt32LE(7) + high * 0x100000000;
  }
  // LONG_BLOCK: a data area follows, whatever the block type.
  return (flags & 0x8000) && header.length >= 11 ? header.readUInt32LE(7) : 0;
}

function readRar4File(header) {
  const flags = header.readUInt16LE(3);
  const method = header[25];
  const nameStart = (flags & 0x0100) ? 40 : 32;
  const rawName = header.subarray(nameStart, nameStart + header.readUInt16LE(26));
  // With a Unicode name, the plain one comes first and ends in a zero byte.
  const zero = rawName.indexOf(0);
  return {
    name: (zero > 0 ? rawName.subarray(0, zero) : rawName).toString('utf8'),
    size: header.readUInt32LE(11) + ((flags & 0x0100) && header.length >= 40 ? header.readUInt32LE(36) * 0x100000000 : 0),
    stored: method === 0x30,
    method,
    encrypted: (flags & 0x0004) !== 0,
    isDirectory: (flags & 0x00E0) === 0x00E0,
  };
}

function inspectRar4(buffer, password, { headersOnly = false, truncated = false, depth = 0 } = {}) {
  const scan = createEntryScan({
    password,
    format: 'rar4',
    inspectInner: innerInspector(buffer, password, { headersOnly, depth }),
  });
  let offset = RAR4_SIGNATURE.length;
  let exhausted = truncated;

  while (offset + 7 <= buffer.length) {
    const type = buffer[offset + 2];
    const headerSize = buffer.readUInt16LE(offset + 5);
    // Zero-filled tails and padding between entries end the list.
    if (!isRar4BlockType(type)) break;
    if (headerSize < 7) return { status: 'rar-corrupt-header' };
    const headerEnd = offset + headerSize;
    if (headerEnd > buffer.length) {
      exhausted = true;
      break;
    }
    const header = buffer.subarray(offset, headerEnd);

    // MHD_PASSWORD: every header after this one is encrypted.
    if (type === RAR4_ARCHIVE && (header.readUInt16LE(3) & 0x0080)) {
      if (!password) return headersFail('rar4', 'no-password');
      const plain = decryptRar4Headers(buffer, headerEnd, password);
      if (plain.headers.length === 0) return headersFail('rar4', plain.truncated ? 'truncated' : 'decrypt-failed');
      return inspectRar4(Buffer.concat([RAR4_SIGNATURE, ...plain.headers]), password, {
        headersOnly: true,
        truncated: plain.truncated,
        depth,
      });
    }

    const dataSize = rar4DataSize(header);
    if (dataSize === null) return { status: 'rar-corrupt-header' };
    if (type === RAR4_FILE) {
      const file = readRar4File(header);
      const verdict = file.isDirectory ? null : scan.add({ ...file, dataOffset: headerEnd });
      if (verdict) return verdict;
    }
    if (type === RAR4_END) break;

    offset = headerEnd + (headersOnly ? 0 : dataSize);
    if (offset > buffer.length) exhausted = true;
  }

  return scan.finish({ exhausted });
}

// Each encrypted header is [8-byte salt][AES-128-CBC, padded to 16 bytes],
// followed by the entry's data. Returns the plain headers up to the end of the
// buffer; none when the password is wrong.
function decryptRar4Headers(buffer, start, password) {
  const headers = [];
  const keys = new Map();
  let pos = start;
  while (true) {
    const body = pos + 8;
    if (body + 16 > buffer.length) return { headers, truncated: true };
    const salt = buffer.subarray(pos, body);
    const saltId = salt.toString('hex');
    if (!keys.has(saltId)) {
      if (keys.size >= MAX_RAR4_KEYS) return { headers, truncated: true };
      keys.set(saltId, deriveRar3Key(password, salt));
    }
    const { key, iv } = keys.get(saltId);

    const type = decryptAes('aes-128-cbc', key, iv, buffer.subarray(body, body + 16));
    const headerSize = type.readUInt16LE(5);
    if (!isRar4BlockType(type[2]) || headerSize < 7) return { headers, truncated: false };
    const encryptedEnd = body + Math.ceil(headerSize / 16) * 16;
    if (encryptedEnd > buffer.length) return { headers, truncated: true };

    const header = decryptAes('aes-128-cbc', key, iv, buffer.subarray(body, encryptedEnd)).subarray(0, headerSize);
    headers.push(header);
    if (header[2] === RAR4_END) return { headers, truncated: false };
    pos = encryptedEnd + (rar4DataSize(header) || 0);
  }
}

function decryptAes(algorithm, key, iv, data) {
  const decipher = crypto.createDecipheriv(algorithm, key, iv);
  decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

// Key and IV from 262,144 rounds of SHA-1 over password + salt + counter.
// Matches SharpCompress' CryptKey3, which NZBDav used.
function deriveRar3Key(password, salt) {
  // Exact match of nzbdav's GetRar3AesParams / SharpCompress CryptKey3:
  // 1. Password → wide chars (each UTF-8 byte becomes [byte, 0x00])
  // 2. Salt appended to raw password bytes
  // 3. Build one large buffer with all 262144 rounds concatenated
  // 4. SHA-1 hash the full buffer; IV bytes captured at intervals
  // 5. Key extracted from digest with byte-order rearrangement

  const passwordBytes = Buffer.from(password, 'utf8');
  const rawLength = 2 * password.length;
  const rawPassword = Buffer.alloc(rawLength + 8);
  for (let i = 0; i < password.length; i++) {
    rawPassword[i * 2] = passwordBytes[i];
    rawPassword[i * 2 + 1] = 0;
  }
  salt.copy(rawPassword, rawLength);

  const numRounds = 1 << 18; // 262144
  const blockSize = rawPassword.length + 3;
  const ivBuf = Buffer.alloc(16, 0);

  // Build the full data buffer: each round = rawPassword + 3-byte counter
  const data = Buffer.alloc(blockSize * numRounds);
  for (let i = 0; i < numRounds; i++) {
    const offset = i * blockSize;
    rawPassword.copy(data, offset);
    data[offset + rawPassword.length] = i & 0xFF;
    data[offset + rawPassword.length + 1] = (i >> 8) & 0xFF;
    data[offset + rawPassword.length + 2] = (i >> 16) & 0xFF;

    // Every (numRounds / 16) rounds, hash data[0..(i+1)*blockSize] for IV byte
    if (i % (numRounds / 16) === 0) {
      const digest = crypto.createHash('sha1').update(data.subarray(0, (i + 1) * blockSize)).digest();
      ivBuf[i / (numRounds / 16)] = digest[19];
    }
  }

  // Final hash of the full buffer
  const digest = crypto.createHash('sha1').update(data).digest();

  // Key extraction: big-endian to little-endian byte rearrangement within 4-byte groups
  const key = Buffer.alloc(16);
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      key[i * 4 + j] = (
        (
          ((digest[i * 4] * 0x1000000) & 0xff000000)
          | ((digest[i * 4 + 1] * 0x10000) & 0xff0000)
          | ((digest[i * 4 + 2] * 0x100) & 0xff00)
          | (digest[i * 4 + 3] & 0xff)
        ) >>> (j * 8)
      ) & 0xFF;
    }
  }

  return { key, iv: ivBuf };
}

// ---------------------------------------------------------------------------
// RAR 5 (and 7)
// ---------------------------------------------------------------------------

const RAR5_FILE = 2;
const RAR5_ENCRYPTION = 4;
const RAR5_END = 5;

// Common part of a RAR5 block, or null when it is cut off or not a header:
// CRC(4) size type flags [extra size] [data size] …fields… [extra area] | data
function readRar5Block(buffer, offset) {
  const reader = createVintReader(buffer, offset + 4);
  const size = reader.next();
  const headerEnd = reader.pos + size;
  const type = reader.next();
  const flags = reader.next();
  const extraSize = flags & 0x0001 ? reader.next() : 0;
  const dataSize = flags & 0x0002 ? reader.next() : 0;
  if (reader.failed || type < 1 || type > RAR5_END) return null;
  return { type, fieldsStart: reader.pos, headerEnd, extraStart: headerEnd - extraSize, dataSize };
}

function readRar5File(buffer, block) {
  const reader = createVintReader(buffer, block.fieldsStart);
  const fileFlags = reader.next();
  const size = reader.next(); // unpacked
  reader.next(); // attributes
  if (fileFlags & 0x0002) reader.pos += 4; // modification time
  if (fileFlags & 0x0004) reader.pos += 4; // CRC
  // Compression info: bits 0-5 are the VERSION of the algorithm (0 = RAR 5,
  // 1 = RAR 7), bit 6 is "solid", bits 7-9 are the METHOD. Method 0 is stored.
  const method = (reader.next() & 0x0380) >> 7;
  reader.next(); // host OS
  const nameLength = reader.next();
  if (reader.failed || reader.pos + nameLength > block.headerEnd) return null;
  return {
    name: buffer.toString('utf8', reader.pos, reader.pos + nameLength),
    size,
    stored: method === 0,
    method,
    isDirectory: (fileFlags & 0x0001) !== 0,
    encryption: readRar5FileEncryption(buffer, block),
  };
}

// The "file encryption" record of the extra area, or null for a plain file.
function readRar5FileEncryption(buffer, block) {
  let pos = block.extraStart;
  while (pos < block.headerEnd) {
    const reader = createVintReader(buffer, pos);
    const size = reader.next();
    const end = reader.pos + size;
    const type = reader.next();
    if (reader.failed || size === 0 || end > block.headerEnd) return null;
    if (type === 0x01) return readRar5EncryptionFields(buffer, reader, end, { hasIv: true });
    pos = end;
  }
  return null;
}

// version, flags, KDF count, salt, [IV], [password check]: shared by the file
// record and the archive encryption header.
function readRar5EncryptionFields(buffer, reader, end, { hasIv }) {
  reader.next(); // version
  const flags = reader.next();
  const kdfCount = buffer[reader.pos];
  const saltStart = reader.pos + 1;
  const saltEnd = saltStart + 16;
  const checkStart = saltEnd + (hasIv ? 16 : 0);
  const hasCheck = (flags & 0x0001) !== 0 && checkStart + 8 <= end;
  if (reader.failed || saltEnd > end) return null;
  const tooSlow = kdfCount > MAX_RAR5_KDF_POWER;
  return {
    tooSlow,
    iterations: 2 ** kdfCount,
    salt: buffer.subarray(saltStart, saltEnd),
    check: hasCheck && !tooSlow ? buffer.subarray(checkStart, checkStart + 8) : null,
  };
}

function rar5PasswordMatches(encryption, password) {
  if (!encryption.check) return true; // nothing to check against
  const derived = crypto.pbkdf2Sync(password, encryption.salt, encryption.iterations + 32, 32, 'sha256');
  const folded = Buffer.alloc(8);
  derived.forEach((byte, i) => { folded[i % 8] ^= byte; });
  return folded.equals(encryption.check);
}

function inspectRar5(buffer, password, { headersOnly = false, truncated = false, depth = 0 } = {}) {
  const scan = createEntryScan({
    password,
    format: 'rar5',
    inspectInner: innerInspector(buffer, password, { headersOnly, depth }),
  });
  let offset = RAR5_SIGNATURE.length;
  let exhausted = truncated;
  let passwordChecked = false;

  while (offset + 7 <= buffer.length) {
    const block = readRar5Block(buffer, offset);
    if (!block) break;
    if (block.headerEnd > buffer.length) {
      exhausted = true;
      break;
    }
    if (block.type === RAR5_ENCRYPTION) return inspectRar5EncryptedHeaders(buffer, block, password, depth);
    if (block.type === RAR5_END) break;
    if (block.type === RAR5_FILE) {
      const file = readRar5File(buffer, block);
      if (!file) break;
      if (!file.isDirectory) {
        const verdict = scan.add({ ...file, encrypted: Boolean(file.encryption), dataOffset: block.headerEnd });
        if (verdict) return verdict;
        if (file.encryption && password && !passwordChecked) {
          passwordChecked = true; // one password for all entries
          if (!rar5PasswordMatches(file.encryption, password)) {
            return { status: 'rar-encrypted', details: { name: file.name, reason: 'wrong-password', format: 'rar5' } };
          }
        }
      }
    }
    offset = block.headerEnd + (headersOnly ? 0 : block.dataSize);
    if (offset > buffer.length) exhausted = true;
  }

  return scan.finish({ exhausted });
}

function inspectRar5EncryptedHeaders(buffer, block, password, depth) {
  const encryption = readRar5EncryptionFields(
    buffer,
    createVintReader(buffer, block.fieldsStart),
    block.headerEnd,
    { hasIv: false },
  );
  if (!encryption || encryption.tooSlow) return headersFail('rar5', 'bad-enc-header');
  if (!password) return headersFail('rar5', 'no-password');
  if (!rar5PasswordMatches(encryption, password)) return headersFail('rar5', 'wrong-password');

  const key = crypto.pbkdf2Sync(password, encryption.salt, encryption.iterations, 32, 'sha256');
  const plain = decryptRar5Headers(buffer, block.headerEnd, key);
  if (plain.headers.length === 0) return headersFail('rar5', plain.truncated ? 'truncated' : 'decrypt-failed');
  return inspectRar5(Buffer.concat([RAR5_SIGNATURE, ...plain.headers]), password, {
    headersOnly: true,
    truncated: plain.truncated,
    depth,
  });
}

// Each encrypted header is [16-byte IV][AES-256-CBC, padded to 16 bytes],
// followed by the entry's data.
function decryptRar5Headers(buffer, start, key) {
  const headers = [];
  let pos = start;
  while (true) {
    const body = pos + 16;
    if (body + 16 > buffer.length) return { headers, truncated: true };
    const iv = buffer.subarray(pos, body);
    const first = decryptAes('aes-256-cbc', key, iv, buffer.subarray(body, body + 16));
    const reader = createVintReader(first, 4);
    const headerSize = reader.next();
    const plainSize = reader.pos + headerSize;
    const type = reader.next();
    if (reader.failed || headerSize === 0 || type < 1 || type > RAR5_END) return { headers, truncated: false };
    const encryptedEnd = body + Math.ceil(plainSize / 16) * 16;
    if (encryptedEnd > buffer.length) return { headers, truncated: true };

    const header = decryptAes('aes-256-cbc', key, iv, buffer.subarray(body, encryptedEnd)).subarray(0, plainSize);
    const block = readRar5Block(header, 0);
    if (!block) return { headers, truncated: false };
    headers.push(header);
    if (type === RAR5_END) return { headers, truncated: false };
    pos = encryptedEnd + block.dataSize;
  }
}

// RAR5 numbers: 7 bits per byte, least significant first, high bit = more.
function createVintReader(buffer, start) {
  return {
    pos: start,
    failed: false,
    next() {
      let value = 0;
      for (let shift = 0; shift < 70; shift += 7) {
        if (this.pos >= buffer.length) break;
        const byte = buffer[this.pos];
        this.pos += 1;
        value += (byte & 0x7F) * 2 ** shift;
        if ((byte & 0x80) === 0) return value;
      }
      this.failed = true;
      return 0;
    },
  };
}

module.exports = {
  RAR4_SIGNATURE,
  RAR5_SIGNATURE,
  SEVENZIP_SIGNATURE,
  inspectArchiveBuffer,
};
