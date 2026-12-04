'use strict';

// Windows에서 장치 이름으로 해석되는 파일명.
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
// Windows 금지 문자(':'는 대체 데이터 스트림 접근에도 쓰인다)와 제어 문자.
const BAD_CHARS = /[<>:"|?*\\\u0000-\u001f\u007f]/;
const IGNORED = new Set([
  '.git', '.svn', '.hg', '.ds_store', '__macosx', 'thumbs.db', 'desktop.ini', 'node_modules',
]);

/**
 * 업로드 경로나 URL 경로를 안전한 세그먼트 배열로 바꾼다.
 * 루트 밖으로 나가거나 파일 시스템이 다르게 해석할 수 있는 경로는 null.
 */
function toSegments(raw, { backslashIsSeparator = false } = {}) {
  if (typeof raw !== 'string' || raw.length > 1024) return null;
  const segments = [];
  for (const part of raw.split(backslashIsSeparator ? /[\\/]/ : '/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') return null;
    if (part.length > 255 || BAD_CHARS.test(part) || RESERVED.test(part)) return null;
    // Windows는 끝의 점과 공백을 조용히 지워서 다른 파일을 가리키게 된다.
    if (/[. ]$/.test(part)) return null;
    segments.push(part);
  }
  return segments;
}

/** 배포에 포함하지 않는 메타 파일/폴더인지. */
function isIgnored(segments) {
  return segments.some((part) => IGNORED.has(part.toLowerCase()));
}

module.exports = { toSegments, isIgnored };
