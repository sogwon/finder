'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { LANGUAGES, FALLBACK } = require('./languages');

const LOCALES_DIR = path.join(__dirname, '..', 'public', 'locales');
const BY_CODE = new Map(LANGUAGES.map((language) => [language.code.toLowerCase(), language]));
// 브라우저가 보내는 언어 태그 중, 지원 목록의 코드와 이름이 다른 것들.
const ALIASES = { pt: 'pt-BR', no: 'nb', nn: 'nb', iw: 'he', in: 'id' };
const TRADITIONAL_CHINESE = new Set(['tw', 'hk', 'mo', 'hant']);

const catalogs = new Map();

/** 언어의 문구 모음. 처음 쓸 때 읽어 둔다. */
function catalog(code) {
  if (!catalogs.has(code)) {
    let messages = {};
    try {
      messages = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, `${code}.json`), 'utf8'));
    } catch { /* 번역 파일이 없으면 기본 언어 문구가 쓰인다 */ }
    catalogs.set(code, messages);
  }
  return catalogs.get(code);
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

/**
 * 요청에 쓸 언어를 고른다.
 * 우선순위: ?lang= → 언어 선택 쿠키(finder_lang) → 브라우저의 Accept-Language → 기본 언어.
 */
function pickLanguage(req, query = null) {
  const candidates = [];
  if (query?.get('lang')) candidates.push(query.get('lang'));
  const cookie = /(?:^|;\s*)finder_lang=([^;]+)/.exec(req.headers.cookie || '');
  if (cookie) candidates.push(cookie[1]);

  const accepted = (req.headers['accept-language'] || '')
    .split(',')
    .map((part, index) => {
      const [tag, ...options] = part.trim().split(';');
      const quality = options.map((option) => /^\s*q=([0-9.]+)\s*$/.exec(option)).find(Boolean);
      return { tag, q: quality ? Number(quality[1]) : 1, index };
    })
    .filter((entry) => entry.tag && entry.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index);
  candidates.push(...accepted.map((entry) => entry.tag));

  for (const candidate of candidates) {
    const code = matchLanguage(candidate);
    if (code) return code;
  }
  return FALLBACK;
}

const direction = (code) => BY_CODE.get(code.toLowerCase())?.dir ?? 'ltr';

module.exports = { LANGUAGES, FALLBACK, pickLanguage, matchLanguage, translate, messagesFor, direction };
