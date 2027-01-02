'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');
const zlib = require('node:zlib');

const { createApp } = require('../server');
const { toSegments, isIgnored } = require('../lib/paths');

// ------------------------------------------------------------------ 도우미

/** 테스트용 ZIP을 만든다. entries: [{ name, data, store?, rawName?, unixMode? }] */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = entry.rawName ?? Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.data ?? '');
    const method = entry.store ? 0 : 8;
    const packed = method === 8 ? zlib.deflateRawSync(data) : data;
    const flags = entry.rawName ? 0 : 0x800;
    const crc = zlib.crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(entry.fakeSize ?? data.length, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(entry.unixMode ? (3 << 8) | 20 : 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(entry.fakeSize ?? data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((entry.unixMode ?? 0) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);

    locals.push(local, name, packed);
    centrals.push(central, name);
    offset += 30 + name.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

let server;
let port;
let app;
let dataDir;
const config = {
  baseUrl: new URL('http://localhost'),
  ttlMs: 3600 * 1000,
  maxBytes: 1024 * 1024,
  maxFiles: 20,
  deploysPerHour: 0,
  trustProxy: false,
};

/** site를 주면 그 사이트 주소(/이름/...) 아래로 요청한다. */
function request(method, url, { site, headers = {}, body, token } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: site ? `/${site}${url}` : url,
      headers: {
        host: `localhost:${port}`,
        'accept-language': 'ko',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        const text = buffer.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* JSON이 아닌 응답 */ }
        resolve({ status: res.statusCode, headers: res.headers, buffer, text, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function deployFiles(files, { site, token } = {}) {
  const created = await request('POST', '/api/deploys', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(site ? { site } : {}),
    token,
  });
  assert.equal(created.status, 201, created.text);
  const { id } = created.json;
  for (const [filePath, content] of Object.entries(files)) {
    const put = await request('PUT', `/api/deploys/${id}/files?path=${encodeURIComponent(filePath)}`, { body: content });
    assert.equal(put.status, 200, put.text);
  }
  return request('POST', `/api/deploys/${id}/publish`);
}

before(async () => {
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'finder-test-'));
  config.dataDir = dataDir;
  app = createApp(config);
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

// ------------------------------------------------------------------ 테스트

describe('사이트 이름', () => {
  const { ADJECTIVES, NOUNS, generateName, isValidName } = require('../lib/names');

  test('형용사 500개 × 명사 500개 조합이다', () => {
    assert.equal(ADJECTIVES.length, 500);
    assert.equal(NOUNS.length, 500);
    // 목록 안에서도, 두 목록 사이에서도 겹치지 않는다(gold-gold 같은 이름 방지).
    assert.equal(new Set([...ADJECTIVES, ...NOUNS]).size, 1000);
    for (const word of [...ADJECTIVES, ...NOUNS]) assert.match(word, /^[a-z]{3,8}$/);
  });

  test('만든 이름은 서브도메인으로 쓸 수 있다', () => {
    for (let i = 0; i < 200; i++) {
      const name = generateName();
      assert.match(name, /^[a-z]+-[a-z]+-\d{2}$/);
      assert.ok(isValidName(name));
    }
    assert.match(generateName(3), /-\d{3}$/);
  });
});

describe('경로 검증', () => {
  test('정상 경로는 세그먼트로 나뉜다', () => {
    assert.deepEqual(toSegments('a/b/c.txt'), ['a', 'b', 'c.txt']);
    assert.deepEqual(toSegments('/a//b/./c.txt'), ['a', 'b', 'c.txt']);
    assert.deepEqual(toSegments('a\\b.txt', { backslashIsSeparator: true }), ['a', 'b.txt']);
    assert.deepEqual(toSegments('.well-known/x'), ['.well-known', 'x']);
  });

  test('위험한 경로는 거부한다', () => {
    for (const bad of ['../x', 'a/../../x', 'a\\..\\x', 'C:/x', 'a/con', 'a/NUL.txt', 'x.', 'x ', 'a/b:c', 'a\u0000b', 'x::$DATA']) {
      assert.equal(toSegments(bad), null, bad);
      assert.equal(toSegments(bad, { backslashIsSeparator: true }), null, bad);
    }
  });

  test('메타 파일은 무시 대상이다', () => {
    assert.equal(isIgnored(['.git', 'config']), true);
    assert.equal(isIgnored(['a', 'node_modules', 'x.js']), true);
    assert.equal(isIgnored(['__MACOSX', '._x']), true);
    assert.equal(isIgnored(['src', 'index.html']), false);
  });
});

describe('파일 업로드 배포', () => {
  let site;

  test('폴더째 올리면 최상위 폴더가 벗겨져서 배포된다', async () => {
    const res = await deployFiles({
      'my-site/index.html': '<h1>hello</h1>',
      'my-site/about.html': 'about page',
      'my-site/css/style.css': 'body{}',
      'my-site/docs/index.html': 'docs',
      'my-site/404.html': 'custom not found',
      'my-site/.git/config': 'secret',
      'my-site/한글 파일.txt': '안녕',
    });
    assert.equal(res.status, 201, res.text);
    site = res.json;
    assert.match(site.name, /^[a-z]+-[a-z]+-\d{2}$/);
    assert.equal(site.url, `http://localhost:${port}/${site.name}/`);
    assert.equal(site.hasIndex, true);
    assert.equal(site.files, 6); // .git은 제외
    assert.ok(site.token);
    assert.ok(site.expiresAt > Date.now());
  });

  test('index.html과 정적 파일을 서빙한다', async () => {
    const home = await request('GET', '/', { site: site.name });
    assert.equal(home.status, 200);
    assert.equal(home.text, '<h1>hello</h1>');
    assert.equal(home.headers['content-type'], 'text/html; charset=utf-8');

    const css = await request('GET', '/css/style.css', { site: site.name });
    assert.equal(css.status, 200);
    assert.equal(css.headers['content-type'], 'text/css; charset=utf-8');

    const korean = await request('GET', `/${encodeURIComponent('한글 파일.txt')}`, { site: site.name });
    assert.equal(korean.text, '안녕');

    assert.equal((await request('GET', '/.git/config', { site: site.name })).status, 404);
  });

  test('확장자 없는 주소와 디렉터리 주소를 처리한다', async () => {
    assert.equal((await request('GET', '/about', { site: site.name })).text, 'about page');
    assert.equal((await request('GET', '/docs/', { site: site.name })).text, 'docs');

    const redirect = await request('GET', '/docs?x=1', { site: site.name });
    assert.equal(redirect.status, 301);
    assert.equal(redirect.headers.location, `/${site.name}/docs/?x=1`);

    // 사이트 이름 뒤에 슬래시가 없으면 붙여서 다시 보낸다(상대 경로가 사이트 폴더 기준이 되도록).
    const bare = await request('GET', `/${site.name}?x=1`);
    assert.equal(bare.status, 301);
    assert.equal(bare.headers.location, `/${site.name}/?x=1`);
  });

  test('없는 주소는 사이트의 404.html로 응답한다', async () => {
    const res = await request('GET', '/nope', { site: site.name });
    assert.equal(res.status, 404);
    assert.equal(res.text, 'custom not found');
  });

  test('조건부 요청, 범위 요청, HEAD를 지원한다', async () => {
    const first = await request('GET', '/about.html', { site: site.name });
    const cached = await request('GET', '/about.html', { site: site.name, headers: { 'if-none-match': first.headers.etag } });
    assert.equal(cached.status, 304);

    const range = await request('GET', '/about.html', { site: site.name, headers: { range: 'bytes=0-4' } });
    assert.equal(range.status, 206);
    assert.equal(range.text, 'about');
    assert.equal(range.headers['content-range'], 'bytes 0-4/10');

    const bad = await request('GET', '/about.html', { site: site.name, headers: { range: 'bytes=50-' } });
    assert.equal(bad.status, 416);

    const head = await request('HEAD', '/about.html', { site: site.name });
    assert.equal(head.status, 200);
    assert.equal(head.headers['content-length'], '10');
    assert.equal(head.text, '');
  });

  test('사이트 루트 밖의 파일은 읽을 수 없다', async () => {
    for (const url of ['/../site.json', '/..%2f..%2fsite.json', '/%2e%2e/%2e%2e/site.json', '/..%5c..%5csite.json', '/index.html::$DATA', '/%00']) {
      const res = await request('GET', url, { site: site.name });
      assert.equal(res.status, 404, url);
      assert.doesNotMatch(res.text, /tokenHash/, url);
    }
  });

  test('이중 슬래시 주소가 외부로 리다이렉트되지 않는다', async () => {
    // 디렉터리 리다이렉트는 항상 사이트 자신의 경로로만 간다.
    const res = await request('GET', '//docs', { site: site.name });
    assert.equal(res.status, 301);
    assert.equal(res.headers.location, `/${site.name}/docs/`);
    const root = await request('GET', `//evil.example/${site.name}`);
    assert.equal(root.status, 404);
    assert.equal(root.headers.location, undefined);
  });

  test('GET/HEAD 외의 메서드는 거부한다', async () => {
    assert.equal((await request('POST', '/', { site: site.name, body: 'x' })).status, 405);
  });

  test('토큰이 있어야 조회·업데이트·삭제할 수 있다', async () => {
    assert.equal((await request('GET', `/api/sites/${site.name}`)).status, 401);
    assert.equal((await request('GET', `/api/sites/${site.name}`, { token: 'wrong' })).status, 403);
    assert.equal((await request('DELETE', `/api/sites/${site.name}`, { token: 'wrong' })).status, 403);

    const denied = await request('POST', '/api/deploys', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ site: site.name }),
      token: 'wrong',
    });
    assert.equal(denied.status, 403);

    const info = await request('GET', `/api/sites/${site.name}`, { token: site.token });
    assert.equal(info.status, 200);
    assert.equal(info.json.name, site.name);
    assert.equal(info.json.token, undefined);
    assert.equal(info.json.tokenHash, undefined);
  });

  test('같은 주소로 업데이트하면 내용이 통째로 바뀐다', async () => {
    const res = await deployFiles({ 'index.html': 'version 2' }, { site: site.name, token: site.token });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.name, site.name);
    assert.equal(res.json.token, undefined);

    assert.equal((await request('GET', '/', { site: site.name })).text, 'version 2');
    const gone = await request('GET', '/about', { site: site.name });
    assert.equal(gone.status, 404);
  });

  test('삭제하면 더 이상 서빙되지 않는다', async () => {
    assert.equal((await request('DELETE', `/api/sites/${site.name}`, { token: site.token })).status, 204);
    assert.equal((await request('GET', '/', { site: site.name })).status, 404);
    assert.equal((await request('GET', `/api/sites/${site.name}`, { token: site.token })).status, 404);
  });
});

describe('index.html이 없는 사이트', () => {
  test('HTML 파일이 하나뿐이면 그 파일이 첫 화면이 된다', async () => {
    const res = await deployFiles({ 'deck/slides.html': '<h1>slides</h1>', 'deck/README.txt': 'readme', 'deck/sub/other.html': 'nested' });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.json.hasIndex, false);
    assert.equal(res.json.home, 'slides.html');

    const home = await request('GET', '/', { site: res.json.name });
    assert.equal(home.status, 200);
    assert.equal(home.text, '<h1>slides</h1>');
    assert.equal(home.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal((await request('GET', '/slides.html', { site: res.json.name })).text, '<h1>slides</h1>');
    // 첫 화면만 대체한다. 없는 주소와 하위 폴더는 그대로 404.
    assert.equal((await request('GET', '/nope', { site: res.json.name })).status, 404);
    assert.equal((await request('GET', '/sub/', { site: res.json.name })).status, 404);
  });

  test('HTML 파일이 여러 개면 대체하지 않는다', async () => {
    const res = await deployFiles({ 'a.html': 'a', 'b.html': 'b' });
    assert.equal(res.json.home, null);
    assert.equal((await request('GET', '/', { site: res.json.name })).status, 404);
  });

  test('index.html을 넣어 업데이트하면 index.html이 우선한다', async () => {
    const first = await deployFiles({ 'slides.html': 'slides' });
    assert.equal((await request('GET', '/', { site: first.json.name })).text, 'slides');

    const second = await deployFiles({ 'slides.html': 'slides', 'index.html': 'index' }, { site: first.json.name, token: first.json.token });
    assert.equal(second.json.hasIndex, true);
    assert.equal(second.json.home, null);
    assert.equal((await request('GET', '/', { site: first.json.name })).text, 'index');
  });

  test('이 기능 이전에 배포된 사이트도 재시작하면 적용된다', async () => {
    const res = await deployFiles({ 'only.htm': 'legacy' });
    const metaPath = path.join(dataDir, 'sites', res.json.name, 'site.json');
    const legacy = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
    delete legacy.home;
    await fsp.writeFile(metaPath, JSON.stringify(legacy));

    const restarted = createApp(config);
    await restarted.store.init();
    assert.equal(restarted.store.getSite(res.json.name).home, 'only.htm');
    assert.equal(JSON.parse(await fsp.readFile(metaPath, 'utf8')).home, 'only.htm');
  });
});

describe('업로드 제한', () => {
  test('잘못된 경로의 파일은 거부한다', async () => {
    const { json } = await request('POST', '/api/deploys');
    for (const bad of ['../evil.txt', 'a/../../evil.txt', 'C:\\evil.txt', '']) {
      const res = await request('PUT', `/api/deploys/${json.id}/files?path=${encodeURIComponent(bad)}`, { body: 'x' });
      assert.equal(res.status, 400, bad);
    }
    assert.deepEqual(await fsp.readdir(path.join(dataDir, 'staging', json.id)), []);
  });

  test('크기 한도를 넘으면 413', async () => {
    const { json } = await request('POST', '/api/deploys');
    const ok = await request('PUT', `/api/deploys/${json.id}/files?path=a.bin`, { body: Buffer.alloc(700 * 1024) });
    assert.equal(ok.status, 200);
    const over = await request('PUT', `/api/deploys/${json.id}/files?path=b.bin`, { body: Buffer.alloc(700 * 1024) });
    assert.equal(over.status, 413);
    // 같은 파일을 다시 올리는 것은 크기가 중복 계산되지 않는다.
    const again = await request('PUT', `/api/deploys/${json.id}/files?path=a.bin`, { body: Buffer.alloc(700 * 1024) });
    assert.equal(again.status, 200);
  });

  test('파일 개수 한도를 넘으면 413', async () => {
    const { json } = await request('POST', '/api/deploys');
    for (let i = 0; i < config.maxFiles; i++) {
      assert.equal((await request('PUT', `/api/deploys/${json.id}/files?path=f${i}.txt`, { body: 'x' })).status, 200);
    }
    assert.equal((await request('PUT', `/api/deploys/${json.id}/files?path=one-more.txt`, { body: 'x' })).status, 413);
  });

  test('빈 배포는 게시할 수 없다', async () => {
    const { json } = await request('POST', '/api/deploys');
    assert.equal((await request('POST', `/api/deploys/${json.id}/publish`)).status, 400);
  });

  test('취소한 배포는 더 쓸 수 없다', async () => {
    const { json } = await request('POST', '/api/deploys');
    assert.equal((await request('DELETE', `/api/deploys/${json.id}`)).status, 204);
    assert.equal((await request('PUT', `/api/deploys/${json.id}/files?path=a.txt`, { body: 'x' })).status, 404);
  });

  test('다른 출처에서 온 변경 요청은 거부한다', async () => {
    const res = await request('POST', '/api/deploys', { headers: { origin: `http://evil-site.localhost:${port}` } });
    assert.equal(res.status, 403);
    const same = await request('POST', '/api/deploys', { headers: { origin: `http://localhost:${port}` } });
    assert.equal(same.status, 201);
  });
});

describe('ZIP 배포', () => {
  let site;

  test('ZIP 하나로 사이트를 만든다', async () => {
    const zip = makeZip([
      { name: 'dist/', data: '' },
      { name: 'dist/index.html', data: '<p>zip site</p>' },
      { name: 'dist/assets/app.js', data: 'console.log(1);'.repeat(200) },
      { name: 'dist/stored.txt', data: 'stored as-is', store: true },
      { name: 'dist/empty.txt', data: '', store: true },
      { name: '__MACOSX/dist/._index.html', data: 'junk' },
      { name: 'dist/link', data: 'index.html', store: true, unixMode: 0o120777 },
    ]);
    const res = await request('POST', '/api/sites', { body: zip });
    assert.equal(res.status, 201, res.text);
    site = res.json;
    assert.equal(site.files, 4);
    assert.equal(site.hasIndex, true);

    assert.equal((await request('GET', '/', { site: site.name })).text, '<p>zip site</p>');
    assert.equal((await request('GET', '/assets/app.js', { site: site.name })).text, 'console.log(1);'.repeat(200));
    assert.equal((await request('GET', '/stored.txt', { site: site.name })).text, 'stored as-is');
    const empty = await request('GET', '/empty.txt', { site: site.name });
    assert.equal(empty.status, 200);
    assert.equal(empty.text, '');
    assert.equal((await request('GET', '/link', { site: site.name })).status, 404);
  });

  test('ZIP으로 업데이트한다', async () => {
    const zip = makeZip([{ name: 'index.html', data: 'zip v2' }]);
    assert.equal((await request('PUT', `/api/sites/${site.name}`, { body: zip })).status, 401);
    const res = await request('PUT', `/api/sites/${site.name}`, { body: zip, token: site.token });
    assert.equal(res.status, 200, res.text);
    assert.equal((await request('GET', '/', { site: site.name })).text, 'zip v2');
  });

  test('CP949 파일명을 올바르게 푼다', async () => {
    const rawName = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb, 0x2e, 0x74, 0x78, 0x74]); // "한글.txt"
    const zip = makeZip([{ name: 'index.html', data: 'x' }, { rawName, data: 'cp949' }]);
    const res = await request('POST', '/api/sites', { body: zip });
    assert.equal(res.status, 201, res.text);
    assert.equal((await request('GET', `/${encodeURIComponent('한글.txt')}`, { site: res.json.name })).text, 'cp949');
  });

  test('루트를 벗어나는 항목이 있으면 전체를 거부한다', async () => {
    for (const name of ['../evil.txt', 'a/../../evil.txt', '..\\evil.txt', 'C:/evil.txt']) {
      const zip = makeZip([{ name: 'index.html', data: 'x' }, { name, data: 'evil' }]);
      const res = await request('POST', '/api/sites', { body: zip });
      assert.equal(res.status, 400, name);
    }
    await assert.rejects(fsp.stat(path.join(dataDir, 'evil.txt')));
    await assert.rejects(fsp.stat(path.join(dataDir, 'staging', 'evil.txt')));
  });

  test('손상된 ZIP과 ZIP이 아닌 파일을 거부한다', async () => {
    assert.equal((await request('POST', '/api/sites', { body: 'this is not a zip file at all' })).status, 400);

    const zip = makeZip([{ name: 'index.html', data: 'hello world, hello world, hello world' }]);
    zip[30 + 'index.html'.length + 2] ^= 0xff; // 압축 데이터 훼손
    assert.equal((await request('POST', '/api/sites', { body: zip })).status, 400);
  });

  test('선언한 크기보다 크게 풀리는 항목(압축 폭탄)을 거부한다', async () => {
    const zip = makeZip([{ name: 'index.html', data: Buffer.alloc(500 * 1024), fakeSize: 10 }]);
    assert.equal((await request('POST', '/api/sites', { body: zip })).status, 400);
  });

  test('풀었을 때 한도를 넘는 ZIP을 거부한다', async () => {
    const zip = makeZip([{ name: 'index.html', data: Buffer.alloc(2 * 1024 * 1024) }]);
    assert.ok(zip.length < config.maxBytes);
    assert.equal((await request('POST', '/api/sites', { body: zip })).status, 413);
  });

  test('실패한 배포는 흔적을 남기지 않는다', async () => {
    assert.deepEqual((await fsp.readdir(path.join(dataDir, 'staging'))).filter((name) => name.endsWith('.zip')), []);
  });
});

describe('수명 관리', () => {
  test('만료된 사이트는 서빙되지 않고 정리된다', async () => {
    const res = await deployFiles({ 'index.html': 'soon gone' });
    const { name } = res.json;
    assert.equal((await request('GET', '/', { site: name })).status, 200);

    app.store.sites.get(name).expiresAt = Date.now() - 1;
    assert.equal((await request('GET', '/', { site: name })).status, 404);

    await app.store.sweep();
    await assert.rejects(fsp.stat(path.join(dataDir, 'sites', name)));
  });

  test('서버를 다시 시작해도 사이트가 유지된다', async () => {
    const res = await deployFiles({ 'index.html': 'persistent' });
    const restarted = createApp(config);
    await restarted.store.init();
    const site = restarted.store.getSite(res.json.name);
    assert.ok(site);
    assert.equal(restarted.store.verifyToken(site, res.json.token), true);
    assert.equal(await fsp.readFile(path.join(restarted.store.siteRoot(site), 'index.html'), 'utf8'), 'persistent');
  });
});

describe('업로드 화면', () => {
  test('기본 호스트에서는 앱을 서빙한다', async () => {
    const res = await request('GET', '/');
    assert.equal(res.status, 200);
    assert.match(res.text, /finder/);
    assert.match(res.headers['content-security-policy'], /default-src 'self'/);
    assert.equal((await request('GET', '/app.js')).status, 200);
    assert.equal((await request('GET', '/api/config')).json.maxFiles, config.maxFiles);
  });

  test('없는 사이트 이름은 404', async () => {
    assert.equal((await request('GET', '/', { site: 'no-such-site' })).status, 404);
    assert.equal((await request('GET', '/', { site: 'a.b' })).status, 404);
  });
});
