'use strict';

// 마크다운 코드 블록용 구문 강조. 서버에서 <span class="hl-*">로 감싸 내보내므로
// 브라우저에서 스크립트를 돌릴 필요가 없다. 완전한 문법 분석기가 아니라, 주석·문자열·
// 숫자·키워드를 구분하는 정도의 가벼운 토크나이저다.
//
//   hl-c 주석   hl-s 문자열   hl-n 숫자   hl-k 키워드   hl-l 상수(true, null 등)
//   hl-t 타입·태그   hl-a 속성   hl-f 함수 호출   hl-p 키(YAML·JSON 등)
//   hl-ins / hl-del 추가·삭제된 줄(diff)

const escapeHtml = (text) => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const words = (text) => new Set(text.split(/\s+/).filter(Boolean));

const SLASH_COMMENTS = [/\/\/[^\n]*/y, /\/\*[\s\S]*?(?:\*\/|$)/y];
const HASH_COMMENT = [/#[^\n]*/y];
const QUOTED = [/"(?:\\[\s\S]|[^"\\\n])*"?/y, /'(?:\\[\s\S]|[^'\\\n])*'?/y];
const NUMBER = /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?)[a-zA-Z]*/y;
const C_LITERALS = 'true false null';

/** 언어 정의. comments·strings는 앞에서부터 차례로 시도하는 정규식(y 플래그). */
const LANGS = {
  js: {
    comments: SLASH_COMMENTS,
    strings: [...QUOTED, /`(?:\\[\s\S]|[^`\\])*`?/y],
    keywords: words(`async await break case catch class const continue debugger default delete do else export extends
      finally for from function get if import in instanceof let new of return set static super switch this throw try
      typeof var void while with yield as implements interface enum type namespace declare abstract private protected
      public readonly keyof satisfies`),
    literals: words('true false null undefined NaN Infinity'),
    types: true,
  },
  python: {
    comments: HASH_COMMENT,
    strings: [/[rbuRBUfF]{0,2}"""[\s\S]*?(?:"""|$)/y, /[rbuRBUfF]{0,2}'''[\s\S]*?(?:'''|$)/y,
      /[rbuRBUfF]{0,2}"(?:\\[\s\S]|[^"\\\n])*"?/y, /[rbuRBUfF]{0,2}'(?:\\[\s\S]|[^'\\\n])*'?/y],
    keywords: words(`and as assert async await break class continue def del elif else except finally for from global if
      import in is lambda nonlocal not or pass raise return try while with yield match case self`),
    literals: words('True False None'),
    types: true,
    decorators: true,
  },
  bash: {
    comments: [/(?<![\w$])#[^\n]*/y],
    strings: [/"(?:\\[\s\S]|[^"\\])*"?/y, /'[^']*'?/y],
    keywords: words(`if then else elif fi for while until do done case esac in function return local export readonly
      declare unset source alias echo exit cd set shift sudo`),
    literals: words('true false'),
    // ${…} 안에 { 가 다시 오면 멈춘다(닫히지 않은 "${"가 많을 때 줄 끝까지 훑지 않도록).
    variables: /\$(?:\{[^{}\n]*\}|[A-Za-z_]\w*|[@*#?$!0-9-])/y,
  },
  css: {
    comments: [/\/\*[\s\S]*?(?:\*\/|$)/y],
    strings: QUOTED,
    css: true,
  },
  sql: {
    comments: [/--[^\n]*/y, /\/\*[\s\S]*?(?:\*\/|$)/y],
    strings: [/'(?:''|[^'])*'?/y, /"(?:""|[^"])*"?/y],
    keywords: words(`select from where and or not insert into values update set delete create table drop alter add
      column index view join inner left right outer full on as group by order having limit offset union all distinct
      case when then else end is in like between exists primary key foreign references default unique with returning
      asc desc begin commit rollback transaction if replace database schema grant revoke cascade constraint`),
    literals: words('null true false'),
    ignoreCase: true,
  },
  go: {
    comments: SLASH_COMMENTS,
    strings: [...QUOTED, /`[^`]*`?/y],
    keywords: words(`break case chan const continue default defer else fallthrough for func go goto if import interface
      map package range return select struct switch type var`),
    literals: words('true false nil iota'),
    types: true,
  },
  c: {
    comments: SLASH_COMMENTS,
    strings: QUOTED,
    keywords: words(`auto break case catch char class const constexpr continue default delete do double else enum explicit
      extern float for friend goto if inline int long mutable namespace new noexcept operator private protected public
      register return short signed sizeof static struct switch template this throw try typedef typename union unsigned
      using virtual void volatile while bool override final nullptr abstract boolean byte extends implements import
      instanceof interface native package super synchronized throws transient var record sealed permits yield
      string object readonly ref out params base checked fixed foreach lock unsafe is as async await get set init
      val fun when data companion lateinit suspend internal open`),
    literals: words('true false null NULL nullptr'),
    types: true,
    preprocessor: true,
  },
  rust: {
    comments: SLASH_COMMENTS,
    strings: [/b?r(#*)"[\s\S]*?(?:"\1|$)/y, /b?"(?:\\[\s\S]|[^"\\])*"?/y, /b?'(?:\\.|[^'\\\n])'/y],
    keywords: words(`as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod
      move mut pub ref return self Self static struct super trait type unsafe use where while`),
    literals: words('true false None Some Ok Err'),
    types: true,
    macros: true,
  },
  ruby: {
    comments: HASH_COMMENT,
    strings: QUOTED,
    keywords: words(`alias and begin break case class def defined do else elsif end ensure for if in module next not or
      redo rescue retry return self super then undef unless until when while yield require attr_accessor`),
    literals: words('true false nil'),
    types: true,
    symbols: true,
  },
  php: {
    comments: [...SLASH_COMMENTS, /#[^\n]*/y],
    strings: QUOTED,
    keywords: words(`abstract and array as break callable case catch class clone const continue declare default do echo
      else elseif empty enddeclare endfor endforeach endif endswitch endwhile extends final finally fn for foreach function
      global goto if implements include include_once instanceof insteadof interface isset list match namespace new or
      print private protected public readonly require require_once return static switch throw trait try unset use var
      while yield`),
    literals: words('true false null TRUE FALSE NULL'),
    variables: /\$[A-Za-z_]\w*/y,
    types: true,
  },
  swift: {
    comments: SLASH_COMMENTS,
    strings: [/"""[\s\S]*?(?:"""|$)/y, /"(?:\\[\s\S]|[^"\\\n])*"?/y],
    keywords: words(`associatedtype class deinit enum extension fileprivate func import init inout internal let open
      operator private protocol public static struct subscript typealias var break case continue default defer do else
      fallthrough for guard if in repeat return switch where while as catch is rethrows super self throw throws try
      async await some any`),
    literals: words('true false nil'),
    types: true,
  },
  lua: {
    comments: [/--\[\[[\s\S]*?(?:\]\]|$)/y, /--[^\n]*/y],
    strings: [...QUOTED, /\[\[[\s\S]*?(?:\]\]|$)/y],
    keywords: words('and break do else elseif end for function goto if in local not or repeat return then until while'),
    literals: words('true false nil'),
  },
  json: {
    comments: SLASH_COMMENTS,
    strings: [/"(?:\\[\s\S]|[^"\\\n])*"?/y],
    literals: words(C_LITERALS),
    keys: true,
  },
  yaml: { yaml: true },
  ini: { ini: true },
  markup: { markup: true },
  diff: { diff: true },
};

const ALIASES = {
  javascript: 'js', jsx: 'js', mjs: 'js', cjs: 'js', ts: 'js', typescript: 'js', tsx: 'js', node: 'js',
  py: 'python', python3: 'python', gyp: 'python',
  sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', shellscript: 'bash', dockerfile: 'bash', docker: 'bash',
  makefile: 'bash', make: 'bash', powershell: 'bash', ps1: 'bash', ps: 'bash',
  scss: 'css', less: 'css', sass: 'css',
  golang: 'go',
  cpp: 'c', 'c++': 'c', cc: 'c', h: 'c', hpp: 'c', cxx: 'c', objc: 'c', 'objective-c': 'c', java: 'c', kotlin: 'c',
  kt: 'c', kts: 'c', cs: 'c', csharp: 'c', 'c#': 'c', dart: 'c', scala: 'c', groovy: 'c', gradle: 'c', glsl: 'c',
  hlsl: 'c', shader: 'c', proto: 'c', protobuf: 'c',
  rs: 'rust',
  rb: 'ruby',
  yml: 'yaml',
  toml: 'ini', conf: 'ini', cfg: 'ini', properties: 'ini', env: 'ini', dotenv: 'ini',
  html: 'markup', htm: 'markup', xml: 'markup', svg: 'markup', vue: 'markup', svelte: 'markup', xhtml: 'markup',
  plist: 'markup',
  patch: 'diff',
  jsonc: 'json', json5: 'json', geojson: 'json', webmanifest: 'json',
  pgsql: 'sql', mysql: 'sql', sqlite: 'sql', plsql: 'sql', postgres: 'sql', postgresql: 'sql',
};

/** 코드 블록의 언어 표기("js", "TypeScript" 등)를 정의 이름으로 바꾼다. 모르면 null. */
function resolveLanguage(name) {
  const key = String(name || '').trim().toLowerCase();
  if (!key) return null;
  if (LANGS[key]) return key;
  return ALIASES[key] ?? null;
}

const wrap = (cls, text) => `<span class="hl-${cls}">${escapeHtml(text)}</span>`;

/** 정규식 목록 중 pos에서 맞는 첫 결과. */
function matchAt(patterns, code, pos) {
  for (const pattern of patterns || []) {
    pattern.lastIndex = pos;
    const found = pattern.exec(code);
    if (found && found[0].length > 0) return found[0];
  }
  return null;
}

const IDENT = /[A-Za-z_$\u00c0-\uffff][\w$\u00c0-\uffff]*/y;
const CSS_TOKEN = /@[\w-]+|#[\da-fA-F]{3,8}\b|-?(?:\d+\.?\d*|\.\d+)(?:[a-z%]+)?|[\w-]+(?=\s*:(?!:))|[.#][\w-]+|::?[\w-]+|[\w-]+/y;

/** 주석·문자열·숫자·식별자를 차례로 잘라 가며 감싼다. 대부분의 언어가 여기를 지난다. */
function highlightGeneric(code, lang) {
  let out = '';
  let plain = '';
  let pos = 0;
  const flush = () => { out += escapeHtml(plain); plain = ''; };
  const emit = (cls, text) => { flush(); out += wrap(cls, text); pos += text.length; };
  let lineStart = true;

  while (pos < code.length) {
    const ch = code[pos];
    let text;

    if (lang.preprocessor && lineStart && ch === '#') {
      const end = code.indexOf('\n', pos);
      emit('k', code.slice(pos, end === -1 ? code.length : end));
      continue;
    }
    if ((text = matchAt(lang.comments, code, pos))) { emit('c', text); continue; }
    if ((text = matchAt(lang.strings, code, pos))) {
      // JSON의 "키": 형태는 문자열 대신 키로 칠한다.
      const isKey = lang.keys && /^\s*:/.test(code.slice(pos + text.length, pos + text.length + 20));
      emit(isKey ? 'p' : 's', text);
      continue;
    }
    if (lang.variables && (text = matchAt([lang.variables], code, pos))) { emit('a', text); continue; }
    if (lang.decorators && ch === '@' && (text = matchAt([/@[\w.]+/y], code, pos))) { emit('f', text); continue; }
    if (lang.symbols && ch === ':' && (text = matchAt([/:[A-Za-z_]\w*[?!]?/y], code, pos))) { emit('s', text); continue; }
    if (lang.css) {
      const prev = code[pos - 1];
      if (/[\w-]/.test(prev || '')) { plain += ch; pos++; continue; }
      if ((text = matchAt([CSS_TOKEN], code, pos))) {
        let cls = null;
        if (text[0] === '@') cls = 'k';
        else if (/^#[\da-fA-F]{3,8}$/.test(text) && /[:\s,(]\s*$/.test(code.slice(Math.max(0, pos - 3), pos))) cls = 'n';
        else if (/^-?(\d|\.\d)/.test(text)) cls = 'n';
        else if (/^[\w-]+$/.test(text) && /^\s*:(?!:)/.test(code.slice(pos + text.length, pos + text.length + 5))) cls = 'p';
        else if (/^[.#:]/.test(text)) cls = 't';
        if (cls) emit(cls, text);
        else { plain += text; pos += text.length; }
        continue;
      }
    }
    if (!lang.css && /[\d.]/.test(ch) && !/[\w$]/.test(code[pos - 1] || '') && (text = matchAt([NUMBER], code, pos))
      && /\d/.test(text)) {
      emit('n', text);
      continue;
    }
    if (!lang.css && (text = matchAt([IDENT], code, pos))) {
      const word = lang.ignoreCase ? text.toLowerCase() : text;
      const after = code.slice(pos + text.length, pos + text.length + 1);
      if (lang.keywords?.has(word)) emit('k', text);
      else if (lang.literals?.has(text) || lang.literals?.has(word)) emit('l', text);
      else if (lang.macros && after === '!') emit('f', `${text}!`);
      else if (after === '(') emit('f', text);
      else if (lang.types && /^[A-Z][a-z0-9]\w*$/.test(text)) emit('t', text);
      else { plain += text; pos += text.length; }
      lineStart = false;
      continue;
    }
    plain += ch;
    pos++;
    if (ch === '\n') lineStart = true;
    else if (!/\s/.test(ch)) lineStart = false;
  }
  flush();
  return out;
}

/** HTML·XML: 태그 이름, 속성, 속성 값, 주석. */
function highlightMarkup(code) {
  let out = '';
  let pos = 0;
  const tag = /<\/?[A-Za-z][\w:.-]*|<!--[\s\S]*?(?:-->|$)|<!\w[^>]*>?|<\?[\s\S]*?(?:\?>|$)/g;
  let found;
  while ((found = tag.exec(code))) {
    out += escapeHtml(code.slice(pos, found.index));
    const text = found[0];
    if (text.startsWith('<!--')) {
      out += wrap('c', text);
      pos = tag.lastIndex;
      continue;
    }
    if (text.startsWith('<!') || text.startsWith('<?')) {
      out += wrap('k', text);
      pos = tag.lastIndex;
      continue;
    }
    out += `${escapeHtml(text[1] === '/' ? '</' : '<')}${wrap('t', text.slice(text[1] === '/' ? 2 : 1))}`;
    // 태그가 닫힐 때까지 속성을 읽는다.
    const attrs = /\s*([^\s=>/"']+)(?:(\s*=\s*)("[^"]*"?|'[^']*'?|[^\s>]+))?|\s*(\/?>)|\s*([\s\S])/y;
    attrs.lastIndex = tag.lastIndex;
    let part;
    while ((part = attrs.exec(code))) {
      const lead = part[0].match(/^\s*/)[0];
      out += escapeHtml(lead);
      if (part[4]) { out += escapeHtml(part[4]); break; }
      if (part[5]) { out += escapeHtml(part[5]); continue; }
      out += wrap('a', part[1]);
      if (part[2]) out += escapeHtml(part[2]) + wrap('s', part[3]);
      if (attrs.lastIndex >= code.length) break;
    }
    pos = attrs.lastIndex || code.length;
    tag.lastIndex = pos;
  }
  return out + escapeHtml(code.slice(pos));
}

/**
 * "키: 값"·"키 = 값" 줄을 [앞 공백, 키, 구분자, 나머지]로 나눈다. 아니면 null.
 * 정규식(키를 한 글자씩 늘려 가며 구분자를 찾는 방식)은 공백이 긴 줄에서 시간이 제곱으로 늘어나서 직접 찾는다.
 *   seps: 구분자 문자들(":" 또는 "=:")   stops: 키에 올 수 없는 문자들(firstStops: 첫 글자에 올 수 없는 문자들)
 *   quoted: 따옴표 키 허용
 *   needSpace: 구분자 뒤에 공백이나 줄 끝이 와야 하는지(YAML)
 */
function splitKey(line, { lead, seps, stops, firstStops = stops, quoted = false, needSpace = false }) {
  const indent = lead.exec(line)[0];
  const rest = line.slice(indent.length);
  let key;
  const quote = quoted ? /^("[^"]*"|'[^']*')/.exec(rest) : null;
  if (quote) {
    key = quote[1];
  } else {
    if (!rest || /\s/.test(rest[0]) || firstStops.includes(rest[0]) || seps.includes(rest[0])) return null;
    let end = 0;
    while (end < rest.length && !stops.includes(rest[end]) && !seps.includes(rest[end])) end++;
    if (end === rest.length || !seps.includes(rest[end])) return null;
    key = rest.slice(0, end).trimEnd();
  }
  let pos = key.length;
  while (pos < rest.length && /\s/.test(rest[pos])) pos++;
  if (!seps.includes(rest[pos])) return null;
  pos++;
  if (needSpace && pos < rest.length && !/\s/.test(rest[pos])) return null;
  const sepEnd = needSpace ? pos : pos + /^\s*/.exec(rest.slice(pos))[0].length;
  return [indent, key, rest.slice(key.length, sepEnd), rest.slice(sepEnd)];
}

/** 줄 단위 언어(YAML, INI/TOML, diff). */
function highlightLines(code, kind) {
  return code.split('\n').map((line) => {
    if (kind === 'diff') {
      if (/^(\+\+\+|---|diff |index |@@)/.test(line)) return wrap(line.startsWith('@@') ? 'f' : 'k', line);
      if (line.startsWith('+')) return wrap('ins', line);
      if (line.startsWith('-')) return wrap('del', line);
      return escapeHtml(line);
    }
    let match;
    if (kind === 'ini') {
      if (/^\s*[#;]/.test(line)) return wrap('c', line);
      if ((match = /^(\s*)(\[[^\]]*\]+)(.*)$/.exec(line))) return escapeHtml(match[1]) + wrap('t', match[2]) + escapeHtml(match[3]);
      if ((match = splitKey(line, { lead: /^\s*/, seps: '=:', stops: '' }))) {
        return escapeHtml(match[0]) + wrap('p', match[1]) + escapeHtml(match[2]) + scalar(match[3], '#;');
      }
      return escapeHtml(line);
    }
    // yaml
    if (/^\s*#/.test(line)) return wrap('c', line);
    if (/^(---|\.\.\.)\s*$/.test(line)) return wrap('k', line);
    if ((match = splitKey(line, { lead: /^\s*(?:-\s+)?/, seps: ':', stops: '#', firstStops: '#\'"', quoted: true, needSpace: true }))) {
      return escapeHtml(match[0]) + wrap('p', match[1]) + escapeHtml(match[2]) + scalar(match[3], '#');
    }
    if ((match = /^(\s*-\s+)(.*)$/.exec(line))) return escapeHtml(match[1]) + scalar(match[2], '#');
    return escapeHtml(line);
  }).join('\n');
}

/** "값 # 주석" 형태의 오른쪽 값을 칠한다. */
function scalar(text, commentChars) {
  const comment = new RegExp(`\\s[${commentChars}].*$|^[${commentChars}].*$`).exec(text);
  const value = comment ? text.slice(0, comment.index) : text;
  const rest = comment ? wrap('c', comment[0]) : '';
  const trimmed = value.trim();
  let cls = null;
  if (/^(["']).*\1$/.test(trimmed)) cls = 's';
  else if (/^[-+]?(\d[\d_]*\.?\d*([eE][-+]?\d+)?|0x[\da-fA-F]+)$/.test(trimmed)) cls = 'n';
  else if (/^(true|false|null|yes|no|on|off|~)$/i.test(trimmed)) cls = 'l';
  else if (/^[&*!][\w-]+/.test(trimmed)) cls = 'k';
  return (cls ? value.replace(trimmed, () => wrap(cls, trimmed)) : escapeHtml(value)) + rest;
}

/** 코드를 강조한 HTML. 모르는 언어면 이스케이프만 한다. */
function highlight(code, language) {
  const name = resolveLanguage(language);
  if (!name) return escapeHtml(code);
  const lang = LANGS[name];
  if (lang.markup) return highlightMarkup(code);
  if (lang.diff) return highlightLines(code, 'diff');
  if (lang.yaml) return highlightLines(code, 'yaml');
  if (lang.ini) return highlightLines(code, 'ini');
  return highlightGeneric(code, lang);
}

module.exports = { highlight, resolveLanguage };
