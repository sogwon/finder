'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream');
const { toSegments } = require('./paths');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
  '.zip': 'application/zip',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
};

// Unity WebGL처럼 미리 압축해 둔 빌드 산출물(foo.wasm.br 등)은
// 브라우저가 풀어서 쓸 수 있도록 Content-Encoding을 붙여 보낸다.
const PRECOMPRESSED = { '.br': 'br', '.gz': 'gzip' };
const PRECOMPRESSED_INNER = new Set(['.js', '.wasm', '.data']);

function typeHeaders(file) {
  let ext = path.extname(file).toLowerCase();
  const headers = {};
  const encoding = PRECOMPRESSED[ext];
  if (encoding) {
    const inner = path.extname(file.slice(0, -ext.length)).toLowerCase();
    if (PRECOMPRESSED_INNER.has(inner)) {
      headers['Content-Encoding'] = encoding;
      ext = inner;
    }
  }
  headers['Content-Type'] = MIME[ext] || 'application/octet-stream';
  return headers;
}

async function statOrNull(file) {
  try {
    return await fsp.stat(file);
  } catch {
    return null;
  }
}

/**
 * URL 경로를 root 안의 파일로 해석한다.
 * { file, stat } | { redirect } | null(없음)
 */
async function resolveFile(root, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const segments = toSegments(decoded);
  if (!segments) return null;

  const trailingSlash = decoded.endsWith('/');
  const full = path.join(root, ...segments);
  const stat = await statOrNull(full);

  if (stat?.isDirectory()) {
    const index = path.join(full, 'index.html');
    const indexStat = await statOrNull(index);
    if (!indexStat?.isFile()) return null;
    if (!trailingSlash) {
      // 상대 경로 리소스가 깨지지 않도록 슬래시를 붙인다.
      // Location은 검증된 세그먼트로만 만든다("//evil.com" 같은 오픈 리다이렉트 방지).
      return { redirect: `/${segments.map(encodeURIComponent).join('/')}/` };
    }
    return { file: index, stat: indexStat };
  }
  if (stat?.isFile()) return trailingSlash ? null : { file: full, stat };

  // /about → /about.html
  if (segments.length > 0 && !trailingSlash) {
    const html = `${full}.html`;
    const htmlStat = await statOrNull(html);
    if (htmlStat?.isFile()) return { file: html, stat: htmlStat };
  }
  return null;
}

function isFresh(req, etag, stat) {
  const noneMatch = req.headers['if-none-match'];
  if (noneMatch) {
    return noneMatch.split(',').some((tag) => {
      const value = tag.trim();
      return value === '*' || value === etag || value === `W/${etag}`;
    });
  }
  const since = Date.parse(req.headers['if-modified-since'] || '');
  return !Number.isNaN(since) && Math.floor(stat.mtimeMs / 1000) * 1000 <= since;
}

/** { start, end } | 'invalid' | null(범위 요청 아님) */
function parseRange(req, etag, size) {
  const header = req.headers.range;
  if (!header || size === 0) return null;
  const ifRange = req.headers['if-range'];
  if (ifRange && ifRange !== etag) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return null;

  let start;
  let end = size - 1;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (suffix === 0) return 'invalid';
    start = Math.max(0, size - suffix);
  } else {
    start = Number(match[1]);
    if (match[2] !== '') end = Math.min(Number(match[2]), size - 1);
  }
  if (start >= size || start > end) return 'invalid';
  return { start, end };
}

function sendFile(req, res, file, stat, { status = 200, headers = {} } = {}) {
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const head = {
    ...typeHeaders(file),
    ETag: etag,
    'Last-Modified': stat.mtime.toUTCString(),
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  };

  let start = 0;
  let end = stat.size - 1;
  if (status === 200) {
    if (isFresh(req, etag, stat)) {
      res.writeHead(304, head);
      res.end();
      return;
    }
    const range = parseRange(req, etag, stat.size);
    if (range === 'invalid') {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}`, 'Content-Length': 0 });
      res.end();
      return;
    }
    if (range) {
      ({ start, end } = range);
      status = 206;
      head['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    }
  }

  head['Content-Length'] = end - start + 1;
  res.writeHead(status, head);
  if (req.method === 'HEAD' || stat.size === 0) {
    res.end();
    return;
  }
  pipeline(fs.createReadStream(file, { start, end }), res, () => {});
}

module.exports = { resolveFile, sendFile };
