'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');

const { createApp } = require('../server');
const { HttpError } = require('../lib/errors');
const { Auth } = require('../lib/auth');

// Google 토큰 엔드포인트를 흉내 내는 서버. 인가 코드가 곧 "누가 로그인했는지"를 뜻한다.
const CLIENT_ID = 'test-client-id';
const ACCOUNTS = {
  alice: { sub: '1001', email: 'alice@example.com', email_verified: true, name: 'Alice', hd: 'example.com' },
  bob: { sub: '1002', email: 'bob@example.com', email_verified: true, name: 'Bob', hd: 'example.com' },
  outsider: { sub: '1003', email: 'eve@other.test', email_verified: true, name: 'Eve', hd: 'other.test' },
  lookalike: { sub: '1004', email: 'fake@example.com', email_verified: true, name: 'Fake' }, // 조직 계정이 아님
  unverified: { sub: '1005', email: 'new@example.com', email_verified: false, name: 'New' },
  wrongaud: { sub: '1006', email: 'x@example.com', email_verified: true, aud: 'someone-else' },
  gmail1: { sub: '1007', email: 'one@gmail.com', email_verified: true, name: 'One' },
  gmail2: { sub: '1008', email: 'two@gmail.com', email_verified: true, name: 'Two' },
  solo: { sub: '1009', email: 'me@personal.test', email_verified: true, name: 'Solo' }, // 소속 도메인 없는 개인 계정
};
const tokenRequests = [];

function fakeIdToken(claims) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = { iss: 'https://accounts.google.com', aud: CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 3600, ...claims };
  return `${part({ alg: 'RS256' })}.${part(body)}.signature`;
}

const google = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    const form = Object.fromEntries(new URLSearchParams(raw));
    tokenRequests.push(form);
    const account = ACCOUNTS[form.code];
    res.writeHead(account ? 200 : 400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(account ? { id_token: fakeIdToken(account) } : { error: 'invalid_grant' }));
  });
});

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
  requireLogin: false,
  google: { clientId: CLIENT_ID, clientSecret: 'test-secret', authUrl: 'https://accounts.google.test/auth', tokenUrl: '', allowedDomains: [] },
};

/**
 * site를 주면 그 사이트 주소(/이름/...) 아래로 요청한다.
 * cookie를 주면 업로드 화면이 하듯 그 세션의 페이지 토큰을 함께 보낸다(page: false로 끌 수 있다).
 */
function request(method, url, { site, headers = {}, body, token, cookie, page = true } = {}) {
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
        ...(cookie ? { cookie } : {}),
        ...(cookie && page ? { 'x-finder-page': app.auth.pageToken({ headers: { cookie } }) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* JSON이 아닌 응답 */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** Set-Cookie 헤더들에서 "이름=값"만 뽑아 Cookie 헤더로 만든다. 지워진 쿠키는 뺀다. */
const cookieHeader = (res) => (res.headers['set-cookie'] || [])
  .filter((line) => !/Max-Age=0/.test(line))
  .map((line) => line.split(';')[0])
  .join('; ');

/** 로그인 흐름을 끝까지 밟는다. { callback, cookie }를 돌려준다. */
async function login(code, { tamperState = false, dropCookie = false, extraQuery = '' } = {}) {
  const start = await request('GET', '/auth/google');
  assert.equal(start.status, 302);
  const authUrl = new URL(start.headers.location);
  const state = tamperState ? 'forged-state' : authUrl.searchParams.get('state');
  const callback = await request('GET', `/auth/google/callback?code=${code}&state=${encodeURIComponent(state)}${extraQuery}`, {
    cookie: dropCookie ? undefined : cookieHeader(start),
  });
  return { authUrl, callback, cookie: cookieHeader(callback) };
}

async function deploy(files, { cookie, token, site } = {}) {
  const created = await request('POST', '/api/deploys', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(site ? { site } : {}),
    cookie,
    token,
  });
  if (created.status !== 201) return created;
  for (const [filePath, content] of Object.entries(files)) {
    await request('PUT', `/api/deploys/${created.json.id}/files?path=${encodeURIComponent(filePath)}`, { body: content });
  }
  return request('POST', `/api/deploys/${created.json.id}/publish`);
}

before(async () => {
  await new Promise((resolve) => google.listen(0, '127.0.0.1', resolve));
  config.google.tokenUrl = `http://127.0.0.1:${google.address().port}/token`;

  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'finder-auth-test-'));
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
  await new Promise((resolve) => google.close(resolve));
  await fsp.rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
});

describe('Google 로그인 흐름', () => {
  test('로그인 화면으로 보낼 때 필요한 값을 모두 싣는다', async () => {
    const res = await request('GET', '/auth/google');
    const url = new URL(res.headers.location);
    assert.equal(url.origin + url.pathname, 'https://accounts.google.test/auth');
    assert.equal(url.searchParams.get('client_id'), CLIENT_ID);
    assert.equal(url.searchParams.get('redirect_uri'), `http://localhost:${port}/auth/google/callback`);
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('scope'), 'openid email profile');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(url.searchParams.get('state').length >= 16);
    assert.equal(url.searchParams.get('hd'), null);
    assert.doesNotMatch(res.headers.location, /test-secret/);
  });

  test('로그인하면 세션 쿠키가 발급되고 사용자 정보가 보인다', async () => {
    assert.deepEqual((await request('GET', '/api/me')).json, { user: null });

    const { authUrl, callback, cookie } = await login('alice');
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.location, '/');
    assert.deepEqual((await request('GET', '/api/me', { cookie })).json, { user: { email: 'alice@example.com', name: 'Alice' } });

    // 토큰 교환에 비밀 키와 PKCE 검증값을 보냈는지
    const sent = tokenRequests.at(-1);
    assert.equal(sent.client_secret, 'test-secret');
    assert.equal(sent.grant_type, 'authorization_code');
    assert.equal(sent.redirect_uri, `http://localhost:${port}/auth/google/callback`);
    assert.equal(crypto.createHash('sha256').update(sent.code_verifier).digest('base64url'), authUrl.searchParams.get('code_challenge'));
  });

  test('세션 쿠키는 스크립트와 서브도메인이 읽을 수 없게 발급된다', async () => {
    const { callback } = await login('alice');
    const session = callback.headers['set-cookie'].find((line) => line.startsWith('finder_session='));
    assert.match(session, /; HttpOnly/);
    assert.match(session, /; SameSite=Lax/);
    assert.match(session, /; Path=\//);
    assert.doesNotMatch(session, /Domain=/i);

    const https = new Auth({ ...config, baseUrl: new URL('https://drop.example.com') });
    assert.match(https.cookie(https.sessionCookieName, 'x', 60), /^__Host-finder_session=x; .*; Secure$/);
  });

  test('state가 다르면 거부한다(다른 사람이 시작한 로그인을 끼워 넣을 수 없다)', async () => {
    const { callback, cookie } = await login('alice', { tamperState: true });
    assert.equal(callback.headers.location, '/?login_error=state');
    assert.equal(cookie, '');
  });

  test('로그인을 시작한 브라우저가 아니면 거부한다', async () => {
    const { callback, cookie } = await login('alice', { dropCookie: true });
    assert.equal(callback.headers.location, '/?login_error=expired');
    assert.equal(cookie, '');
  });

  test('사용자가 취소하거나 Google이 거절하면 로그인되지 않는다', async () => {
    assert.equal((await login('alice', { extraQuery: '&error=access_denied' })).callback.headers.location, '/?login_error=denied');
    assert.equal((await login('no-such-code')).callback.headers.location, '/?login_error=exchange');
    assert.equal((await login('wrongaud')).callback.headers.location, '/?login_error=exchange');
    assert.equal((await login('unverified')).callback.headers.location, '/?login_error=unverified');
  });

  test('조작한 세션 쿠키는 통하지 않는다', async () => {
    const { cookie } = await login('alice');
    const [name, value] = cookie.split('=');
    const [body, mac] = value.split('.');
    const forgedBody = Buffer.from(JSON.stringify({ sub: '1002', email: 'bob@example.com', name: 'Bob', kind: 'session', exp: 9999999999 })).toString('base64url');
    for (const forged of [`${forgedBody}.${mac}`, `${body}.${mac.slice(0, -2)}AA`, body, 'garbage']) {
      assert.deepEqual((await request('GET', '/api/me', { cookie: `${name}=${forged}` })).json, { user: null }, forged);
    }
  });

  test('로그인용 임시 쿠키를 세션 쿠키로 쓸 수 없다', async () => {
    const start = await request('GET', '/auth/google');
    const value = cookieHeader(start).split('=')[1];
    assert.deepEqual((await request('GET', '/api/me', { cookie: `finder_session=${value}` })).json, { user: null });
  });

  test('로그아웃하면 세션 쿠키가 지워진다', async () => {
    const { cookie } = await login('alice');
    const res = await request('POST', '/auth/logout', { cookie });
    assert.equal(res.status, 204);
    assert.match(res.headers['set-cookie'][0], /^finder_session=; .*Max-Age=0/);
  });

  test('사이트 주소 아래의 /auth 경로는 로그인으로 취급하지 않는다', async () => {
    const res = await request('GET', '/auth/google', { site: 'some-site-11' });
    assert.equal(res.status, 404);
    assert.equal(res.headers['set-cookie'], undefined);
  });
});

describe('계정에 연결된 사이트', () => {
  let alice;
  let bob;
  let site;

  before(async () => {
    alice = (await login('alice')).cookie;
    bob = (await login('bob')).cookie;
  });

  test('로그인하고 배포하면 계정에 연결된다', async () => {
    const res = await deploy({ 'index.html': 'alice v1' }, { cookie: alice });
    assert.equal(res.status, 201, res.text);
    site = res.json;
    assert.equal(site.claimed, true);

    const list = await request('GET', '/api/sites', { cookie: alice });
    assert.deepEqual(list.json.sites.map((item) => item.name), [site.name]);
    assert.equal(list.json.sites[0].token, undefined);
    assert.doesNotMatch(list.text, /tokenHash|ownerEmail|"1001"/);

    assert.deepEqual((await request('GET', '/api/sites', { cookie: bob })).json.sites, []);
    assert.equal((await request('GET', '/api/sites')).status, 401);
  });

  test('토큰 없이 로그인만으로 조회·업데이트할 수 있다(다른 브라우저)', async () => {
    assert.equal((await request('GET', `/api/sites/${site.name}`, { cookie: alice })).status, 200);
    const res = await deploy({ 'index.html': 'alice v2' }, { cookie: alice, site: site.name });
    assert.equal(res.status, 200, res.text);
    assert.equal((await request('GET', '/', { site: site.name })).text, 'alice v2');
  });

  test('다른 계정이나 비로그인 사용자는 관리할 수 없다', async () => {
    assert.equal((await request('GET', `/api/sites/${site.name}`, { cookie: bob })).status, 403);
    assert.equal((await request('DELETE', `/api/sites/${site.name}`, { cookie: bob })).status, 403);
    assert.equal((await deploy({ 'index.html': 'hijack' }, { cookie: bob, site: site.name })).status, 403);
    assert.equal((await request('DELETE', `/api/sites/${site.name}`)).status, 401);
    assert.equal((await request('GET', '/', { site: site.name })).text, 'alice v2');
  });

  test('다른 출처에서 온 요청에는 세션이 쓰이지 않는다', async () => {
    const origin = 'http://evil.example';
    assert.equal((await request('DELETE', `/api/sites/${site.name}`, { cookie: alice, headers: { origin } })).status, 403);
    assert.equal((await request('DELETE', `/api/sites/${site.name}`, { cookie: alice, headers: { 'sec-fetch-site': 'same-site' } })).status, 403);
    assert.equal((await request('POST', '/auth/logout', { cookie: alice, headers: { origin } })).status, 403);
    assert.equal((await request('GET', '/', { site: site.name })).status, 200);
  });

  // 업로드된 사이트는 업로드 화면과 같은 출처에서 열리므로, 그 스크립트가 보내는 요청에는
  // 방문자의 세션 쿠키가 실린다. 페이지 토큰이 없으면 로그인으로 인정하지 않아야 한다.
  test('세션 쿠키만으로는(페이지 토큰 없이는) 관리 API를 쓸 수 없다', async () => {
    const asSiteScript = { cookie: alice, page: false, headers: { 'sec-fetch-site': 'same-origin' } };
    assert.deepEqual((await request('GET', '/api/me', asSiteScript)).json, { user: null });
    assert.equal((await request('GET', '/api/sites', asSiteScript)).status, 401);
    assert.equal((await request('GET', `/api/sites/${site.name}`, asSiteScript)).status, 401);
    assert.equal((await request('DELETE', `/api/sites/${site.name}`, asSiteScript)).status, 401);
    const hijack = await request('POST', '/api/deploys', {
      ...asSiteScript,
      headers: { ...asSiteScript.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ site: site.name }),
    });
    assert.equal(hijack.status, 401);
    assert.equal((await request('POST', '/auth/logout', asSiteScript)).status, 403);

    // 틀린 토큰, 다른 사람의 토큰도 통하지 않는다.
    const bobToken = app.auth.pageToken({ headers: { cookie: bob } });
    for (const forged of ['x', bobToken, '']) {
      const res = await request('GET', '/api/sites', { cookie: alice, page: false, headers: { 'x-finder-page': forged } });
      assert.equal(res.status, 401, forged);
    }
    assert.equal((await request('GET', '/', { site: site.name })).text, 'alice v2');
  });

  test('페이지 토큰은 업로드 화면을 직접 열 때만 내려간다', async () => {
    const token = app.auth.pageToken({ headers: { cookie: alice } });
    assert.ok(token.length > 20);
    const bootOf = (html) => JSON.parse(/<script type="application\/json" id="boot">(.*?)<\/script>/s.exec(html)[1]);

    // 주소창으로 연 경우
    const page = await request('GET', '/', { cookie: alice, page: false, headers: { 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none' } });
    assert.equal(page.status, 200);
    assert.equal(bootOf(page.text).pageToken, token);
    assert.equal(page.headers['cache-control'], 'no-store'); // 캐시에 남으면 스크립트가 꺼내 읽을 수 있다
    assert.equal(page.headers['x-frame-options'], 'DENY');
    assert.equal(page.headers['cross-origin-opener-policy'], 'same-origin');

    // 스크립트의 fetch, 프레임, <script src> 등으로는 받을 수 없다
    for (const dest of ['empty', 'iframe', 'script', 'embed', 'object']) {
      const res = await request('GET', '/', { cookie: alice, page: false, headers: { 'sec-fetch-dest': dest } });
      assert.equal(res.status, 403, dest);
      assert.doesNotMatch(res.text, new RegExp(token), dest);
    }
    // 어떻게 열었는지 알 수 없는 요청(오래된 브라우저, curl)에는 토큰을 싣지 않는다
    const unknown = await request('GET', '/', { cookie: alice, page: false });
    assert.equal(bootOf(unknown.text).pageToken, '');
    // 로그인하지 않았으면 토큰이 없다
    const anonymous = await request('GET', '/', { headers: { 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none' } });
    assert.equal(bootOf(anonymous.text).pageToken, '');
  });

  test('같은 출처에서 시작된 탐색(사이트가 window.open이나 링크로 연 창)에는 페이지 토큰을 싣지 않는다', async () => {
    const token = app.auth.pageToken({ headers: { cookie: alice } });
    const bootOf = (html) => JSON.parse(/<script type="application\/json" id="boot">(.*?)<\/script>/s.exec(html)[1]);
    const open = (fetchSite, extra = {}) => request('GET', '/', {
      cookie: extra.cookie ?? alice,
      page: false,
      headers: { 'sec-fetch-dest': 'document', ...(fetchSite ? { 'sec-fetch-site': fetchSite } : {}), ...(extra.headers || {}) },
    });

    // 사이트 스크립트가 연 팝업: 사용자가 클릭해서 연 경우(Sec-Fetch-User: ?1)도 마찬가지다
    for (const headers of [{}, { 'sec-fetch-user': '?1' }]) {
      const res = await open('same-origin', { headers });
      assert.equal(res.status, 200);
      assert.equal(bootOf(res.text).pageToken, '');
      assert.doesNotMatch(res.text, new RegExp(token));
    }
    // 주소창·북마크(none), Google 로그인에서 돌아온 경우(cross-site), 하위 도메인(same-site)에는 싣는다
    for (const fetchSite of ['none', 'cross-site', 'same-site']) {
      assert.equal(bootOf((await open(fetchSite)).text).pageToken, token, fetchSite);
    }
    // Sec-Fetch-Site를 모르면 싣지 않는다
    assert.equal(bootOf((await open(undefined)).text).pageToken, '');
  });

  test('업로드 화면은 일회용 handoff 값으로 같은 출처 안에서 자신을 다시 열 수 있다', async () => {
    const token = app.auth.pageToken({ headers: { cookie: alice } });
    const bootOf = (html) => JSON.parse(/<script type="application\/json" id="boot">(.*?)<\/script>/s.exec(html)[1]);
    const handoffName = app.auth.handoffCookieName;
    const reopen = (cookie, h) => request(`GET`, h === undefined ? '/' : `/?h=${encodeURIComponent(h)}`, {
      cookie, page: false, headers: { 'sec-fetch-dest': 'document', 'sec-fetch-site': 'same-origin' },
    });
    const issue = async (cookie) => {
      const res = await request('POST', '/api/page-handoff', { cookie, headers: { 'sec-fetch-site': 'same-origin' } });
      assert.equal(res.status, 200);
      assert.match(res.headers['set-cookie'][0], /HttpOnly/);
      return { nonce: res.json.handoff, cookie: res.headers['set-cookie'][0].split(';')[0] };
    };

    // 페이지 토큰 없이(사이트 스크립트)는 받을 수 없다
    const denied = await request('POST', '/api/page-handoff', { cookie: alice, page: false, headers: { 'sec-fetch-site': 'same-origin' } });
    assert.equal(denied.status, 401);
    assert.equal(denied.headers['set-cookie'], undefined);

    const { nonce, cookie } = await issue(alice);
    assert.ok(cookie.startsWith(`${handoffName}=`));
    assert.ok(nonce.length > 20);
    const both = `${alice}; ${cookie}`;

    // 쿠키가 남아 있어도 값을 모르는 창(사이트가 연 팝업)은 토큰을 받지 못하고, 쿠키를 지우지도 못한다
    for (const h of [undefined, '', 'wrong', `${nonce}x`]) {
      const res = await reopen(both, h);
      assert.equal(bootOf(res.text).pageToken, '', String(h));
      assert.equal(res.headers['set-cookie'], undefined, String(h));
    }
    // 값을 아는 업로드 화면은 토큰을 받고, 쿠키는 그때 지워진다
    const page = await reopen(both, nonce);
    assert.equal(bootOf(page.text).pageToken, token);
    assert.match(String(page.headers['set-cookie']), new RegExp(`${handoffName}=;.*Max-Age=0`));
    // 쿠키 없이 값만으로는 안 된다
    assert.equal(bootOf((await reopen(alice, nonce)).text).pageToken, '');
    // 다른 사람의 세션에서 받은 값은 통하지 않는다
    const fromBob = await issue(bob);
    assert.equal(bootOf((await reopen(`${alice}; ${fromBob.cookie}`, fromBob.nonce)).text).pageToken, '');
    // 스크립트가 만든 가짜 쿠키도 통하지 않는다
    assert.equal(bootOf((await reopen(`${alice}; ${handoffName}=forged.x`, 'forged')).text).pageToken, '');
  });

  test('어느 경로에서도 서비스 워커를 등록할 수 없다(등록된 워커는 스스로 해제된다)', async () => {
    const sw = { 'service-worker': 'script', 'sec-fetch-dest': 'serviceworker' };
    for (const [url, opts] of [['/sw.js', { site: site.name }], ['/', { site: site.name }], ['/app.js', {}], ['/no-such-site-99/sw.js', {}]]) {
      const res = await request('GET', url, { ...opts, headers: sw });
      assert.equal(res.status, 200, url);
      assert.match(res.headers['content-type'], /javascript/, url);
      assert.match(res.text, /registration\.unregister\(\)/, url);
      assert.doesNotMatch(res.text, /fetch/, url);
    }
    // 서비스 워커가 아닌 요청은 그대로 받는다
    assert.equal((await request('GET', '/', { site: site.name })).text, 'alice v2');
  });

  test('API 응답과 안내 페이지는 프레임이나 팝업으로 붙잡을 수 없다', async () => {
    for (const res of [
      await request('GET', '/api/config'),
      await request('GET', '/api/sites', { cookie: alice }),
      await request('GET', '/no-such-site-99/'),
      await request('GET', '/app.js'),
    ]) {
      assert.equal(res.headers['x-frame-options'], 'DENY');
      assert.equal(res.headers['cross-origin-opener-policy'], 'same-origin');
      assert.match(res.headers['content-security-policy'], /frame-ancestors 'none'/);
    }
  });

  test('로그인 없이 만든 사이트를 토큰으로 계정에 연결한다', async () => {
    const anonymous = (await deploy({ 'index.html': 'anon' })).json;
    assert.equal(anonymous.claimed, false);

    assert.equal((await request('POST', `/api/sites/${anonymous.name}/claim`, { token: anonymous.token })).status, 401);
    assert.equal((await request('POST', `/api/sites/${anonymous.name}/claim`, { cookie: alice })).status, 401);
    assert.equal((await request('POST', `/api/sites/${anonymous.name}/claim`, { cookie: alice, token: 'wrong' })).status, 403);

    const claimed = await request('POST', `/api/sites/${anonymous.name}/claim`, { cookie: alice, token: anonymous.token });
    assert.equal(claimed.status, 200, claimed.text);
    assert.equal(claimed.json.claimed, true);
    const names = (await request('GET', '/api/sites', { cookie: alice })).json.sites.map((item) => item.name);
    assert.ok(names.includes(anonymous.name));

    // 연결하면 토큰은 폐기된다: 토큰만으로는 다른 계정으로 옮기거나 고치거나 지울 수 없다.
    assert.equal((await request('POST', `/api/sites/${anonymous.name}/claim`, { cookie: bob, token: anonymous.token })).status, 403);
    assert.equal((await deploy({ 'index.html': 'hijack' }, { token: anonymous.token, site: anonymous.name })).status, 403);
    const json = { 'content-type': 'application/json' };
    assert.equal((await request('PATCH', `/api/sites/${anonymous.name}`, { token: anonymous.token, headers: json, body: '{"access":"domain"}' })).status, 403);
    assert.equal((await request('DELETE', `/api/sites/${anonymous.name}`, { token: anonymous.token })).status, 403);
    assert.equal((await request('GET', '/', { site: anonymous.name })).text, 'anon');
    // 다른 계정에 이미 연결된 사이트는 (유효한 토큰이 있어도) 옮길 수 없다.
    const alices = (await deploy({ 'index.html': 'alice-owned' }, { cookie: alice })).json;
    assert.equal((await request('POST', `/api/sites/${alices.name}/claim`, { cookie: bob, token: alices.token })).status, 409);
    // 주인이 자기 사이트를 다시 연결해도 토큰은 그대로다.
    assert.equal((await request('POST', `/api/sites/${alices.name}/claim`, { cookie: alice, token: 'junk' })).status, 200);
    assert.equal((await request('GET', `/api/sites/${alices.name}`, { token: alices.token })).status, 200);
    // 계정 주인은 그대로 관리할 수 있다.
    assert.equal((await deploy({ 'index.html': 'mine now' }, { cookie: alice, site: anonymous.name })).status, 200);
    assert.equal((await request('GET', '/', { site: anonymous.name })).text, 'mine now');
  });

  test('주인이 있는 사이트라도 앱 배포는 요청한 사람 본인의 로그인이 필요하다', async () => {
    const original = app.store.apps;
    // 빌드까지 왔는지만 보면 되므로 실제 Docker 대신 표시만 남기고 멈추는 가짜를 쓴다.
    app.store.apps = { build: async () => { throw new HttpError(418, 'err.badRequest'); } };
    try {
      const anonymous = (await deploy({ 'index.html': 'anon' })).json;
      assert.equal((await request('POST', `/api/sites/${anonymous.name}/claim`, { cookie: alice, token: anonymous.token })).status, 200);
      const appFiles = { Dockerfile: 'FROM node:22-alpine' };

      // 토큰을 가진 익명 사용자(옛 토큰은 폐기되었으므로 403), 로그인하지 않은 새 사이트 → 빌드 전에 거부
      assert.equal((await deploy(appFiles, { token: anonymous.token, site: anonymous.name })).status, 403);
      const anonApp = await deploy(appFiles);
      assert.equal(anonApp.status, 401, anonApp.text);
      // 로그인한 주인 → 빌드 단계까지 간다
      assert.equal((await deploy(appFiles, { cookie: alice, site: anonymous.name })).status, 418);

      // 로그인 없이 만들어 아직 등록되지 않은 사이트는, 토큰만으로도 로그인한 채 토큰으로도 앱으로 바꿀 수 없다
      const other = (await deploy({ 'index.html': 'other' })).json;
      assert.equal((await deploy(appFiles, { token: other.token, site: other.name })).status, 401);
      assert.equal((await deploy(appFiles, { cookie: bob, token: other.token, site: other.name })).status, 401);
    } finally {
      app.store.apps = original;
    }
  });

  test('소유 계정은 사이트를 삭제할 수 있다', async () => {
    assert.equal((await request('DELETE', `/api/sites/${site.name}`, { cookie: alice })).status, 204);
    assert.equal((await request('GET', '/', { site: site.name })).status, 404);
  });

  test('재시작해도 로그인과 소유 관계가 유지된다', async () => {
    const created = (await deploy({ 'index.html': 'keep' }, { cookie: alice })).json;
    const restarted = createApp(config);
    await restarted.store.init();
    assert.deepEqual(restarted.auth.user({ headers: { cookie: alice } }), { sub: '1001', email: 'alice@example.com', name: 'Alice', domain: 'example.com' });
    assert.ok(restarted.store.sitesOwnedBy('1001').some((item) => item.name === created.name));
  });
});

describe('로그인 필수 모드', () => {
  before(() => { config.requireLogin = true; });
  after(() => { config.requireLogin = false; });

  test('로그인하지 않으면 새 사이트를 만들 수 없다', async () => {
    assert.equal((await request('GET', '/api/config')).json.loginRequired, true);
    assert.equal((await deploy({ 'index.html': 'x' })).status, 401);
    assert.equal((await request('POST', '/api/sites', { body: 'zip' })).status, 401);
  });

  test('로그인하면 만들 수 있다', async () => {
    const { cookie } = await login('bob');
    const res = await deploy({ 'index.html': 'bob' }, { cookie });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.json.claimed, true);
  });
});

describe('허용 도메인 제한', () => {
  before(() => { config.google.allowedDomains = ['example.com']; });
  after(() => { config.google.allowedDomains = []; });

  test('허용된 조직 계정만 로그인된다', async () => {
    const ok = await login('alice');
    assert.equal(ok.callback.headers.location, '/');
    assert.equal(ok.authUrl.searchParams.get('hd'), 'example.com');

    assert.equal((await login('outsider')).callback.headers.location, '/?login_error=domain');
    // 이메일 주소만 같은 도메인이고 조직 계정이 아닌 경우
    assert.equal((await login('lookalike')).callback.headers.location, '/?login_error=domain');
  });
});

describe('같은 도메인 계정만 사이트 열람 (SITE_ACCESS=domain)', () => {
  let alice;
  let bob;
  let outsider;
  let lookalike;
  let site; // alice(example.com)가 올린 사이트

  // 사이트를 볼 때는 주소창으로 여는 것이므로 페이지 토큰 없이 세션 쿠키만 간다.
  const view = (siteName, url, cookie, headers = {}) => request('GET', url, { site: siteName, cookie, page: false, headers });

  before(async () => {
    alice = (await login('alice')).cookie;
    bob = (await login('bob')).cookie;
    outsider = (await login('outsider')).cookie;
    lookalike = (await login('lookalike')).cookie;
    site = (await deploy({ 'index.html': 'members only', 'docs/guide.html': 'guide', 'logo.png': 'png' }, { cookie: alice })).json;
    config.siteAccess = 'domain';
  });
  after(() => { config.siteAccess = 'public'; });

  test('로그인하지 않은 방문자는 내용 대신 Google 로그인으로 보내진다', async () => {
    const res = await view(site.name, '/docs/guide?x=1');
    assert.equal(res.status, 302);
    assert.match(res.headers.location, /^https:\/\/accounts\.google\.test\/auth\?/);
    assert.doesNotMatch(res.text, /members only|guide/);
  });

  test('로그인을 마치면 보려던 페이지로 돌아간다', async () => {
    const start = await view(site.name, '/docs/guide?x=1');
    const state = new URL(start.headers.location).searchParams.get('state');
    const callback = await request('GET', `/auth/google/callback?code=bob&state=${state}`, { cookie: cookieHeader(start), page: false });
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.location, `/${site.name}/docs/guide?x=1`);

    const page = await view(site.name, '/docs/guide?x=1', cookieHeader(callback));
    assert.equal(page.status, 200);
    assert.equal(page.text, 'guide');
  });

  test('올린 사람과 같은 도메인 계정은 볼 수 있다', async () => {
    for (const cookie of [alice, bob]) {
      const page = await view(site.name, '/docs/guide', cookie);
      assert.equal(page.status, 200);
      assert.equal(page.text, 'guide');
      assert.match(page.headers['cache-control'], /^private/);
      assert.equal((await view(site.name, '/', cookie)).text, 'members only');
      assert.equal((await view(site.name, '/logo.png', cookie, { 'sec-fetch-dest': 'image' })).status, 200);
    }
  });

  test('다른 도메인 계정은 볼 수 없다', async () => {
    for (const cookie of [outsider, lookalike]) {
      const res = await view(site.name, '/', cookie);
      assert.equal(res.status, 403);
      assert.match(res.text, /example\.com 계정만/);
      assert.match(res.text, new RegExp(`href="/auth/google\\?return=${encodeURIComponent(`/${site.name}/`)}"`));
      assert.doesNotMatch(res.text, /members only/);
    }
  });

  test('이미지 같은 하위 요청은 로그인 화면 대신 401을 받는다', async () => {
    const res = await view(site.name, '/logo.png', undefined, { 'sec-fetch-dest': 'image' });
    assert.equal(res.status, 401);
    assert.equal(res.text, '');
  });

  test('로그인 후 돌아갈 주소로 외부 사이트나 API를 끼워 넣을 수 없다', async () => {
    // 브라우저는 주소 속 탭·줄바꿈을 지우므로 "/\t/evil.example"은 "//evil.example"이 된다.
    for (const target of ['https://evil.example/', '//evil.example/x', '/\\evil.example', '/api/sites', '/auth/logout',
      '/\t/evil.example', '/\n/evil.example', '/\r\n/evil.example']) {
      const start = await request('GET', `/auth/google?return=${encodeURIComponent(target)}`);
      const state = new URL(start.headers.location).searchParams.get('state');
      const callback = await request('GET', `/auth/google/callback?code=alice&state=${state}`, { cookie: cookieHeader(start), page: false });
      assert.equal(callback.headers.location, '/', target);
    }
  });

  test('Gmail 계정끼리는 같은 도메인으로 본다', async () => {
    const one = (await login('gmail1')).cookie;
    const two = (await login('gmail2')).cookie;
    const gmailSite = (await deploy({ 'index.html': 'gmail site' }, { cookie: one })).json;
    assert.equal((await view(gmailSite.name, '/', two)).text, 'gmail site');
    assert.equal((await view(gmailSite.name, '/', alice)).status, 403);
  });

  test('소속 도메인이 없는 개인 계정의 사이트는 본인만 볼 수 있다', async () => {
    const solo = (await login('solo')).cookie;
    const soloSite = (await deploy({ 'index.html': 'solo site' }, { cookie: solo })).json;
    assert.equal((await view(soloSite.name, '/', solo)).text, 'solo site');
    for (const cookie of [alice, lookalike]) {
      const res = await view(soloSite.name, '/', cookie);
      assert.equal(res.status, 403);
      assert.match(res.text, /올린 사람만/);
    }
  });

  test('이 모드에서는 로그인해야 배포할 수 있고, 계정 없는 사이트는 열리지 않는다', async () => {
    assert.deepEqual(
      (({ loginRequired, siteAccess }) => ({ loginRequired, siteAccess }))((await request('GET', '/api/config')).json),
      { loginRequired: true, siteAccess: 'domain' },
    );
    assert.equal((await deploy({ 'index.html': 'x' })).status, 401);

    config.siteAccess = 'public';
    const anonymous = (await deploy({ 'index.html': 'anonymous' })).json;
    config.siteAccess = 'domain';
    const res = await view(anonymous.name, '/', alice);
    assert.equal(res.status, 403);
    assert.match(res.text, /계정에 등록되어 있지 않아/);
  });

  test('제한을 끄면 다시 누구나 볼 수 있다', async () => {
    config.siteAccess = 'public';
    try {
      const res = await view(site.name, '/');
      assert.equal(res.status, 200);
      assert.match(res.headers['cache-control'], /^public/);
    } finally {
      config.siteAccess = 'domain';
    }
  });
});

describe('로그인을 설정하지 않은 서버', () => {
  test('로그인 경로가 없고 기존처럼 동작한다', async () => {
    const plainDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'finder-noauth-test-'));
    const plain = createApp({ ...config, google: null, dataDir: plainDir });
    await plain.store.init();
    const plainServer = http.createServer(plain.handler);
    await new Promise((resolve) => plainServer.listen(0, '127.0.0.1', resolve));
    const get = (url, cookie) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: plainServer.address().port, path: url, headers: { host: 'localhost', ...(cookie ? { cookie } : {}) } }, (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, text }));
      }).on('error', reject);
    });
    try {
      assert.equal((await get('/auth/google')).status, 404);
      assert.equal(JSON.parse((await get('/api/config')).text).googleLogin, false);
      // 다른 서버에서 발급된 것처럼 보이는 쿠키가 있어도 로그인으로 취급하지 않는다.
      const { cookie } = await login('alice');
      assert.deepEqual(JSON.parse((await get('/api/me', cookie)).text), { user: null });
    } finally {
      await new Promise((resolve) => plainServer.close(resolve));
      await fsp.rm(plainDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

describe('게시물별 공개 범위', () => {
  let alice;
  let bob;
  let outsider;

  const view = (siteName, url, cookie) => request('GET', url, { site: siteName, cookie, page: false });

  /** 공개 범위를 정해서 배포한다. */
  async function deployWith(access, files, cookie) {
    const created = await request('POST', '/api/deploys', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(access === undefined ? {} : { access }),
      cookie,
    });
    if (created.status !== 201) return created;
    for (const [filePath, content] of Object.entries(files)) {
      await request('PUT', `/api/deploys/${created.json.id}/files?path=${encodeURIComponent(filePath)}`, { body: content });
    }
    return request('POST', `/api/deploys/${created.json.id}/publish`);
  }

  const setAccess = (name, access, { cookie, token } = {}) => request('PATCH', `/api/sites/${name}`, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ access }),
    cookie,
    token,
  });

  before(async () => {
    alice = (await login('alice')).cookie;
    bob = (await login('bob')).cookie;
    outsider = (await login('outsider')).cookie;
  });

  test('서버가 고를 수 있는 공개 범위를 알려 준다', async () => {
    assert.deepEqual((await request('GET', '/api/config')).json.accessOptions, ['public', 'domain', 'private']);
  });

  test('비공개 사이트는 올린 사람만 볼 수 있다', async () => {
    const site = (await deployWith('private', { 'index.html': 'secret' }, alice)).json;
    assert.equal(site.access, 'private');
    assert.equal((await view(site.name, '/', alice)).text, 'secret');

    const denied = await view(site.name, '/', bob); // 같은 도메인이어도 안 된다
    assert.equal(denied.status, 403);
    assert.match(denied.text, /올린 사람만/);
    assert.doesNotMatch(denied.text, /secret/);

    const anonymous = await view(site.name, '/');
    assert.equal(anonymous.status, 302);
    assert.match(anonymous.headers.location, /^https:\/\/accounts\.google\.test\//);
  });

  test('도메인 제한 사이트는 같은 도메인 계정만 볼 수 있다', async () => {
    const site = (await deployWith('domain', { 'index.html': 'team' }, alice)).json;
    assert.equal(site.access, 'domain');
    const page = await view(site.name, '/', bob);
    assert.equal(page.text, 'team');
    assert.match(page.headers['cache-control'], /^private/);
    const denied = await view(site.name, '/', outsider);
    assert.equal(denied.status, 403);
    assert.match(denied.text, /example\.com 계정만/);
    assert.equal((await view(site.name, '/')).status, 302);
  });

  test('정하지 않으면 전체 공개이고, 누구나 볼 수 있다', async () => {
    const site = (await deployWith(undefined, { 'index.html': 'open' }, alice)).json;
    assert.equal(site.access, 'public');
    const page = await view(site.name, '/');
    assert.equal(page.text, 'open');
    assert.match(page.headers['cache-control'], /^public/);
  });

  test('올린 사람은 공개 범위를 바꿀 수 있고, 업데이트해도 범위는 그대로다', async () => {
    const created = (await deployWith('public', { 'index.html': 'v1' }, alice)).json;
    const changed = await setAccess(created.name, 'private', { cookie: alice });
    assert.equal(changed.status, 200, changed.text);
    assert.equal(changed.json.access, 'private');
    assert.equal((await view(created.name, '/', bob)).status, 403);
    const listed = (await request('GET', '/api/sites', { cookie: alice })).json.sites;
    assert.equal(listed.find((site) => site.name === created.name).access, 'private');

    // 새 버전을 올려도 비공개가 유지된다.
    const update = await request('POST', '/api/deploys', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ site: created.name, access: 'public' }),
      cookie: alice,
    });
    await request('PUT', `/api/deploys/${update.json.id}/files?path=index.html`, { body: 'v2' });
    assert.equal((await request('POST', `/api/deploys/${update.json.id}/publish`)).json.access, 'private');
    assert.equal((await view(created.name, '/', alice)).text, 'v2');
    assert.equal((await view(created.name, '/', bob)).status, 403);

    assert.equal((await setAccess(created.name, 'public', { cookie: alice })).json.access, 'public');
    assert.equal((await view(created.name, '/')).text, 'v2');
  });

  test('다른 사람이나 사이트 스크립트는 공개 범위를 바꿀 수 없다', async () => {
    const site = (await deployWith('private', { 'index.html': 'x' }, alice)).json;
    assert.equal((await setAccess(site.name, 'public', { cookie: bob })).status, 403);
    // 페이지 토큰 없이 쿠키만 실린 요청(업로드된 사이트의 스크립트)은 로그인으로 보지 않는다.
    const sneaky = await request('PATCH', `/api/sites/${site.name}`, {
      headers: { 'content-type': 'application/json' }, body: '{"access":"public"}', cookie: alice, page: false,
    });
    assert.equal(sneaky.status, 401);
    assert.equal((await view(site.name, '/')).status, 302);
  });

  test('잘못된 값이나 계정 없는 사이트의 제한은 거부한다', async () => {
    const bad = await deployWith('secret', { 'index.html': 'x' }, alice);
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, 'err.badAccess');

    const anonymous = await deployWith('private', { 'index.html': 'x' });
    assert.equal(anonymous.status, 400);
    assert.equal(anonymous.json.code, 'err.accessNeedsAccount');

    // 로그인 없이 만든 사이트는 토큰이 있어도 제한할 수 없다(누구 기준인지 정할 계정이 없다).
    const site = (await deployWith(undefined, { 'index.html': 'x' })).json;
    const res = await setAccess(site.name, 'domain', { token: site.token });
    assert.equal(res.status, 400);
    assert.equal(res.json.code, 'err.accessNeedsAccount');
    assert.equal((await setAccess(site.name, 'nope', { token: site.token })).json.code, 'err.badAccess');
  });

  test('SITE_ACCESS=domain 서버에서는 전체 공개를 고를 수 없다', async () => {
    const wasPublic = (await deployWith('public', { 'index.html': 'was public' }, alice)).json;
    const mine = (await deployWith('private', { 'index.html': 'mine' }, alice)).json;
    config.siteAccess = 'domain';
    try {
      assert.deepEqual((await request('GET', '/api/config')).json.accessOptions, ['domain', 'private']);
      const refused = await deployWith('public', { 'index.html': 'x' }, alice);
      assert.equal(refused.status, 400);
      assert.equal(refused.json.code, 'err.accessPublicOff');
      assert.equal((await setAccess(mine.name, 'public', { cookie: alice })).json.code, 'err.accessPublicOff');

      // 전체 공개로 만들어 둔 사이트도 이 모드에서는 도메인 제한으로 동작한다.
      assert.equal((await view(wasPublic.name, '/')).status, 302);
      assert.equal((await view(wasPublic.name, '/', bob)).text, 'was public');
      // 비공개는 이 모드에서도 올린 사람만 볼 수 있다.
      assert.equal((await view(mine.name, '/', bob)).status, 403);
      assert.equal((await view(mine.name, '/', alice)).text, 'mine');
    } finally {
      config.siteAccess = 'public';
    }
  });
});
