'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { HttpError } = require('./errors');
const { toSegments, isIgnored } = require('./paths');

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const MAX_CENTRAL_DIR_BYTES = 32 * 1024 * 1024;

const corrupt = () => new HttpError(400, 'err.zipCorrupt');
const zip64 = () => new HttpError(400, 'err.zip64');

async function readAt(handle, length, position) {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) throw corrupt();
    offset += bytesRead;
  }
  return buffer;
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

function decodeName(raw, flaggedUtf8) {
  try {
    return strictUtf8.decode(raw);
  } catch { /* UTF-8이 아니다 */ }
  if (!flaggedUtf8) {
    // 한글 Windows의 일부 압축 도구는 UTF-8 플래그 없이 CP949로 파일명을 기록한다.
    try {
      return new TextDecoder('euc-kr', { fatal: true }).decode(raw);
    } catch { /* CP949도 아니다 */ }
  }
  return raw.toString('latin1');
}

/** 중앙 디렉터리를 읽어 항목 목록을 돌려준다. */
async function readEntries(handle, fileSize, maxFiles) {
  if (fileSize < 22) throw corrupt();
  const tailLength = Math.min(fileSize, 22 + 0xffff);
  const tail = await readAt(handle, tailLength, fileSize - tailLength);

  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG && i + 22 + tail.readUInt16LE(i + 20) <= tail.length) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw corrupt();

  const count = tail.readUInt16LE(eocd + 10);
  const dirSize = tail.readUInt32LE(eocd + 12);
  const dirOffset = tail.readUInt32LE(eocd + 16);
  if (count === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) throw zip64();
  if (dirOffset + dirSize > fileSize) throw corrupt();
  if (dirSize > MAX_CENTRAL_DIR_BYTES) throw new HttpError(413, 'err.tooManyFiles', { max: maxFiles });

  const dir = await readAt(handle, dirSize, dirOffset);
  const entries = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > dir.length || dir.readUInt32LE(p) !== CENTRAL_SIG) throw corrupt();
    const nameEnd = p + 46 + dir.readUInt16LE(p + 28);
    const next = nameEnd + dir.readUInt16LE(p + 30) + dir.readUInt16LE(p + 32);
    if (next > dir.length) throw corrupt();
    const flags = dir.readUInt16LE(p + 8);
    entries.push({
      name: decodeName(dir.subarray(p + 46, nameEnd), (flags & 0x800) !== 0),
      encrypted: (flags & 1) !== 0,
      method: dir.readUInt16LE(p + 10),
      crc: dir.readUInt32LE(p + 16),
      compressedSize: dir.readUInt32LE(p + 20),
      size: dir.readUInt32LE(p + 24),
      offset: dir.readUInt32LE(p + 42),
      // 유닉스에서 만든 ZIP은 외부 속성 상위 16비트에 파일 모드가 들어 있다.
      isSymlink: dir.readUInt8(p + 5) === 3 && ((dir.readUInt32LE(p + 38) >>> 16) & 0o170000) === 0o120000,
    });
    p = next;
  }
  return entries;
}

async function extractEntry(handle, fileSize, entry, target) {
  const local = await readAt(handle, 30, entry.offset);
  if (local.readUInt32LE(0) !== LOCAL_SIG) throw corrupt();
  const dataStart = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  if (dataStart + entry.compressedSize > fileSize) throw corrupt();

  await fsp.mkdir(path.dirname(target), { recursive: true });
  if (entry.compressedSize === 0) {
    if (entry.size !== 0) throw corrupt();
    await fsp.writeFile(target, '');
    return;
  }

  let written = 0;
  let crc = 0;
  // 선언된 크기보다 많이 풀리면 즉시 중단한다(압축 폭탄 방지).
  const verify = new Transform({
    transform(chunk, _encoding, done) {
      written += chunk.length;
      if (written > entry.size) return done(corrupt());
      crc = zlib.crc32(chunk, crc);
      done(null, chunk);
    },
  });
  const source = handle.createReadStream({
    start: dataStart,
    end: dataStart + entry.compressedSize - 1,
    autoClose: false,
  });
  const stages = entry.method === 8 ? [source, zlib.createInflateRaw(), verify] : [source, verify];
  try {
    await pipeline(...stages, fs.createWriteStream(target));
  } catch (err) {
    if (typeof err.code === 'string' && err.code.startsWith('Z_')) throw corrupt();
    throw err;
  }
  if (written !== entry.size || crc !== entry.crc) throw corrupt();
}

/**
 * ZIP을 destDir에 푼다. 풀린 파일의 [{ path, size }]를 돌려준다.
 * 한도를 넘거나 안전하지 않은 경로가 있으면 아무것도 쓰기 전에 거부한다.
 */
async function extractZip(zipPath, destDir, { maxBytes, maxFiles }) {
  const handle = await fsp.open(zipPath, 'r');
  try {
    const { size: fileSize } = await handle.stat();
    const wanted = [];
    let totalBytes = 0;
    for (const entry of await readEntries(handle, fileSize, maxFiles)) {
      if (entry.name.endsWith('/') || entry.name.endsWith('\\') || entry.isSymlink) continue;
      const segments = toSegments(entry.name, { backslashIsSeparator: true });
      if (!segments || segments.length === 0) {
        throw new HttpError(400, 'err.badPath', { path: entry.name });
      }
      if (isIgnored(segments)) continue;
      if (entry.encrypted) throw new HttpError(400, 'err.zipEncrypted');
      if (entry.compressedSize === 0xffffffff || entry.size === 0xffffffff || entry.offset === 0xffffffff) {
        throw zip64();
      }
      if (entry.method !== 0 && entry.method !== 8) {
        throw new HttpError(400, 'err.zipMethod', { path: entry.name });
      }
      totalBytes += entry.size;
      wanted.push({ entry, segments });
      if (wanted.length > maxFiles) {
        throw new HttpError(413, 'err.tooManyFiles', { max: maxFiles });
      }
      if (totalBytes > maxBytes) {
        throw new HttpError(413, 'err.tooLarge', { max: Math.floor(maxBytes / 1024 / 1024) });
      }
    }

    const files = [];
    for (const { entry, segments } of wanted) {
      await extractEntry(handle, fileSize, entry, path.join(destDir, ...segments));
      files.push({ path: segments.join('/'), size: entry.size });
    }
    return files;
  } finally {
    await handle.close();
  }
}

module.exports = { extractZip };
