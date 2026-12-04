'use strict';

// 번역 파일 검사: 기준(en.json)과 키가 같은지, {자리표시자}가 보존됐는지, 빈 문구가 없는지.
//   node scripts/check-locales.js            모든 언어
//   node scripts/check-locales.js ja de      지정한 언어만

const fs = require('node:fs');
const path = require('node:path');
const { LANGUAGES } = require('../lib/languages');

const DIR = path.join(__dirname, '..', 'public', 'locales');
const placeholders = (text) => (text.match(/\{[a-z]+\}/g) || []).sort().join(' ');

/** 언어 하나를 검사해 문제 목록을 돌려준다(없으면 빈 배열). */
function checkLocale(code) {
  const base = JSON.parse(fs.readFileSync(path.join(DIR, 'en.json'), 'utf8'));
  const file = path.join(DIR, `${code}.json`);
  if (!fs.existsSync(file)) return [`${code}.json 파일이 없습니다`];

  let messages;
  try {
    messages = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return [`JSON 형식 오류: ${err.message}`];
  }

  const problems = [];
  for (const key of Object.keys(base)) {
    const value = messages[key];
    if (typeof value !== 'string' || value.trim() === '') {
      problems.push(`빠진 문구: ${key}`);
    } else if (placeholders(value) !== placeholders(base[key])) {
      problems.push(`자리표시자 불일치: ${key} (기준: "${placeholders(base[key])}", 번역: "${placeholders(value)}")`);
    } else if (/[<>]/.test(value)) {
      problems.push(`HTML 태그는 쓸 수 없습니다: ${key}`);
    }
  }
  for (const key of Object.keys(messages)) {
    if (!(key in base)) problems.push(`기준에 없는 키: ${key}`);
  }
  return problems;
}

if (require.main === module) {
  const codes = process.argv.length > 2 ? process.argv.slice(2) : LANGUAGES.map((language) => language.code);
  let failed = false;
  for (const code of codes) {
    const problems = checkLocale(code);
    console.log(`${problems.length ? 'FAIL' : 'ok  '}  ${code}${problems.length ? `\n      ${problems.join('\n      ')}` : ''}`);
    failed = failed || problems.length > 0;
  }
  process.exitCode = failed ? 1 : 0;
}

module.exports = { checkLocale };
