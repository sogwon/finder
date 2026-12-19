'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');

const { createApp } = require('../server');
const { renderMarkdown } = require('../lib/markdown');
const { highlight } = require('../lib/highlight');

const md = (text) => renderMarkdown(text).html;
const { highlightMarkdownSource, splitHtmlLines } = require('../lib/mdsource');

describe('마크다운 렌더링', () => {
  test('제목·문단·강조·코드 조각', () => {
    const html = md('# Hello *world*\n\nSome **bold**, _em_, ~~gone~~ and `a < b`.');
    assert.match(html, /<h1 id="hello-world">.*Hello <em>world<\/em><\/h1>/);
    assert.match(html, /<p>Some <strong>bold<\/strong>, <em>em<\/em>, <del>gone<\/del> and <code>a &#60; b<\/code>\.<\/p>/);
    assert.equal(renderMarkdown('# Title\n\n# Again').title, 'Title');
  });

  test('같은 제목은 서로 다른 앵커를 받는다', () => {
    const html = md('## 설치\n\n## 설치');
    assert.match(html, /id="설치"/);
    assert.match(html, /id="설치-1"/);
  });

  test('목록: 촘촘한 목록, 느슨한 목록, 중첩, 작업 목록, 시작 번호', () => {
    assert.equal(md('- a\n- b'), '<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n');
    assert.match(md('- a\n\n- b'), /<li><p>a<\/p><\/li>/);
    assert.match(md('- a\n  - b'), /<li>a\n<ul>\n<li>b<\/li>\n<\/ul><\/li>/);
    assert.match(md('- [ ] todo\n- [x] done'), /<li class="task"><input type="checkbox" disabled> todo<\/li>\n<li class="task"><input type="checkbox" disabled checked> done<\/li>/);
    assert.match(md('3. c\n4. d'), /<ol start="3">/);
    // 서로 다른 종류의 목록이 이어져도 앞 목록이 느슨해지지 않는다.
    assert.match(md('- a\n- b\n\n1. c'), /<ul>\n<li>a<\/li>\n<li>b<\/li>\n<\/ul>\n<ol>/);
  });

  test('인용, GitHub 알림, 가로줄, 표', () => {
    assert.match(md('> quoted\n> more'), /<blockquote>\n<p>quoted\nmore<\/p>\n<\/blockquote>/);
    assert.match(md('> [!WARNING]\n> careful'), /<div class="alert alert-warning"><p class="alert-title">Warning<\/p>\n<p>careful<\/p>/);
    assert.equal(md('---'), '<hr>\n');
    const table = md('| a | b |\n|:--|--:|\n| 1 \\| x | `y|z` |');
    assert.match(table, /<th style="text-align:left">a<\/th><th style="text-align:right">b<\/th>/);
    assert.match(table, /<td style="text-align:left">1 \| x<\/td><td style="text-align:right"><code>y\|z<\/code><\/td>/);
  });

  test('링크, 이미지, 참조 링크, 주소 자동 링크', () => {
    assert.match(md('[docs](guide.md "Guide")'), /<a href="guide.md" title="Guide">docs<\/a>/);
    assert.match(md('![logo](img/logo.png)'), /<img src="img\/logo.png" alt="logo" loading="lazy">/);
    assert.match(md('[home][h]\n\n[h]: https://example.com'), /<a href="https:\/\/example.com">home<\/a>/);
    assert.match(md('see https://example.com/a.'), /<a href="https:\/\/example.com\/a">https:\/\/example.com\/a<\/a>\./);
    assert.match(md('<https://example.com>'), /<a href="https:\/\/example.com">/);
  });

  test('HTML과 위험한 주소는 실행되지 않는다', () => {
    const html = md([
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '[x](javascript:alert(1)) [y](JaVaScRiPt:alert(1)) [z](&#106;avascript:alert(1))',
      '![i](data:text/html,<script>) [q](" onmouseover="alert(1))',
      '```html" onclick="x',
      'code',
      '```',
    ].join('\n\n'));
    // 글자로는 보여도 되지만 태그나 속성이 되어서는 안 된다.
    assert.doesNotMatch(html, /<script|<img src=x|<[^>]*\son\w+=|(?:href|src)="(?:javascript|data:text)/i);
    assert.doesNotMatch(html, /<a /);
    assert.match(html, /&#60;script&#62;/);
    assert.match(md('![ok](data:image/png;base64,AAAA)'), /src="data:image\/png;base64,AAAA"/);
  });

  test('백슬래시 이스케이프와 강제 줄바꿈', () => {
    assert.match(md('\\*not em\\*'), /<p>\*not em\*<\/p>/);
    assert.match(md('line  \nnext'), /line<br>\nnext/);
    assert.match(md('line\\\nnext'), /line<br>\nnext/);
  });

  test('코드 블록은 언어에 맞게 강조하고, 모르는 언어는 이스케이프만 한다', () => {
    const js = md('```js\nconst a = "x"; // note\n```');
    assert.match(js, /<span class="code-lang">js<\/span>/);
    assert.match(js, /<span class="hl-k">const<\/span> a = <span class="hl-s">&#34;x&#34;<\/span>; <span class="hl-c">\/\/ note<\/span>/);
    assert.match(md('```nope\n<b>\n```'), /<code class="language-nope">&#60;b&#62;\n<\/code>/);
    assert.match(md('    indented <x>'), /<pre><code>indented &#60;x&#62;\n<\/code><\/pre>/);
    assert.match(md('~~~\n```\n~~~'), /<code>```\n<\/code>/);
  });

  test('YAML 머리말은 본문에서 빠지고 제목으로 쓰인다', () => {
    const result = renderMarkdown('---\ntitle: "Front"\ntags: [a]\n---\n# Body');
    assert.equal(result.title, 'Front');
    assert.doesNotMatch(result.html, /tags/);
  });
});

describe('구문 강조', () => {
  test('여러 언어의 주석·문자열·키워드를 구분한다', () => {
    assert.match(highlight('def f(x): return None  # hi', 'python'), /<span class="hl-k">def<\/span> <span class="hl-f">f<\/span>.*<span class="hl-l">None<\/span>  <span class="hl-c"># hi<\/span>/);
    assert.match(highlight('echo "$HOME" # c', 'bash'), /<span class="hl-k">echo<\/span> <span class="hl-s">&#34;\$HOME&#34;<\/span> <span class="hl-c"># c<\/span>/);
    assert.match(highlight('{"a": 1, "b": true}', 'json'), /<span class="hl-p">&#34;a&#34;<\/span>: <span class="hl-n">1<\/span>.*<span class="hl-l">true<\/span>/);
    assert.match(highlight('SELECT id FROM t', 'sql'), /<span class="hl-k">SELECT<\/span> id <span class="hl-k">FROM<\/span> t/);
    assert.match(highlight('<a href="x">', 'html'), /&#60;<span class="hl-t">a<\/span> <span class="hl-a">href<\/span>=<span class="hl-s">&#34;x&#34;<\/span>&#62;/);
    assert.match(highlight('.btn { color: #fff; }', 'css'), /<span class="hl-t">\.btn<\/span> \{ <span class="hl-p">color<\/span>: <span class="hl-n">#fff<\/span>; \}/);
    assert.match(highlight('+ add\n- del', 'diff'), /<span class="hl-ins">\+ add<\/span>\n<span class="hl-del">- del<\/span>/);
    assert.match(highlight('key: 3 # c', 'yaml'), /<span class="hl-p">key<\/span>: <span class="hl-n">3<\/span><span class="hl-c"> # c<\/span>/);
  });

  test('강조한 결과에서 원문 글자를 그대로 되살릴 수 있다', () => {
    const samples = {
      js: 'const re = /a/g; let s = `t ${x}`; // <tag> & "q"\nfoo(1.5e3, 0xff);',
      python: 'x = """doc\n<b>"""\nprint(f"{x!r}")',
      html: '<div class="a" data-x=\'1\' hidden>text & <b>bold</b></div><!-- c -->',
      rust: 'fn main() { println!("hi"); let r = r#"raw"#; }',
      c: '#include <stdio.h>\nint main() { return 0; }',
      yaml: 'a: "b"\n- c # d',
    };
    const unescape = (html) => html.replace(/<[^>]+>/g, '').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
    for (const [lang, code] of Object.entries(samples)) assert.equal(unescape(highlight(code, lang)), code, lang);
  });
});

describe('마크다운 사이트', () => {
  let server;
  let port;
  let dataDir;
  const config = {
    baseUrl: new URL('http://localhost'),
    ttlMs: 3600 * 1000,
    maxBytes: 1024 * 1024,
    maxFiles: 20,
    deploysPerHour: 0,
    trustProxy: false,
  };

  function request(method, url, headers = {}) {
    return new Promise((resolve, reject) => {
      http.request({ host: '127.0.0.1', port, method, path: url, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(text); } catch { /* JSON이 아닌 응답 */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }).on('error', reject).end();
    });
  }

  function send(method, url, body) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { host: `localhost:${port}`, 'content-type': 'application/json' } }, (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text || 'null') }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  async function deployFiles(files) {
    const created = await send('POST', '/api/deploys', '{}');
    for (const [filePath, content] of Object.entries(files)) {
      await send('PUT', `/api/deploys/${created.json.id}/files?path=${encodeURIComponent(filePath)}`, content);
    }
    return (await send('POST', `/api/deploys/${created.json.id}/publish`)).json;
  }

  const browser = { 'sec-fetch-dest': 'document', accept: 'text/html,*/*' };

  before(async () => {
    dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'finder-md-test-'));
    config.dataDir = dataDir;
    const app = createApp(config);
    await app.store.init();
    server = http.createServer(app.handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    config.baseUrl = new URL(`http://localhost:${port}`);
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });

  test('마크다운 파일 하나만 올려도 렌더링된 첫 화면이 된다', async () => {
    const site = await deployFiles({ 'notes.md': '# Notes\n\n```js\nlet x = 1;\n```\n\n<script>alert(1)</script>' });
    assert.equal(site.home, 'notes.md');

    const page = await request('GET', `/${site.name}/`, browser);
    assert.equal(page.status, 200);
    assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
    assert.match(page.headers['content-security-policy'], /default-src 'none'/);
    assert.doesNotMatch(page.headers['content-security-policy'], /script-src/);
    assert.match(page.text, /<title>Notes<\/title>/);
    assert.match(page.text, /<span class="hl-k">let<\/span>/);
    assert.doesNotMatch(page.text, /<script>/);
    assert.match(page.headers.vary, /Sec-Fetch-Dest/);

    // 렌더링 · 원본 탭: 원문은 줄마다 나뉘고 이스케이프된다.
    assert.match(page.text, /<label class="tab" for="view-rendered">/);
    assert.match(page.text, /<label class="tab" for="view-source">/);
    assert.match(page.text, /<a class="raw-link" href="\?raw">/);
    assert.match(page.text, /<span class="line"><span class="hl-k">#<\/span><span class="md-h"> Notes<\/span><\/span><span class="line"><\/span>/);
    assert.match(page.text, /<span class="line"><span class="hl-k">```<\/span><span class="hl-t">js<\/span><\/span>/);
    assert.match(page.text, /<span class="line">&#60;<span class="hl-t">script<\/span>&#62;alert\(1\)&#60;\/<span class="hl-t">script<\/span>&#62;<\/span>/);
    assert.match(page.headers.vary, /Accept-Language/);

    const korean = await request('GET', `/${site.name}/`, { ...browser, 'accept-language': 'ko' });
    assert.match(korean.text, /<html lang="ko">/);
    assert.match(korean.text, /for="view-source">원본<\/label>/);
    assert.notEqual(korean.headers.etag, page.headers.etag);
  });

  test('스크립트가 읽어 가거나 ?raw를 붙이면 원문을 준다', async () => {
    const site = await deployFiles({ 'index.html': '<h1>app</h1>', 'docs/a.md': '# A' });
    const fetched = await request('GET', `/${site.name}/docs/a.md`, { 'sec-fetch-dest': 'empty' });
    assert.equal(fetched.text, '# A');
    assert.equal(fetched.headers['content-type'], 'text/markdown; charset=utf-8');
    assert.equal((await request('GET', `/${site.name}/docs/a.md?raw`, browser)).text, '# A');
    assert.equal((await request('GET', `/${site.name}/docs/a.md`)).text, '# A'); // curl 등
    assert.match((await request('GET', `/${site.name}/docs/a.md`, browser)).text, /<h1 id="a">/);
  });

  test('README.md·index.md는 폴더의 첫 화면, 확장자 없는 주소도 찾는다', async () => {
    const site = await deployFiles({
      'README.md': '# Root', 'one.md': '# One', 'guide/index.md': '# Guide', 'guide/intro.md': '# Intro',
    });
    assert.equal(site.home, 'README.md');
    assert.match((await request('GET', `/${site.name}/`, browser)).text, /<title>Root<\/title>/);
    assert.match((await request('GET', `/${site.name}/guide/`, browser)).text, /<title>Guide<\/title>/);
    assert.equal((await request('GET', `/${site.name}/guide`, browser)).headers.location, `/${site.name}/guide/`);
    assert.match((await request('GET', `/${site.name}/guide/intro`, browser)).text, /<title>Intro<\/title>/);
  });

  test('HTML 파일이 하나뿐이면 마크다운보다 HTML이 첫 화면이다', async () => {
    const site = await deployFiles({ 'page.html': 'html', 'README.md': '# Readme' });
    assert.equal(site.home, 'page.html');
    assert.equal((await request('GET', `/${site.name}/`, browser)).text, 'html');
  });

  test('다시 요청하면 304로 캐시를 쓴다', async () => {
    const site = await deployFiles({ 'a.md': '# Cache' });
    const first = await request('GET', `/${site.name}/a.md`, browser);
    const again = await request('GET', `/${site.name}/a.md`, { ...browser, 'if-none-match': first.headers.etag });
    assert.equal(again.status, 304);
    // 원문과 렌더링 결과는 서로 다른 ETag를 쓴다.
    const raw = await request('GET', `/${site.name}/a.md?raw`, browser);
    assert.notEqual(raw.headers.etag, first.headers.etag);
  });
});

describe('마크다운 렌더링 보안', () => {
  test('문자 참조로 내부 자리표시자를 만들어 속성을 끼워 넣을 수 없다', () => {
    const html = md('![x](onfocus=alert(1)//) [y](http://a "&#1;0&#2;") [r]\n\n[r]: http://b "&#x1;0&#x2;"');
    assert.doesNotMatch(html, /title="[^"]*<img/);
    assert.doesNotMatch(html, /\sonfocus=/);
    assert.equal((html.match(/<a /g) || []).length, 2);
  });

  test('제어 문자 참조는 대체 문자가 된다', () => {
    assert.match(md('a &#1; b &#0; c &#x7f; d &#9; e'), /a \ufffd b \ufffd c \ufffd d \t e/);
  });

  test('아주 깊게 겹친 인용·목록도 스택을 넘지 않고 렌더링한다', () => {
    for (const source of ['> '.repeat(5000) + 'deep', '- '.repeat(5000) + 'deep']) {
      const html = md(source);
      assert.match(html, /deep/);
      assert.ok((html.match(/<blockquote>|<ul>/g) || []).length <= 50);
    }
  });
});

describe('마크다운 처리 시간', () => {
  // 점검에서 처리 시간이 입력 크기의 제곱 이상으로 늘던 입력들. 이제는 크기에 비례해야 한다.
  const N = 200 * 1024;
  const rep = (s) => s.repeat(Math.ceil(N / s.length)).slice(0, N);
  const inputs = {
    'brackets': rep('['),
    'bracket-a': rep('[a'),
    'image-brackets': rep('![[a]'),
    'link-open': rep('[a]('),
    'table-sep-spaces': `a|b\n|-${' '.repeat(N)}x`,
    'trailing-spaces': `a${' '.repeat(N)}x`,
    'source-spaces': `${' '.repeat(N)}x`,
    'strong': rep('**a '),
    'underscore-strong': rep('__a '),
    'em': rep('*a '),
    'del': rep('~~a '),
    'quotes': rep('>'),
    'yaml-key-spaces': `\`\`\`yaml\na${' '.repeat(N)}x: y\n\`\`\``,
    'ini-key-spaces': `\`\`\`ini\na${' '.repeat(N)}x = y\n\`\`\``,
    'bash-vars': `\`\`\`bash\n${rep('${')}\n\`\`\``,
    'rust-raw': `\`\`\`rust\n${rep('r#"')}\n\`\`\``,
  };
  for (const [name, text] of Object.entries(inputs)) {
    test(`${name} (200KB)는 금방 끝난다`, () => {
      const started = Date.now();
      md(text);
      highlightMarkdownSource(text);
      assert.ok(Date.now() - started < 1500, `${name}: ${Date.now() - started}ms`);
    });
  }

  test('아주 긴 문단은 인라인 문법 없이 글자 그대로 보여 준다', () => {
    const long = `**bold** ${'x '.repeat(15000)}`;
    const html = md(long);
    assert.doesNotMatch(html, /<strong>/);
    assert.match(html, /\*\*bold\*\*/);
    assert.match(md('**bold** short'), /<strong>bold<\/strong>/);
  });

  test('표 구분 줄은 정규식 없이도 같은 규칙으로 알아본다', () => {
    assert.match(md('a | b\n--- | :-:\n1 | 2'), /<table>/);
    assert.match(md("| a | b |\n|:--|--:|\n| 1 | 2 |"), /<th style="text-align:left">a<\/th><th style="text-align:right">b/);
    assert.doesNotMatch(md('a | b\n--- | x\n1 | 2'), /<table>/);
  });
});

describe('마크다운 원문 강조', () => {
  test('여러 줄에 걸친 강조는 줄마다 닫고 다시 연다', () => {
    assert.deepEqual(splitHtmlLines('a<span class="x">b\nc<span class="y">d\ne</span></span>f'),
      ['a<span class="x">b</span>', '<span class="x">c<span class="y">d</span></span>', '<span class="x"><span class="y">e</span></span>f']);
  });

  test('제목·목록·인라인·코드 블록을 칠하고 줄 수를 지킨다', () => {
    const source = '# Title\n\n- [x] `a|b` [doc](a.md) **bold** _em_\n> quote\n```js\n/* one\ntwo */\n```\n<b>x</b>\n';
    const lines = highlightMarkdownSource(source);
    assert.equal(lines.length, 9);
    assert.equal(lines[0], '<span class="hl-k">#</span><span class="md-h"> Title</span>');
    assert.match(lines[2], /<span class="hl-s">`a\|b`<\/span>/);
    assert.match(lines[2], /<span class="hl-f">doc<\/span><span class="hl-k">\]\(<\/span><span class="hl-a">a\.md<\/span>/);
    assert.match(lines[2], /<span class="md-b">.*bold.*<\/span>/);
    assert.match(lines[2], /<span class="md-i">.*em.*<\/span>/);
    assert.match(lines[3], /^<span class="hl-k">&#62; <\/span>quote$/);
    assert.equal(lines[5], '<span class="hl-c">/* one</span>');
    assert.equal(lines[6], '<span class="hl-c">two */</span>');
    assert.match(lines[8], /&#60;<span class="hl-t">b<\/span>&#62;/);
    for (const line of lines) assert.doesNotMatch(line.replace(/<\/?span[^>]*>/g, ''), /[<>]/);
  });

  test('글자 수는 그대로다(원문을 잃지 않는다)', () => {
    const source = 'a *b* __c__ \\* <https://x.y> ~~~\n~~~py\nx = "1"\n~~~\n| a | b |\n|:-|-:|\n[r]: http://z';
    const text = highlightMarkdownSource(source).map((line) => line.replace(/<[^>]+>/g, '')
      .replace(/&#(\d+);/g, (m, code) => String.fromCharCode(code))).join('\n');
    assert.equal(text, source);
  });
});
