'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { LANGUAGES, FALLBACK, languageMenu } = require('./languages');

const LOCALES_DIR = path.join(__dirname, '..', 'public', 'locales');
const BY_CODE = new Map(LANGUAGES.map((language) => [language.code.toLowerCase(), language]));
// 브라우저가 보내는 언어 태그 중, 지원 목록의 코드와 이름이 다른 것들.
const ALIASES = { pt: 'pt-BR', no: 'nb', nn: 'nb', iw: 'he', in: 'id', tl: 'fil' };
const TRADITIONAL_CHINESE = new Set(['tw', 'hk', 'mo', 'hant']);

const catalogs = new Map();

/**
 * 언어의 문구 모음. 읽어 둔 것을 쓰되, 파일이 바뀌었으면 다시 읽는다.
 * 화면 템플릿(index.html)은 요청마다 새로 읽으므로, 문구만 옛것으로 남아 있으면
 * 업데이트 뒤 새 키가 "{{drop.pickFile}}"처럼 그대로 드러난다.
 */
function catalog(code) {
  const file = path.join(LOCALES_DIR, `${code}.json`);
  let mtime = null;
  try { mtime = fs.statSync(file).mtimeMs; } catch { /* 파일 없음 */ }

  const cached = catalogs.get(code);
  if (cached && cached.mtime === mtime) return cached.messages;

  let messages = {};
  if (mtime !== null) {
    try {
      messages = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      // 쓰는 도중이라 깨져 있으면 읽어 둔 것을 그대로 쓰고 다음에 다시 읽는다.
      if (cached) return cached.messages;
    }
  } // 번역 파일이 없으면 기본 언어 문구가 쓰인다
  catalogs.set(code, { mtime, messages });
  return messages;
}

/** 기본 언어 문구 위에 해당 언어 문구를 덮은 전체 모음(화면에 내려보낼 때 쓴다). */
function messagesFor(code) {
  return { ...catalog(FALLBACK), ...catalog(code) };
}

function translate(code, key, params = {}) {
  const template = catalog(code)[key] ?? catalog(FALLBACK)[key] ?? key;
  return template.replace(/\{([a-z]+)\}/g, (placeholder, name) => (name in params ? String(params[name]) : placeholder));
}

/** 언어 태그("pt-PT", "zh-Hant-HK" 등)에 가장 가까운 지원 언어 코드 또는 null. */
function matchLanguage(tag) {
  if (typeof tag !== 'string' || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(tag)) return null;
  const lower = tag.toLowerCase();
  if (BY_CODE.has(lower)) return BY_CODE.get(lower).code;
  const [primary, ...rest] = lower.split('-');
  if (primary === 'zh') return rest.some((part) => TRADITIONAL_CHINESE.has(part)) ? 'zh-TW' : 'zh-CN';
  if (ALIASES[primary]) return ALIASES[primary];
  return BY_CODE.get(primary)?.code ?? null;
}

/** 브라우저에 설정된 언어(Accept-Language) 중 가장 우선하는 지원 언어 코드 또는 null. */
function browserLanguage(req) {
  const accepted = (req.headers['accept-language'] || '')
    .split(',')
    .map((part, index) => {
      const [tag, ...options] = part.trim().split(';');
      const quality = options.map((option) => /^\s*q=([0-9.]+)\s*$/.exec(option)).find(Boolean);
      return { tag, q: quality ? Number(quality[1]) : 1, index };
    })
    .filter((entry) => entry.tag && entry.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index);
  for (const { tag } of accepted) {
    const code = matchLanguage(tag);
    if (code) return code;
  }
  return null;
}

/**
 * 요청에 쓸 언어를 고른다.
 * 우선순위: ?lang= → 언어 선택 쿠키(finder_lang) → 브라우저의 Accept-Language → 기본 언어.
 */
function pickLanguage(req, query = null) {
  const cookie = /(?:^|;\s*)finder_lang=([^;]+)/.exec(req.headers.cookie || '');
  return matchLanguage(query?.get('lang')) ?? matchLanguage(cookie?.[1]) ?? browserLanguage(req) ?? FALLBACK;
}

const direction = (code) => BY_CODE.get(code.toLowerCase())?.dir ?? 'ltr';

module.exports = { LANGUAGES, FALLBACK, languageMenu, browserLanguage, pickLanguage, matchLanguage, translate, messagesFor, direction };
