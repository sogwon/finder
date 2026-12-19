'use strict';

// 마크다운 원문 보기용 구문 강조. 렌더링 페이지의 "원본" 탭에 쓰며, 줄 번호를 붙일 수 있도록
// 줄마다 따로 닫힌 HTML 조각을 돌려준다. 코드 블록 안은 언어에 맞춰 lib/highlight.js로 칠한다.
//
//   hl-k 기호(#, -, >, ```, | 등)   md-h 제목   md-b 굵게   md-i 기울임   hl-s 인라인 코드
//   hl-f 링크 글자   hl-a 주소   hl-t 코드 블록 언어   hl-c 이스케이프·주석

const { highlight, resolveLanguage } = require('./highlight');

const escapeHtml = (text) => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const span = (cls, html) => (html ? `<span class="${cls}">${html}</span>` : '');
const mark = (cls, text) => span(cls, escapeHtml(text));

// 이보다 긴 줄은 강조하지 않고 글자 그대로 보여 준다(정규식 처리 시간을 줄 길이에 묶어 두는 안전장치).
const LINE_LIMIT = 4000;

/** 표의 구분 줄(| --- | :-: |)인지. */
function isTableSep(line) {
  let row = line.trim();
  if (!row.includes('|') || !row.includes('-')) return false;
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|')) row = row.slice(0, -1);
  return row.split('|').every((cell) => /^:?-+:?$/.test(cell.trim()));
}

/**
 * 여러 줄에 걸친 강조 HTML을 줄마다 나눈다. 줄 끝에서 열린 <span>을 닫고 다음 줄에서 다시 연다.
 * 입력의 글자는 이미 이스케이프되어 있으므로 "<"는 태그의 시작뿐이다.
 */
function splitHtmlLines(html) {
  const lines = [];
  const open = [];
  let line = '';
  for (const [token] of html.matchAll(/<span [^>]*>|<\/span>|\n|[^<\n]+/g)) {
    if (token === '\n') {
      lines.push(line + '</span>'.repeat(open.length));
      line = open.join('');
    } else {
      if (token.startsWith('<span')) open.push(token);
      else if (token === '</span>') open.pop();
      line += token;
    }
  }
  lines.push(line);
  return lines;
}

// 줄 안의 강조: 이스케이프, 인라인 코드, 이미지·링크, 자동 링크, 굵게, 기울임, (표 안이면) 칸 구분선.
const INLINE = new RegExp([
  /(?<esc>\\[\\`*_{}[\]()#+\-.!|>~<])/,
  /(?<code>(?<ticks>`+)[^`][\s\S]*?(?<!`)\k<ticks>(?!`)|`+)/,
  /(?<link>!?\[[^[\]\n]*\]\([^()\s]*(?:\s+"[^"\n]*")?\)|!?\[[^[\]\n]*\]\[[^[\]\n]*\])/,
  /(?<auto><https?:\/\/[^>\s]+>|https?:\/\/[^\s<>()]+)/,
  /(?<strong>\*\*(?!\s)(?:[^*\n]|\*(?!\*))*?\S\*\*|__(?!\s)(?:[^_\n]|_(?!_))*?\S__)/,
  /(?<em>(?<![\w*])\*(?![\s*])[^*\n]*?[^\s*]\*(?!\*)|(?<![\w_])_(?![\s_])[^_\n]*?[^\s_]_(?![\w_])|(?<![\w*])\*[^\s*]\*(?!\*)|(?<![\w_])_[^\s_]_(?![\w_]))/,
  /(?<pipe>\|)/,
].map((part) => part.source).join('|'), 'g');

function inline(text, { table = false } = {}) {
  let out = '';
  let pos = 0;
  for (const found of text.matchAll(INLINE)) {
    const { esc, code, link, auto, strong, em, pipe } = found.groups;
    if (pipe && !table) continue;
    // 한 번에 하나만 맞으므로 아직 지나지 않은 부분부터 처리한다.
    if (found.index < pos) continue;
    out += escapeHtml(text.slice(pos, found.index));
    pos = found.index + found[0].length;
    if (esc) out += mark('hl-c', esc);
    else if (code) out += mark('hl-s', code);
    else if (link) {
      const parts = /^(!?\[)([^\]\n]*)(\])([([])([\s\S]*)([)\]])$/.exec(link);
      out += mark('hl-k', parts[1]) + span('hl-f', inline(parts[2])) + mark('hl-k', parts[3] + parts[4])
        + mark('hl-a', parts[5]) + mark('hl-k', parts[6]);
    } else if (auto) out += mark('hl-a', auto);
    else if (strong) out += span('md-b', mark('hl-k', strong.slice(0, 2)) + inline(strong.slice(2, -2)) + mark('hl-k', strong.slice(-2)));
    else if (em) out += span('md-i', mark('hl-k', em[0]) + inline(em.slice(1, -1)) + mark('hl-k', em.slice(-1)));
    else if (pipe) out += mark('hl-k', pipe);
  }
  return out + escapeHtml(text.slice(pos));
}

/** 코드 블록 밖의 한 줄. */
function blockLine(line) {
  if (line.length > LINE_LIMIT) return escapeHtml(line);
  let match;
  // 인용 표시(>)는 몇 겹이든 반복문으로 벗긴다(재귀로 하면 ">>>>…"에서 스택이 넘친다).
  let prefix = '';
  while ((match = /^( {0,3}>[ \t]?)/.exec(line))) {
    prefix += mark('hl-k', match[1]);
    line = line.slice(match[1].length);
  }
  return prefix + blockBody(line);
}

function blockBody(line) {
  let match;
  if (/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line) || /^ {0,3}=+[ \t]*$/.test(line)) return mark('hl-k', line);
  if ((match = /^( {0,3})(#{1,6})([ \t]+.*|[ \t]*)$/.exec(line))) {
    return escapeHtml(match[1]) + mark('hl-k', match[2]) + span('md-h', inline(match[3]));
  }
  if ((match = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(\[[ xX]\][ \t]+)?(.*)$/.exec(line))) {
    return escapeHtml(match[1]) + mark('hl-k', match[2]) + escapeHtml(match[3])
      + (match[4] ? mark('hl-k', match[4]) : '') + inline(match[5]);
  }
  // 표의 구분 줄(| --- | :-: |)과 표의 줄
  if (isTableSep(line)) return mark('hl-k', line);
  if (/^[ \t]*\|/.test(line)) return inline(line, { table: true });
  // HTML 블록
  if (/^ {0,3}<(?:[A-Za-z][\w-]*|\/[A-Za-z]|!--)/.test(line)) return highlight(line, 'html');
  // 참조 링크 정의: [이름]: 주소
  if ((match = /^( {0,3})(\[[^\]\n]+\]:)([ \t]+)(\S+)(.*)$/.exec(line))) {
    return escapeHtml(match[1]) + mark('hl-f', match[2]) + escapeHtml(match[3]) + mark('hl-a', match[4]) + inline(match[5]);
  }
  return inline(line);
}

/** 마크다운 원문을 강조한 HTML 조각을 줄마다 담아 돌려준다. */
function highlightMarkdownSource(source) {
  const lines = source.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
  const out = [];
  let i = 0;

  // 맨 앞의 YAML 프런트매터
  if (lines[0] === '---') {
    const end = lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)[ \t]*$/.test(line));
    if (end > 0) {
      out.push(mark('hl-k', lines[0]));
      if (end > 1) out.push(...splitHtmlLines(highlight(lines.slice(1, end).join('\n'), 'yaml')));
      out.push(mark('hl-k', lines[end]));
      i = end + 1;
    }
  }

  while (i < lines.length) {
    const line = lines[i];
    const fence = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence || (fence[2][0] === '`' && fence[3].includes('`'))) {
      out.push(blockLine(line));
      i += 1;
      continue;
    }
    // 코드 블록: 여는 줄, 안쪽(언어별 강조), 닫는 줄
    const [, indent, marker, info] = fence;
    const lang = info.trim().split(/\s+/)[0];
    out.push(escapeHtml(indent) + mark('hl-k', marker) + mark('hl-t', info));
    const closing = new RegExp(`^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}[ \\t]*$`);
    let end = i + 1;
    while (end < lines.length && !closing.test(lines[end])) end += 1;
    const body = lines.slice(i + 1, end);
    if (body.length) {
      const code = body.join('\n');
      out.push(...splitHtmlLines(resolveLanguage(lang) ? highlight(code, lang) : escapeHtml(code)));
    }
    if (end < lines.length) out.push(mark('hl-k', lines[end]));
    i = end + 1;
  }
  return out;
}

module.exports = { highlightMarkdownSource, splitHtmlLines };
