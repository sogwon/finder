'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');

const BLOCK = 512;

function octal(value, length) {
  return value.toString(8).padStart(length - 1, '0') + '\0';
}

function header(name, { size = 0, mode = 0o644, type = '0', mtime = 0 } = {}) {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 100, 'utf8');
  block.write(octal(mode, 8), 100, 'ascii');
  block.write(octal(0, 8), 108, 'ascii'); // uid
  block.write(octal(0, 8), 116, 'ascii'); // gid
  block.write(octal(size, 12), 124, 'ascii');
  block.write(octal(mtime, 12), 136, 'ascii');
  block.fill(' ', 148, 156); // 체크섬을 계산할 때는 공백으로 둔다
  block.write(type, 156, 'ascii');
  block.write('ustar\0', 257, 'ascii');
  block.write('00', 263, 'ascii');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(octal(sum, 7) + ' ', 148, 'ascii');
  return block;
}

const padding = (size) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/** 100바이트를 넘는 경로는 PAX 확장 헤더로 적는다. */
function entry(name, options) {
  const parts = [];
  if (Buffer.byteLength(name) > 99) {
    const record = (body) => {
      // "길이 key=value\n"의 길이에는 길이 숫자 자신도 포함된다.
      const base = Buffer.byteLength(body) + 2; // 공백과 줄바꿈
      let digits = String(base).length;
      while (String(base + digits).length !== digits) digits++;
      return `${base + digits} ${body}\n`;
    };
    const pax = Buffer.from(record(`path=${name}`), 'utf8');
    parts.push(header('PaxHeader', { size: pax.length, type: 'x' }), pax, padding(pax.length));
    name = name.slice(0, 99);
  }
  parts.push(header(name, options));
  return parts;
}

/**
 * root 폴더를 tar로 묶는다(Docker 빌드 컨텍스트용).
 * extra: { 'Dockerfile': '...' }처럼 덧붙일 파일. 같은 이름의 원본 파일은 덮어쓴다.
 * 심볼릭 링크 등 일반 파일·폴더가 아닌 항목은 넣지 않는다.
 */
async function packDirectory(root, extra = {}) {
  const chunks = [];
  const walk = async (dir, prefix) => {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const item of entries) {
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        chunks.push(...entry(`${rel}/`, { type: '5', mode: 0o755 }));
        await walk(full, rel);
      } else if (item.isFile() && !(rel in extra)) {
        const data = await fsp.readFile(full);
        chunks.push(...entry(rel, { size: data.length }), data, padding(data.length));
      }
    }
  };
  await walk(root, '');
  for (const [name, content] of Object.entries(extra)) {
    const data = Buffer.from(content);
    chunks.push(...entry(name, { size: data.length }), data, padding(data.length));
  }
  chunks.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(chunks);
}

module.exports = { packDirectory };
