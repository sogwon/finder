'use strict';

/** 지원 언어. name은 그 언어로 쓴 이름(언어 선택 목록에 그대로 표시). */
const LANGUAGES = [
  { code: 'ko', name: '한국어' },
  { code: 'en', name: 'English' },
  { code: 'ja', name: '日本語' },
  { code: 'zh-CN', name: '简体中文' },
  { code: 'zh-TW', name: '繁體中文' },
  { code: 'es', name: 'Español' },
  { code: 'fr', name: 'Français' },
  { code: 'de', name: 'Deutsch' },
  { code: 'pt-BR', name: 'Português (Brasil)' },
  { code: 'ru', name: 'Русский' },
  { code: 'it', name: 'Italiano' },
  { code: 'nl', name: 'Nederlands' },
  { code: 'pl', name: 'Polski' },
  { code: 'tr', name: 'Türkçe' },
  { code: 'vi', name: 'Tiếng Việt' },
  { code: 'th', name: 'ไทย' },
  { code: 'id', name: 'Bahasa Indonesia' },
  { code: 'ms', name: 'Bahasa Melayu' },
  { code: 'hi', name: 'हिन्दी' },
  { code: 'ar', name: 'العربية', dir: 'rtl' },
  { code: 'he', name: 'עברית', dir: 'rtl' },
  { code: 'uk', name: 'Українська' },
  { code: 'cs', name: 'Čeština' },
  { code: 'sv', name: 'Svenska' },
  { code: 'da', name: 'Dansk' },
  { code: 'fi', name: 'Suomi' },
  { code: 'nb', name: 'Norsk bokmål' },
  { code: 'el', name: 'Ελληνικά' },
  { code: 'hu', name: 'Magyar' },
  { code: 'ro', name: 'Română' },
  { code: 'fil', name: 'Filipino' },
];

// 번역이 없는 문구와, 지원하지 않는 언어의 방문자에게 쓰는 언어.
const FALLBACK = 'en';

// 이름의 알파벳순. 라틴 문자가 먼저이고, 그 밖의 문자(그리스·키릴·한글·한자 등)가 뒤에 온다.
const collator = new Intl.Collator('en');
const BY_NAME = [...LANGUAGES].sort((a, b) => collator.compare(a.name, b.name));

/** 언어 선택 목록의 순서: 브라우저 설정 언어(first) → 영어 → 나머지는 이름의 알파벳순. */
function languageMenu(first) {
  const rank = ({ code }) => (code === first ? 0 : code === FALLBACK ? 1 : 2);
  return [...BY_NAME].sort((a, b) => rank(a) - rank(b));
}

module.exports = { LANGUAGES, FALLBACK, languageMenu };
