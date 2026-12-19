'use strict';

// 의존성 없는 마크다운 렌더러. CommonMark의 흔한 문법과 GitHub 확장(표, 작업 목록,
// 취소선, 주소 자동 링크)을 다룬다.
//
// 보안: 마크다운 안의 HTML 태그는 실행하지 않고 글자 그대로 보여 준다. 링크와 이미지
// 주소는 http(s)·mailto·상대 경로 등만 허용한다(javascript: 등은 버린다).

const { highlight, resolveLanguage } = require('./highlight');

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

// 인라인 처리 중 이미 만든 HTML 조각을 넣어 두는 자리표시자.
const HOLD_OPEN = '\u0001';
const HOLD_CLOSE = '\u0002';
const HOLD_RE = /\u0001(\d+)\u0002/g;
const MAX_NESTING = 50;
// 한 문단이 이보다 길면 인라인 문법(링크·강조 등)을 해석하지 않고 글자 그대로 보여 준다.
// 정규식 처리 시간이 문단 길이에 묶이도록 하는 안전장치다.
const INLINE_LIMIT = 20000;

/** 표의 구분 줄(| --- | :-: |)인지. 정규식으로 하면 공백이 긴 줄에서 시간이 제곱으로 늘어난다. */
function isTableSep(line) {
  let row = line.trim();
  if (!row.includes('-') || /^ {4}/.test(line)) return false;
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|')) row = row.slice(0, -1);
  return row.split('|').every((cell) => /^:?-+:?$/.test(cell.trim()));
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '©', reg: '®', trade: '™',
  hellip: '…', mdash: '—', ndash: '–', laquo: '«', raquo: '»', middot: '·', times: '×', rarr: '→', larr: '←' };

// 숫자 문자 참조로 만들 수 없는 문자: 제어 문자(탭·줄바꿈 제외)와 대리 쌍 절반.
// 특히 \u0001·\u0002는 렌더러가 내부 자리표시자로 쓰므로 입력에서 만들어지면 안 된다.
const forbiddenCode = (code) => code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
  || (code < 0x20 && code !== 0x09 && code !== 0x0a) || code === 0x7f;

function decodeEntities(text) {
  return text.replace(/&(#x[\da-fA-F]{1,6}|#\d{1,7}|[A-Za-z]+);/g, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return forbiddenCode(code) ? '\ufffd' : String.fromCodePoint(code);
    }
    return ENTITIES[body] ?? whole;
  });
}

/** 링크·이미지 주소로 쓸 수 있는지 확인하고 안전하게 다듬는다. 안 되면 null. */
function safeUrl(raw, { image = false } = {}) {
  const url = decodeEntities(raw.trim()).replace(/[\u0000-\u001f\u007f]/g, '');
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url)?.[1]?.toLowerCase();
  if (scheme) {
    const allowed = image ? ['http', 'https'] : ['http', 'https', 'mailto', 'tel'];
    if (!allowed.includes(scheme)) {
      if (!(image && scheme === 'data' && /^data:image\/(png|jpe?g|gif|webp|avif|bmp);/i.test(url))) return null;
    }
  }
  // 공백·따옴표 등은 퍼센트 인코딩해서 속성 밖으로 새지 않게 한다.
  return url.replace(/[\s"'<>`]/g, (ch) => encodeURIComponent(ch));
}

/** 제목으로 #앵커 이름을 만든다(GitHub 방식에 가깝게). */
function slugify(text) {
  return text
    .toLowerCase()
    .trim()
    .replace(/<[^>]*>/g, '')
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

// ---------------------------------------------------------------- 인라인

class Inline {
  constructor(refs) {
    this.refs = refs;
  }

  render(text) {
    const held = [];
    const hold = (html) => `${HOLD_OPEN}${held.push(html) - 1}${HOLD_CLOSE}`;
    let s = text.replace(/[\u0001\u0002]/g, '');
    if (s.length > INLINE_LIMIT) return escapeHtml(decodeEntities(s));

    // 1. 코드 조각: 안쪽은 다른 문법을 해석하지 않는다.
    s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (whole, ticks, body) => {
      let code = body.replace(/\n/g, ' ');
      if (/^ .* $/.test(code) && code.trim()) code = code.slice(1, -1);
      return hold(`<code>${escapeHtml(code)}</code>`);
    });

    // 2. 백슬래시 이스케이프와 줄 끝 백슬래시(강제 줄바꿈).
    s = s.replace(/\\\n/g, () => hold('<br>\n'));
    s = s.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, (whole, ch) => hold(escapeHtml(ch)));

    // 3. <주소> 형태의 자동 링크.
    s = s.replace(/<((?:https?|mailto|ftp):[^\s<>]*|[\w.+-]+@[\w-]+(?:\.[\w-]+)+)>/gi, (whole, target) => {
      const href = safeUrl(target.includes(':') ? target : `mailto:${target}`);
      return href ? hold(`<a href="${escapeHtml(href)}">${escapeHtml(target)}</a>`) : whole;
    });

    // 4. 이미지와 링크. 안쪽 대괄호 한 단계까지 허용한다.
    // 안쪽 대괄호·괄호 안에는 같은 괄호가 다시 올 수 없게 해서, 닫히지 않은 괄호가 많아도 끝까지 훑지 않게 한다.
    const label = String.raw`((?:\[[^\[\]]*\]|\\.|[^\[\]\\])*)`;
    const dest = String.raw`\(\s*(<[^>\n]*>|(?:\([^()\s]*\)|[^()\s])*)(?:\s+("[^"]*"|'[^']*'|\([^()]*\)))?\s*\)`;
    const linkRe = new RegExp(String.raw`(!?)\[${label}\]${dest}`, 'g');
    const refRe = new RegExp(String.raw`(!?)\[${label}\](?:\[([^\[\]]*)\])?`, 'g');
    const makeLink = (bang, inner, url, title) => {
      const href = safeUrl(url.replace(/^<|>$/g, ''), { image: Boolean(bang) });
      const titleAttr = title ? ` title="${escapeHtml(decodeEntities(title.slice(1, -1)))}"` : '';
      if (bang) {
        const alt = escapeHtml(this.plain(inner));
        return href ? hold(`<img src="${escapeHtml(href)}" alt="${alt}"${titleAttr} loading="lazy">`) : alt;
      }
      const body = this.render(inner);
      return href ? hold(`<a href="${escapeHtml(href)}"${titleAttr}>${body}</a>`) : hold(body);
    };
    s = s.replace(linkRe, (whole, bang, inner, url, title) => makeLink(bang, inner, url, title));
    s = s.replace(refRe, (whole, bang, inner, ref) => {
      const key = normalizeRef(ref || inner);
      const def = this.refs.get(key);
      if (!def) return whole;
      return makeLink(bang, inner, def.url, def.title ? `"${def.title}"` : null);
    });

    // 5. 주소 자동 링크(GitHub 확장): https://… 또는 www.…
    s = s.replace(/(^|[\s(*_~])((?:https?:\/\/|www\.)[^\s<>\u0001\u0002]*[^\s<>\u0001\u0002.,:;"')\]*_~!?])/gi,
      (whole, lead, target) => {
        const href = safeUrl(target.startsWith('www.') ? `http://${target}` : target);
        return href ? lead + hold(`<a href="${escapeHtml(href)}">${escapeHtml(target)}</a>`) : whole;
      });

    // 6. 남은 글자는 이스케이프한다. HTML 태그도 글자 그대로 보인다.
    //    &amp; 같은 엔티티는 디코드한 뒤 다시 이스케이프해서 한 번만 표시되게 한다.
    s = escapeHtml(decodeEntities(s));

    // 7. 강조와 취소선. 굵게를 먼저 처리해야 *기울임*과 섞이지 않는다.
    for (let round = 0; round < 3; round++) {
      const before = s;
      // 안쪽은 같은 구분자를 넘지 못한다. 닫는 표시를 찾느라 문단 끝까지 훑는 일을 막는다.
      s = s.replace(/\*\*(?=\S)((?:[^*]|\*(?!\*))*?\S)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/(^|[^\p{L}\p{N}_])__(?=\S)((?:[^_]|_(?!_))*?\S)__(?![\p{L}\p{N}_])/gu, '$1<strong>$2</strong>');
      s = s.replace(/\*(?=[^\s*])([^*]*?[^\s*])\*/g, '<em>$1</em>');
      s = s.replace(/(^|[^\p{L}\p{N}_])_(?=[^\s_])([^_]*?[^\s_])_(?![\p{L}\p{N}_])/gu, '$1<em>$2</em>');
      s = s.replace(/~~(?=\S)((?:[^~]|~(?!~))*?\S)~~/g, '<del>$1</del>');
      if (s === before) break;
    }

    // 8. 줄 끝 공백 두 개는 강제 줄바꿈.
    // 공백이 이어지는 곳의 첫 칸에서만 시도한다(칸마다 다시 시도하면 긴 공백에서 시간이 제곱으로 는다).
    s = s.replace(/(?<! ) {2,}\n/g, '<br>\n');

    // 자리표시자를 되돌린다(안에 또 자리표시자가 있을 수 있다).
    for (let depth = 0; depth < 5 && s.includes(HOLD_OPEN); depth++) {
      s = s.replace(HOLD_RE, (whole, index) => held[Number(index)] ?? '');
    }
    return s;
  }

  /** 꾸밈을 뺀 글자(이미지 alt, 문서 제목 등). */
  plain(text) {
    return decodeEntities(this.render(text).replace(/<[^>]*>/g, ''));
  }
}

const normalizeRef = (label) => label.trim().replace(/\s+/g, ' ').toLowerCase();

// ---------------------------------------------------------------- 블록

const RE = {
  blank: /^\s*$/,
  fence: /^( {0,3})(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/,
  atx: /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/,
  setext: /^ {0,3}(=+|-+)[ \t]*$/,
  hr: /^ {0,3}((?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/,
  quote: /^ {0,3}> ?/,
  list: /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+|$)/,
  indented: /^(?: {4}|\t)/,
  refDef: /^ {0,3}\[([^\]]+)\]:\s*<?([^\s>]+)>?(?:\s+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)))?\s*$/,
};

function splitRow(line) {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  const cells = [];
  let cell = '';
  let ticks = 0;
  for (let i = 0; i < row.length; i++) {
    const ch = row[i];
    if (ch === '\\' && row[i + 1] === '|') { cell += '|'; i++; continue; }
    if (ch === '`') ticks ^= 1;
    if (ch === '|' && !ticks) { cells.push(cell.trim()); cell = ''; continue; }
    cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

class Renderer {
  constructor() {
    this.depth = 0;
    this.refs = new Map();
    this.inline = new Inline(this.refs);
    this.slugs = new Map();
    this.title = null;
  }

  heading(level, text) {
    const html = this.inline.render(text);
    const plain = this.inline.plain(text);
    if (level === 1 && this.title === null) this.title = plain.trim();
    let slug = slugify(plain) || 'section';
    const count = this.slugs.get(slug) ?? 0;
    this.slugs.set(slug, count + 1);
    if (count > 0) slug = `${slug}-${count}`;
    return `<h${level} id="${escapeHtml(slug)}"><a class="anchor" href="#${escapeHtml(slug)}" aria-hidden="true">#</a>${html}</h${level}>\n`;
  }

  /** 참조 링크 정의([이름]: 주소)를 먼저 모은다. 코드 블록 안은 건너뛴다. */
  collectRefs(lines) {
    const kept = [];
    let fence = null;
    let previousBlank = true;
    for (const line of lines) {
      const open = RE.fence.exec(line);
      if (fence) {
        if (open && open[2][0] === fence[0] && open[2].length >= fence.length && !open[3]) fence = null;
        kept.push(line);
        continue;
      }
      if (open) fence = open[2];
      // 참조 정의는 문단 중간에 끼어들 수 없다.
      const def = previousBlank ? RE.refDef.exec(line) : null;
      if (def && !open) {
        const key = normalizeRef(def[1]);
        if (!this.refs.has(key)) this.refs.set(key, { url: def[2], title: def[3] ?? def[4] ?? def[5] ?? null });
        continue;
      }
      previousBlank = RE.blank.test(line) || RE.hr.test(line) || RE.atx.test(line);
      kept.push(line);
    }
    return kept;
  }

  /** 인용·목록이 이보다 깊게 겹치면 그 안쪽은 문단으로 보여 준다(재귀가 스택을 넘지 않도록). */
  blocks(lines) {
    if (this.depth >= MAX_NESTING) {
      const text = lines.join('\n').trim();
      return text ? `<p>${this.inline.render(text)}</p>\n` : '';
    }
    this.depth++;
    try {
      return this.renderBlocks(lines);
    } finally {
      this.depth--;
    }
  }

  renderBlocks(lines) {
    let out = '';
    let i = 0;
    let para = [];

    const flushPara = () => {
      if (para.length) out += `<p>${this.inline.render(para.join('\n').trim())}</p>\n`;
      para = [];
    };

    while (i < lines.length) {
      const line = lines[i];
      let m;

      if (RE.blank.test(line)) { flushPara(); i++; continue; }

      // 펜스 코드 블록
      if ((m = RE.fence.exec(line))) {
        flushPara();
        const [, indent, fence, info] = m;
        const body = [];
        i++;
        while (i < lines.length) {
          const close = RE.fence.exec(lines[i]);
          if (close && close[2][0] === fence[0] && close[2].length >= fence.length && !close[3]) { i++; break; }
          body.push(lines[i].replace(new RegExp(`^ {0,${indent.length}}`), ''));
          i++;
        }
        out += this.codeBlock(body.join('\n'), info);
        continue;
      }

      // 제목
      if ((m = RE.atx.exec(line))) {
        flushPara();
        out += this.heading(m[1].length, m[2] || '');
        i++;
        continue;
      }

      // 밑줄 제목(=== 또는 ---) — 바로 위가 문단일 때만
      if (para.length && (m = RE.setext.exec(line))) {
        out += this.heading(m[1][0] === '=' ? 1 : 2, para.join('\n').trim());
        para = [];
        i++;
        continue;
      }

      // 가로줄
      if (RE.hr.test(line)) {
        flushPara();
        out += '<hr>\n';
        i++;
        continue;
      }

      // 표: 머리 줄 + 구분 줄
      if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const head = splitRow(line);
        const aligns = splitRow(lines[i + 1]).map((cell) => {
          const left = cell.startsWith(':');
          const right = cell.endsWith(':');
          return left && right ? 'center' : right ? 'right' : left ? 'left' : null;
        });
        if (aligns.length === head.length) {
          flushPara();
          i += 2;
          const rows = [];
          while (i < lines.length && !RE.blank.test(lines[i]) && lines[i].includes('|')) rows.push(splitRow(lines[i++]));
          out += this.table(head, aligns, rows);
          continue;
        }
      }

      // 인용
      if (RE.quote.test(line)) {
        flushPara();
        const inner = [];
        while (i < lines.length && !RE.blank.test(lines[i])) {
          if (RE.quote.test(lines[i])) inner.push(lines[i].replace(RE.quote, ''));
          else if (inner.length && !RE.fence.test(lines[i]) && !RE.hr.test(lines[i])) inner.push(lines[i]); // 게으른 이어 쓰기
          else break;
          i++;
          // 빈 > 줄은 인용 안의 빈 줄이다.
          while (i < lines.length && /^ {0,3}>\s*$/.test(lines[i])) { inner.push(''); i++; }
        }
        out += this.blockquote(inner);
        continue;
      }

      // 목록. 문단 중간에서는 "1."이 아닌 번호나 빈 항목으로 끼어들지 않는다.
      if ((m = RE.list.exec(line)) && (!para.length || (m[2].length === 1 || /^1[.)]$/.test(m[2])) && m[3])) {
        flushPara();
        const result = this.list(lines, i);
        out += result.html;
        i = result.next;
        continue;
      }

      // 들여쓴 코드 블록 — 문단 이어 쓰기가 아닐 때만
      if (!para.length && RE.indented.test(line)) {
        const body = [];
        while (i < lines.length && (RE.indented.test(lines[i]) || RE.blank.test(lines[i]))) {
          body.push(lines[i].replace(RE.indented, ''));
          i++;
        }
        while (body.length && RE.blank.test(body[body.length - 1])) body.pop();
        out += this.codeBlock(body.join('\n'), '');
        continue;
      }

      para.push(line.replace(/^ {0,3}/, ''));
      i++;
    }
    flushPara();
    return out;
  }

  codeBlock(code, info) {
    const lang = decodeEntities(info || '').trim().split(/[\s{]/)[0];
    const known = resolveLanguage(lang);
    const cls = lang ? ` class="language-${escapeHtml(lang.toLowerCase())}"` : '';
    const label = lang ? `<span class="code-lang">${escapeHtml(lang)}</span>` : '';
    const body = known ? highlight(code, lang) : escapeHtml(code);
    return `<div class="code-block">${label}<pre><code${cls}>${body}${code ? '\n' : ''}</code></pre></div>\n`;
  }

  table(head, aligns, rows) {
    const cell = (tag, text, index) => {
      const align = aligns[index] ? ` style="text-align:${aligns[index]}"` : '';
      return `<${tag}${align}>${this.inline.render(text ?? '')}</${tag}>`;
    };
    const headHtml = `<tr>${head.map((text, index) => cell('th', text, index)).join('')}</tr>`;
    const bodyHtml = rows
      .map((row) => `<tr>${head.map((_, index) => cell('td', row[index], index)).join('')}</tr>`)
      .join('\n');
    return `<div class="table-wrap"><table>\n<thead>${headHtml}</thead>\n${rows.length ? `<tbody>\n${bodyHtml}\n</tbody>\n` : ''}</table></div>\n`;
  }

  blockquote(lines) {
    // GitHub 알림 문법: > [!NOTE]
    const alert = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i.exec(lines[0] || '');
    if (alert) {
      const kind = alert[1].toLowerCase();
      const title = kind[0].toUpperCase() + kind.slice(1);
      return `<div class="alert alert-${kind}"><p class="alert-title">${title}</p>\n${this.blocks(lines.slice(1))}</div>\n`;
    }
    return `<blockquote>\n${this.blocks(lines)}</blockquote>\n`;
  }

  list(lines, start) {
    const first = RE.list.exec(lines[start]);
    const ordered = /\d/.test(first[2]);
    const delimiter = first[2].slice(-1);
    const startNumber = ordered ? parseInt(first[2], 10) : 1;
    const items = [];
    let loose = false;
    let i = start;

    // 같은 목록을 잇는 항목인지(종류와 구분 기호가 같아야 한다).
    const sameList = (line) => {
      const m = line === undefined ? null : RE.list.exec(line);
      return m && /\d/.test(m[2]) === ordered && m[2].slice(-1) === delimiter ? m : null;
    };

    while (i < lines.length) {
      const m = sameList(lines[i]);
      if (!m) break;
      if (RE.hr.test(lines[i]) && !ordered) break; // "* * *"는 가로줄
      // 항목 내용이 시작하는 열. 내용이 비었거나 공백이 5칸 이상이면 표시 뒤 한 칸으로 본다.
      const spaces = m[3].replace(/\t/g, '    ').length;
      const width = m[1].length + m[2].length + (spaces >= 1 && spaces <= 4 ? spaces : 1);
      const body = [lines[i].slice(m[0].length - (spaces > 4 ? spaces - 1 : 0))];
      i++;
      let sawBlank = false;
      while (i < lines.length) {
        const line = lines[i];
        if (RE.blank.test(line)) { body.push(''); sawBlank = true; i++; continue; }
        const indent = line.match(/^ */)[0].length;
        if (indent >= width) {
          body.push(line.slice(width));
          if (sawBlank) loose = true;
          sawBlank = false;
          i++;
          continue;
        }
        if (sawBlank) break;
        // 게으른 이어 쓰기: 다른 블록이 시작하지 않으면 문단을 이어 간다.
        if (RE.list.test(line) || RE.fence.test(line) || RE.atx.test(line) || RE.quote.test(line) || RE.hr.test(line)) break;
        body.push(line);
        i++;
      }
      // 항목 끝의 빈 줄은 다음 항목과의 간격이다. 다음 항목이 있으면 느슨한 목록.
      let trailing = 0;
      while (body.length > 1 && body[body.length - 1] === '') { body.pop(); trailing++; }
      const continues = Boolean(sameList(lines[i]));
      if (trailing && continues) loose = true;
      items.push(body);
      if (trailing && !continues) break;
    }

    const tag = ordered ? 'ol' : 'ul';
    const startAttr = ordered && startNumber !== 1 ? ` start="${startNumber}"` : '';
    const itemsHtml = items.map((body) => {
      let task = '';
      const check = /^\[([ xX])\][ \t]+/.exec(body[0]);
      if (check) {
        task = `<input type="checkbox" disabled${check[1] === ' ' ? '' : ' checked'}> `;
        body[0] = body[0].slice(check[0].length);
      }
      let inner = this.blocks(body);
      if (!loose) {
        // 촘촘한 목록에서는 문단을 <p>로 감싸지 않는다.
        inner = inner.replace(/<p>([\s\S]*?)<\/p>\n/g, '$1\n');
      }
      inner = inner.replace(/\n$/, '');
      return `<li${check ? ' class="task"' : ''}>${task}${inner}</li>`;
    }).join('\n');
    return { html: `<${tag}${startAttr}>\n${itemsHtml}\n</${tag}>\n`, next: i };
  }
}

/**
 * 마크다운을 HTML로 바꾼다.
 * { html, title } — title은 첫 번째 1단계 제목(없으면 null).
 */
function renderMarkdown(source) {
  let text = String(source).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  // YAML 머리말(--- ... ---)은 본문에서 뺀다. title이 있으면 문서 제목으로 쓴다.
  let frontTitle = null;
  const front = /^---\n([\s\S]*?)\n(?:---|\.\.\.)\n/.exec(text);
  if (front) {
    frontTitle = /^title:\s*["']?(.*?)["']?\s*$/m.exec(front[1])?.[1] || null;
    text = text.slice(front[0].length);
  }
  const lines = text.split('\n').map((line) => line.replace(/^\t+/, (tabs) => '    '.repeat(tabs.length)));
  const renderer = new Renderer();
  const html = renderer.blocks(renderer.collectRefs(lines));
  return { html, title: frontTitle || renderer.title };
}

module.exports = { renderMarkdown, slugify };
