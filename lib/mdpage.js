'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { renderMarkdown } = require('./markdown');
const { highlightMarkdownSource } = require('./mdsource');
const { isFresh, etagFor } = require('./static');

// 이보다 큰 마크다운은 렌더링하지 않고 원문 그대로 보낸다.
// 렌더링 시간은 크기에 비례하며(최악의 입력에서 1MB에 1초 남짓), 그동안 서버의 다른 요청이 기다린다.
const MAX_RENDER_BYTES = 1024 * 1024;
// 렌더러나 스타일을 바꾸면 올려서, 브라우저에 남은 예전 결과를 쓰지 않게 한다.
const RENDER_VERSION = 'md3-';

// 렌더링한 문서에는 스크립트가 없다. 업로드된 내용이 스크립트를 실행하지 못하도록 막아 둔다.
const MARKDOWN_CSP = [
  "default-src 'none'",
  "img-src * data:",
  'media-src *',
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

const STYLE = `
:root { color-scheme: light dark; --fg: #1f2328; --muted: #59636e; --bg: #fff; --line: #d1d9e0; --soft: #f6f8fa;
  --link: #0969da; --code-bg: #f6f8fa; --mark: rgba(175,184,193,.2);
  --hl-c: #6e7781; --hl-s: #0a3069; --hl-n: #0550ae; --hl-k: #cf222e; --hl-l: #0550ae; --hl-t: #953800;
  --hl-a: #0550ae; --hl-f: #8250df; --hl-p: #116329; --hl-ins-bg: #dafbe1; --hl-ins: #116329; --hl-del-bg: #ffebe9; --hl-del: #82071e; }
@media (prefers-color-scheme: dark) {
  :root { --fg: #e6edf3; --muted: #9198a1; --bg: #0d1117; --line: #3d444d; --soft: #151b23; --link: #4493f8;
    --code-bg: #151b23; --mark: rgba(101,108,118,.2);
    --hl-c: #9198a1; --hl-s: #a5d6ff; --hl-n: #79c0ff; --hl-k: #ff7b72; --hl-l: #79c0ff; --hl-t: #ffa657;
    --hl-a: #79c0ff; --hl-f: #d2a8ff; --hl-p: #7ee787; --hl-ins-bg: #033a16; --hl-ins: #aff5b4; --hl-del-bg: #67060c; --hl-del: #ffdcd7; }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--fg); line-height: 1.65; font-size: 16px; overflow-wrap: break-word;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", "Apple SD Gothic Neo", "Malgun Gothic", Helvetica, Arial, sans-serif; }
.markdown { max-width: 860px; margin: 0 auto; padding: 48px 32px 96px; }
@media (max-width: 640px) { .markdown { padding: 24px 18px 64px; } }
.markdown > :first-child { margin-top: 0; }
h1, h2, h3, h4, h5, h6 { margin: 1.6em 0 .6em; line-height: 1.3; font-weight: 600; position: relative; }
h1 { font-size: 2em; padding-bottom: .3em; border-bottom: 1px solid var(--line); }
h2 { font-size: 1.5em; padding-bottom: .3em; border-bottom: 1px solid var(--line); }
h3 { font-size: 1.25em; } h4 { font-size: 1em; } h5 { font-size: .875em; } h6 { font-size: .85em; color: var(--muted); }
.anchor { position: absolute; margin-inline-start: -1em; padding-inline-end: .25em; color: var(--muted); text-decoration: none;
  opacity: 0; font-weight: 400; }
h1:hover .anchor, h2:hover .anchor, h3:hover .anchor, h4:hover .anchor, h5:hover .anchor, h6:hover .anchor, .anchor:focus { opacity: 1; }
p, ul, ol, blockquote, table, .code-block, .alert, .table-wrap { margin: 0 0 1em; }
a { color: var(--link); text-decoration: none; } a:hover { text-decoration: underline; }
img { max-width: 100%; height: auto; }
hr { height: 4px; border: 0; margin: 1.5em 0; background: var(--line); border-radius: 2px; }
ul, ol { padding-inline-start: 2em; } li + li { margin-top: .25em; } li > ul, li > ol { margin: .25em 0 0; }
li.task { list-style: none; } li.task > input { margin: 0 .35em 0 -1.4em; vertical-align: middle; }
blockquote { padding: 0 1em; color: var(--muted); border-inline-start: .25em solid var(--line); }
blockquote > :last-child, .alert > :last-child, li > :last-child { margin-bottom: 0; }
code { font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "D2Coding", monospace; font-size: .875em; }
:not(pre) > code { padding: .2em .4em; border-radius: 6px; background: var(--mark); }
.code-block { position: relative; }
.code-lang { position: absolute; top: 6px; inset-inline-end: 10px; font: 12px ui-monospace, Consolas, monospace; color: var(--muted);
  user-select: none; }
pre { margin: 0; padding: 16px; overflow: auto; border-radius: 8px; background: var(--code-bg); line-height: 1.5; }
pre code { font-size: 13.6px; white-space: pre; tab-size: 4; }
.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; margin: 0; }
th, td { padding: 6px 13px; border: 1px solid var(--line); }
th { font-weight: 600; background: var(--soft); }
tbody tr:nth-child(2n) { background: var(--soft); }
del { color: var(--muted); }
.alert { padding: .5em 1em; border-inline-start: .25em solid var(--alert); }
.alert-title { margin: 0 0 .4em; font-weight: 600; color: var(--alert); }
.alert-note { --alert: #0969da; } .alert-tip { --alert: #1a7f37; } .alert-important { --alert: #8250df; }
.alert-warning { --alert: #9a6700; } .alert-caution { --alert: #cf222e; }
@media (prefers-color-scheme: dark) { .alert-note { --alert: #4493f8; } .alert-tip { --alert: #3fb950; }
  .alert-important { --alert: #ab7df8; } .alert-warning { --alert: #d29922; } .alert-caution { --alert: #f85149; } }
.hl-c { color: var(--hl-c); font-style: italic; } .hl-s { color: var(--hl-s); } .hl-n { color: var(--hl-n); }
.hl-k { color: var(--hl-k); } .hl-l { color: var(--hl-l); } .hl-t { color: var(--hl-t); } .hl-a { color: var(--hl-a); }
.hl-f { color: var(--hl-f); } .hl-p { color: var(--hl-p); }
.hl-ins { display: inline-block; min-width: 100%; color: var(--hl-ins); background: var(--hl-ins-bg); }
.hl-del { display: inline-block; min-width: 100%; color: var(--hl-del); background: var(--hl-del-bg); }

/* 렌더링 · 원본 탭. 문서에 스크립트를 쓸 수 없으므로 라디오 버튼과 CSS로 전환한다. */
.view-input { position: absolute; opacity: 0; pointer-events: none; }
.tabs { position: sticky; top: 0; z-index: 1; background: var(--bg); border-bottom: 1px solid var(--line); }
.tabs-inner { display: flex; align-items: flex-end; gap: 4px; max-width: 860px; margin: 0 auto; padding: 10px 32px 0; }
@media (max-width: 640px) { .tabs-inner { padding-inline: 18px; } }
.tab { padding: 6px 14px 8px; border-bottom: 2px solid transparent; margin-bottom: -1px; color: var(--muted); font-size: 14px;
  font-weight: 600; cursor: pointer; user-select: none; }
.tab:hover { color: var(--fg); }
#view-rendered:checked ~ .tabs [for="view-rendered"], #view-source:checked ~ .tabs [for="view-source"] {
  color: var(--fg); border-bottom-color: var(--link); }
#view-rendered:focus-visible ~ .tabs [for="view-rendered"], #view-source:focus-visible ~ .tabs [for="view-source"] {
  outline: 2px solid var(--link); outline-offset: -2px; border-radius: 6px 6px 0 0; }
.raw-link { margin-inline-start: auto; padding: 6px 0 8px; font-size: 13px; }
.source { display: none; max-width: 860px; margin: 0 auto; padding: 32px 32px 96px; }
@media (max-width: 640px) { .source { padding: 20px 18px 64px; } }
#view-source:checked ~ .markdown { display: none; }
#view-source:checked ~ .source { display: block; }
.source pre { padding: 16px 16px 16px 0; }
.source code { display: block; counter-reset: line; font-size: 13.6px; }
.line { display: block; position: relative; min-height: 1.5em; padding-inline-start: 4.2em; white-space: pre-wrap;
  overflow-wrap: anywhere; }
.md-h { color: var(--link); font-weight: 600; } .md-b { font-weight: 700; } .md-i { font-style: italic; }
.line::before { counter-increment: line; content: counter(line); position: absolute; inset-inline-start: 0; width: 3.2em;
  text-align: end; color: var(--muted); opacity: .7; user-select: none; }
@media print { .tabs, .source { display: none !important; } .markdown { display: block !important; max-width: none; padding: 0; }
  .anchor { display: none; } pre { white-space: pre-wrap; } }
`;

// 탭 이름의 기본값. 서버가 보는 사람의 언어로 바꿔 넘긴다.
const DEFAULT_LABELS = { rendered: 'Preview', source: 'Source', raw: 'Raw file' };

/** 원문을 구문 강조하고, 줄 번호를 붙일 수 있게 줄마다 나눈다. */
const sourceLines = (source) => highlightMarkdownSource(source)
  .map((line) => `<span class="line">${line}</span>`).join('');

/** 렌더링한 본문과 원문을 탭으로 나눈 완전한 HTML 문서로 감싼다. */
function markdownDocument({ html, title, source = null, labels = {}, lang = null }) {
  const text = { ...DEFAULT_LABELS, ...labels };
  const tabs = source === null ? '' : `<input type="radio" name="view" id="view-rendered" class="view-input" checked>
<input type="radio" name="view" id="view-source" class="view-input">
<nav class="tabs"><div class="tabs-inner">
<label class="tab" for="view-rendered">${escapeHtml(text.rendered)}</label>
<label class="tab" for="view-source">${escapeHtml(text.source)}</label>
<a class="raw-link" href="?raw">${escapeHtml(text.raw)}</a>
</div></nav>
`;
  const sourcePanel = source === null ? '' : `<section class="source"><pre><code>${sourceLines(source)}</code></pre></section>
`;
  return `<!doctype html>
<html${lang ? ` lang="${escapeHtml(lang)}"` : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
${tabs}<article class="markdown">
${html}</article>
${sourcePanel}</body>
</html>
`;
}

/**
 * 브라우저가 문서로 열려는 요청인지. 사이트의 스크립트가 fetch()로 .md 원문을
 * 읽는 경우(Sec-Fetch-Dest: empty)에는 렌더링하지 않고 원문을 준다.
 */
function wantsRendered(req, query) {
  if (query.has('raw')) return false;
  const dest = req.headers['sec-fetch-dest'];
  if (dest !== undefined) return dest === 'document' || dest === 'iframe' || dest === 'frame';
  return /\btext\/html\b/.test(req.headers.accept || '');
}

// 렌더링한 문서를 잠시 보관한다(파일·크기·수정 시각·언어가 같으면 다시 렌더링하지 않는다).
// 같은 큰 문서를 반복해서 요청해도 서버가 매번 렌더링하느라 붙잡히지 않게 한다.
const CACHE_LIMIT_BYTES = 32 * 1024 * 1024;
const cache = new Map(); // key → body(문자열). Map의 순서를 최근 사용 순서로 쓴다.
let cachedBytes = 0;

function cacheGet(key) {
  const body = cache.get(key);
  if (body !== undefined) {
    cache.delete(key);
    cache.set(key, body);
  }
  return body;
}

function cachePut(key, body) {
  const size = body.length * 2;
  if (size > CACHE_LIMIT_BYTES / 4) return;
  if (cache.has(key)) cachedBytes -= cache.get(key).length * 2;
  cache.set(key, body);
  cachedBytes += size;
  for (const [oldKey, oldBody] of cache) {
    if (cachedBytes <= CACHE_LIMIT_BYTES) break;
    cache.delete(oldKey);
    cachedBytes -= oldBody.length * 2;
  }
}

/**
 * 마크다운 파일을 HTML 문서로 렌더링해서 보낸다. 너무 큰 파일이면 false를 돌려주며,
 * 그때는 원문을 보내면 된다.
 */
async function sendMarkdown(req, res, file, stat, { status = 200, headers = {}, labels = {}, lang = null } = {}) {
  if (stat.size > MAX_RENDER_BYTES) return false;
  // 탭 이름이 보는 사람의 언어를 따르므로 언어마다 다른 결과로 본다.
  const etag = etagFor(stat, `${RENDER_VERSION}${lang || ''}-`);
  const head = {
    'Content-Type': 'text/html; charset=utf-8',
    ETag: etag,
    'Last-Modified': stat.mtime.toUTCString(),
    'Content-Security-Policy': MARKDOWN_CSP,
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Sec-Fetch-Dest, Accept, Accept-Language, Cookie',
    ...headers,
  };
  if (status === 200 && isFresh(req, etag, stat)) {
    res.writeHead(304, head);
    res.end();
    return true;
  }
  const key = `${file}\u0000${etag}\u0000${JSON.stringify(labels)}`;
  let body = cacheGet(key);
  if (body === undefined) {
    const source = await fsp.readFile(file, 'utf8');
    const rendered = renderMarkdown(source);
    body = markdownDocument({
      html: rendered.html, title: rendered.title || path.basename(file), source, labels, lang,
    });
    cachePut(key, body);
  }
  head['Content-Length'] = Buffer.byteLength(body);
  res.writeHead(status, head);
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}

module.exports = { sendMarkdown, wantsRendered, markdownDocument };
