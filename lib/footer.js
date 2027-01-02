'use strict';

// 업로드 화면 하단의 Hive Axyl 배너가 여는 소개 페이지 주소.

const { LANGUAGES } = require('./languages');

// 소개 페이지의 언어 경로가 finder의 언어 코드와 다른 경우.
const PAGE_PATHS = { en: '', 'zh-CN': '/zh-Hans', 'zh-TW': '/zh-Hant', 'pt-BR': '/pt', nb: '/no', fil: '/tl' };
// 소개 페이지가 없는 언어는 영어 페이지로 연결한다.
const NO_PAGE = new Set(['ar', 'fi', 'he']);

function axylUrl(lang) {
  const known = LANGUAGES.some(({ code }) => code === lang) && !NO_PAGE.has(lang);
  const page = known ? PAGE_PATHS[lang] ?? `/${lang}` : '';
  return `https://hiveplatform.ai${page}/hiveaxyl`;
}

module.exports = { axylUrl };
