'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');

const { createApp } = require('../server');
const { Links, normalizeTarget, MAX_PER_ACCOUNT } = require('../lib/links');
const { Store } = require('../lib/store');

const ALICE = { sub: '1', email: 'alice@example.com', name: 'Alice', domain: 'example.com' };
const BOB = { sub: '2', email: 'bob@example.com', name: 'Bob', domain: 'example.com' };
const EVE = { sub: '3', email: 'eve@other.test', name: 'Eve', domain: 'other.test' };
const TARGET = 'https://example.org/a/long/path?q=1#part';

/** 설정을 달리한 서버를 하나 띄운다. */
async function start(overrides = {}) {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'finder-links-test-'));
  const config = {
    baseUrl: new URL('http://localhost'),
    dataDir,
    ttlMs: 3600 * 1000,
    maxBytes: 1024 * 1024,
    maxFiles: 20,
    deploysPerHour: 0,
    trustProxy: false,
    google: { clientId: 'id', clientSecret: 'secret', authUrl: 'https://accounts.google.test/auth', tokenUrl: '', allowedDomains: [] },
    ...overrides,
  };
  const app = createApp(config);
  await app.store.init();
  await app.links.init();
  const server = http.createServer(app.handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  /** user를 주면 그 사람의 세션으로, page가 false면 페이지 토큰 없이(사이트 스크립트처럼) 요청한다. */
  const request = (method, url, { user, page = true, json, headers = {} } = {}) => new Promise((resolve, reject) => {
    const cookie = user && `${app.auth.sessionCookieName}=${app.auth.seal('session', user, 60)}`;
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: url,
      headers: {
        host: `localhost:${port}`,
        ...(cookie ? { cookie } : {}),
        ...(cookie && page ? { 'x-finder-page': app.auth.pageToken({ headers: { cookie } }) } : {}),
        ...headers,
      },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let body = null;
        try { body = JSON.parse(text); } catch { /* JSON이 아닌 응답 */ }
        resolve({ status: res.statusCode, headers: res.headers, json: body, text });
      });
    });
    req.on('error', reject);
    req.end(json === undefined ? undefined : JSON.stringify(json));
  });
  const stop = async () => {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  };
  return { app, config, request, stop };
}

const create = (server, user = ALICE, url = TARGET) => server.request('POST', '/api/links', { user, json: { url } });

/** 자동으로 이동하지 않고 목적지를 보여 주는 안내 화면인지. */
function assertShows(res, target) {
  assert.equal(res.status, 200);
  assert.equal(res.headers.location, undefined);
  assert.ok(res.text.includes(`href="${target}"`), res.text);
}

describe('짧은 URL', () => {
  let server;
  before(async () => { server = await start(); });
  after(() => server.stop());

  test('등록하면 짧은 주소가 나오고, 접속하면 목적지를 보여 주고 버튼으로만 이동시킨다', async () => {
    const made = await create(server);
    assert.equal(made.status, 201, made.text);
    assert.match(made.json.code, /^[a-z]+-[a-z]+-\d{2}$/);
    assert.equal(made.json.url, `http://localhost/${made.json.code}`);
    assert.equal(made.json.target, TARGET);
    assert.equal(made.json.owner, undefined);
    for (const suffix of ['', '/', '?utm=1']) {
      const res = await server.request('GET', `/${made.json.code}${suffix}`);
      assertShows(res, TARGET);
      assert.ok(res.text.includes('https://<b>example.org</b>/a/long/path?q=1#part'));
      assert.doesNotMatch(res.text, /http-equiv|<script/i);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.headers['x-frame-options'], 'DENY'); // 다른 사이트가 버튼을 가려 누르게 하지 못한다
      assert.equal(res.headers['x-robots-tag'], 'noindex');
    }
    const head = await server.request('HEAD', `/${made.json.code}`);
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
    assert.equal((await server.request('GET', `/${made.json.code}/more`)).status, 404);
    assert.equal((await server.request('POST', `/${made.json.code}`)).status, 405);
  });

  test('로그인 세션과 페이지 토큰이 모두 있어야 만들고, 보고, 지울 수 있다', async () => {
    const { code } = (await create(server)).json;
    for (const options of [{}, { user: ALICE, page: false }]) {
      assert.equal((await server.request('POST', '/api/links', { ...options, json: { url: TARGET } })).status, 401);
      assert.equal((await server.request('GET', '/api/links', options)).status, 401);
      assert.equal((await server.request('DELETE', `/api/links/${code}`, options)).status, 401);
    }
    const crossSite = await server.request('POST', '/api/links', { user: ALICE, json: { url: TARGET }, headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(crossSite.status, 403);
    assertShows(await server.request('GET', `/${code}`), TARGET);
  });

  test('목적지 주소로 안내 화면에 태그를 넣을 수 없다', async () => {
    const { code } = (await create(server, ALICE, `https://example.org/'x"><b>?a=1&b='<script>alert(1)</script>#'"<i>`)).json;
    const { text } = await server.request('GET', `/${code}`);
    assert.doesNotMatch(text, /<script|<i>|x"/);
    assert.ok(text.includes('a=1&#38;b='));
  });

  test('목록과 삭제는 만든 계정만 할 수 있고, 지우면 바로 멈춘다', async () => {
    const { code } = (await create(server)).json;
    const codes = async (user) => (await server.request('GET', '/api/links', { user })).json.links.map((link) => link.code);
    assert.ok((await codes(ALICE)).includes(code));
    assert.ok(!(await codes(BOB)).includes(code));
    const denied = await server.request('DELETE', `/api/links/${code}`, { user: BOB });
    assert.equal(denied.status, 404);
    assert.equal(denied.json.code, 'err.linkGone');
    assert.equal((await server.request('DELETE', `/api/links/${code}`, { user: ALICE })).status, 204);
    assert.equal((await server.request('GET', `/${code}`)).status, 404);
    assert.ok(!(await codes(ALICE)).includes(code));
  });

  test('위험하거나 잘못된 주소는 거절한다', async () => {
    const bad = [
      undefined, null, 5, {}, '', 'example.com', '/path', '//evil.test', 'http://', 'https:evil.test',
      'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'ftp://example.com/',
      'java\nscript:alert(1)', 'https://example.com/\r\nSet-Cookie: a=b', 'https://exa\tmple.com/',
      'https://google.com@evil.test/', 'https://user:pass@example.com/', `https://example.com/${'a'.repeat(5000)}`,
      `https://example.com/${'가'.repeat(1000)}`,
    ];
    for (const url of bad) {
      const res = await server.request('POST', '/api/links', { user: ALICE, json: { url } });
      assert.equal(res.status, 400, String(url));
      assert.equal(res.json.code, 'err.badUrl');
    }
    assert.equal(normalizeTarget(' HTTPS://Example.com/가 나 '), 'https://example.com/%EA%B0%80%20%EB%82%98');
  });

  test('짧은 URL과 사이트는 새 이름을 정할 때 서로 피한다', async () => {
    const { store, links } = server.app;
    const { code } = (await create(server)).json;
    assert.ok(store.isTaken(code));
    store.sites.set('calm-river-10', { name: 'calm-river-10' });
    store.reserved.add('calm-river-11'); // 아직 빌드 중인 사이트
    assert.ok(links.isTaken('calm-river-10') && links.isTaken('calm-river-11'));
    store.sites.delete('calm-river-10');
    store.reserved.delete('calm-river-11');

    // 계속 겹치면 숫자를 한 자리 늘려서라도 비어 있는 이름을 고른다.
    for (const pick of [
      (isTaken) => new Store(server.config, { isTaken }).newName(),
      async (isTaken) => (await new Links(server.config, { isTaken }).create(TARGET, ALICE)).code,
    ]) {
      let asked = 0;
      assert.match(await pick(() => ++asked <= 25), /^[a-z]+-[a-z]+-\d{3}$/);
      assert.equal(asked, 26);
    }
  });

  test('예전에 만든 여섯 글자 주소도 그대로 동작한다', async () => {
    const old = { ...server.app.links.get((await create(server)).json.code), code: 'x7k2pm' };
    await fsp.writeFile(path.join(server.config.dataDir, 'links', 'x7k2pm.json'), JSON.stringify(old));
    await server.app.links.init();
    assertShows(await server.request('GET', '/x7k2pm'), TARGET);
    assert.equal((await server.request('DELETE', '/api/links/x7k2pm', { user: ALICE })).status, 204);
    assert.equal((await server.request('GET', '/x7k2pm')).status, 404);
  });

  test('한 계정이 만들 수 있는 개수에 한도가 있고, 지우면 다시 만들 수 있다', async () => {
    const carol = { sub: '4', email: 'carol@example.com', name: 'Carol', domain: 'example.com' };
    const { links } = server.app;
    const { code } = (await create(server, carol)).json;
    for (let i = 1; i < MAX_PER_ACCOUNT; i++) links.links.set(`fake-${i}`, { ...links.get(code), code: `fake-${i}` });
    const over = await create(server, carol);
    assert.equal(over.status, 409);
    assert.equal(over.json.code, 'err.tooManyLinks');
    assert.ok(over.json.error.includes(String(MAX_PER_ACCOUNT)));
    assert.equal((await create(server, BOB)).status, 201);
    assert.equal((await server.request('DELETE', `/api/links/${code}`, { user: carol })).status, 204);
    assert.equal((await create(server, carol)).status, 201);
  });

  test('다시 시작해도 남아 있고, 손상된 파일은 건너뛴다', async () => {
    const { code } = (await create(server)).json;
    const dir = path.join(server.config.dataDir, 'links');
    await fsp.writeFile(path.join(dir, 'bbbbbb.json'), '{');
    await fsp.writeFile(path.join(dir, 'cccccc.json'), JSON.stringify({ code: 'cccccc', target: 'javascript:alert(1)', owner: '1' }));
    const again = new Links(server.config);
    await again.init();
    assert.equal(again.get(code).target, TARGET);
    assert.equal(again.get('bbbbbb'), null);
    assert.equal(again.get('cccccc'), null);
  });

  test('기간이 지나면 멈추고 파일도 지워진다', async () => {
    const { code } = (await create(server)).json;
    server.app.links.links.get(code).expiresAt = Date.now() - 1;
    assert.equal((await server.request('GET', `/${code}`)).status, 404);
    await server.app.links.sweep();
    await assert.rejects(fsp.stat(path.join(server.config.dataDir, 'links', `${code}.json`)), { code: 'ENOENT' });
  });
});

test('탭은 로그인이 있는 서버에서만 보이고, 로그인한 뒤 보던 탭으로 돌아온다', async (t) => {
  const [withLogin, without] = await Promise.all([start(), start({ google: null })]);
  t.after(withLogin.stop);
  t.after(without.stop);
  assert.match((await withLogin.request('GET', '/')).text, /id="tabs" role="tablist">/);
  assert.match((await without.request('GET', '/')).text, /id="tabs" role="tablist" hidden>/);

  const login = await withLogin.request('GET', '/auth/google?return=%2F%23links');
  const sealed = login.headers['set-cookie'][0].split(';')[0].split('=')[1];
  assert.equal(withLogin.app.auth.unseal('login', sealed).returnTo, '/#links');
});

test('SITE_ACCESS=domain이면 만든 계정과 같은 도메인의 계정만 목적지를 볼 수 있다', async (t) => {
  const server = await start({ siteAccess: 'domain' });
  t.after(server.stop);
  const { code } = (await create(server)).json;
  const anonymous = await server.request('GET', `/${code}`);
  assert.equal(anonymous.status, 302);
  assert.equal(new URL(anonymous.headers.location).host, 'accounts.google.test');
  const outsider = await server.request('GET', `/${code}`, { user: EVE });
  assert.equal(outsider.status, 403);
  assert.ok(!outsider.text.includes('example.org'));
  assert.equal((await server.request('GET', `/${code}`, { user: EVE, headers: { 'sec-fetch-dest': 'image' } })).status, 401);
  assertShows(await server.request('GET', `/${code}`, { user: BOB }), TARGET);
});

test('로그인이 없는 서버에서는 만들 수 없고, 만드는 횟수는 배포 한도에 포함된다', async (t) => {
  const open = await start({ google: null });
  t.after(open.stop);
  assert.equal((await open.request('POST', '/api/links', { json: { url: TARGET } })).status, 401);
  const limited = await start({ deploysPerHour: 1 });
  t.after(limited.stop);
  assert.equal((await create(limited, ALICE, 'not a url')).status, 400); // 실패한 요청은 세지 않는다
  assert.equal((await create(limited)).status, 201);
  assert.equal((await create(limited)).status, 429);
});
