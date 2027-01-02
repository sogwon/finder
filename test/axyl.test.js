'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, beforeEach, describe, test } = require('node:test');

const { createApp } = require('../server');

const GOOGLE_ID = 'google-client';
const AXYL = { appId: 'test.finder.web', clientId: 'axyl-client' };
const ALICE = { sub: '1001', email: 'alice@example.com', email_verified: true, name: 'Alice', hd: 'example.com' };

const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (claims) => `e30.${part(claims)}.sig`;
const googleKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

/** Google처럼 서명한 ID 토큰. header와 key를 바꿔 위조한 토큰을 만든다. */
function idToken(claims, { header = {}, key = googleKey.privateKey } = {}) {
  const signed = `${part({ alg: 'RS256', kid: 'google-1', ...header })}.${part(claims)}`;
  return `${signed}.${crypto.sign('RSA-SHA256', Buffer.from(signed), key).toString('base64url')}`;
}
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('base64url');

// Axyl API를 흉내 내는 서버. claims·login·token을 바꿔 여러 응답을 만든다.
let calls;
let fake;
let nonce; // 로그인을 시작할 때 Google에 보낸 값
const axylServer = http.createServer((req, res) => {
  if (req.url === '/certs') {
    return res.end(JSON.stringify({ keys: [{ ...googleKey.publicKey.export({ format: 'jwk' }), kid: 'google-1', alg: 'RS256' }] }));
  }
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    const body = JSON.parse(raw);
    calls.push({ path: req.url, appId: req.headers['x-app-id'], body });
    const reply = {
      '/auth/v1/provider/token': () => ({
        providerId: 'GOOGLE',
        providerUserId: fake.providerUserId ?? fake.claims.sub,
        providerToken: idToken({ iss: 'https://accounts.google.com', aud: GOOGLE_ID, exp: Date.now() / 1000 + 600, nonce, ...fake.claims }, fake.sign),
      }),
      '/auth/v1/provider/login': () => ({ playerId: 777, authorizationCode: 'axyl-code', isBlock: fake.isBlock }),
      '/token/v1/issue': () => ({ accessToken: jwt({ sub: fake.tokenSub }), refreshToken: null, expiresIn: 3600 }),
    }[req.url];
    const failed = fake.failAt === req.url;
    res.writeHead(failed ? 400 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(failed ? { code: 'provider_request_failed', detail: 'secret-detail' } : { data: reply(), meta: null }));
  });
});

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
  requireLogin: false,
  // tokenUrl로는 요청이 가지 않아야 한다.
  google: { clientId: GOOGLE_ID, clientSecret: 'google-secret', authUrl: 'https://accounts.google.test/auth', tokenUrl: 'http://127.0.0.1:1/', certsUrl: '', allowedDomains: [] },
  axyl: { ...AXYL, apiUrl: '' },
};

function get(url, cookie) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: url, headers: { host: `localhost:${port}`, 'accept-language': 'ko', ...(cookie ? { cookie } : {}) } }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    }).on('error', reject);
  });
}

const cookiesOf = (res) => Object.fromEntries((res.headers['set-cookie'] || [])
  .filter((line) => !/Max-Age=0/.test(line))
  .map((line) => line.split(';')[0].split('=')));

async function login(extraCookie = '') {
  const start = await get('/auth/google');
  const authUrl = new URL(start.headers.location);
  nonce = authUrl.searchParams.get('nonce');
  const cookie = Object.entries(cookiesOf(start)).map((pair) => pair.join('=')).join('; ');
  const res = await get(`/auth/google/callback?code=google-code&state=${authUrl.searchParams.get('state')}`, `${cookie}${extraCookie}`);
  return { authUrl, res, location: res.headers.location, cookies: cookiesOf(res) };
}

const userOf = (cookies) => server.app.auth.user({ headers: { cookie: `finder_session=${cookies.finder_session}` } });

describe('Hive Axyl을 거치는 Google 로그인', () => {
  before(async () => {
    await new Promise((resolve) => axylServer.listen(0, '127.0.0.1', resolve));
    config.axyl.apiUrl = `http://127.0.0.1:${axylServer.address().port}`;
    config.google.certsUrl = `${config.axyl.apiUrl}/certs`;
    dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'finder-axyl-test-'));
    config.dataDir = dataDir;
    const app = createApp(config);
    await app.store.init();
    server = http.createServer(app.handler);
    server.app = app;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    config.baseUrl = new URL(`http://localhost:${port}`);
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => axylServer.close(resolve));
    await fsp.rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });

  beforeEach(() => {
    calls = [];
    fake = { claims: ALICE, isBlock: false, tokenSub: '777' };
    config.google.allowedDomains = [];
  });

  test('Axyl로 로그인해도 Google 계정이 그대로 세션의 주인이 된다', async () => {
    const { authUrl, location, cookies } = await login();
    assert.equal(location, '/');
    assert.deepEqual(userOf(cookies), { sub: '1001', email: 'alice@example.com', name: 'Alice', domain: 'example.com' });

    assert.deepEqual(calls.map((call) => call.path), ['/auth/v1/provider/token', '/auth/v1/provider/login', '/token/v1/issue']);
    assert.ok(calls.every((call) => call.appId === AXYL.appId));
    const [exchange, signIn, issue] = calls.map((call) => call.body);
    assert.equal(exchange.providerCode, 'google-code');
    assert.equal(exchange.redirectUri, `http://localhost:${port}/auth/google/callback`);
    assert.equal(sha256(exchange.codeVerifier), authUrl.searchParams.get('code_challenge'));
    assert.equal(signIn.clientId, AXYL.clientId);
    assert.match(signIn.deviceKey, /^[0-9a-f-]{36}$/);
    assert.equal(issue.authorizationCode, 'axyl-code');
    assert.equal(sha256(issue.codeVerifier), signIn.codeChallenge);
    assert.doesNotMatch(JSON.stringify(calls), /google-secret/);
  });

  test('같은 브라우저는 같은 deviceKey를 쓰고, finder가 만들지 않은 값은 버린다', async () => {
    const deviceKey = () => calls.at(-2).body.deviceKey;
    const { cookies } = await login();
    const first = deviceKey();
    assert.match(first, /^[0-9a-f-]{36}$/);
    await login(`; finder_device=${cookies.finder_device}`);
    assert.equal(deviceKey(), first);

    // 사이트의 스크립트가 미리 심어 둔 쿠키, 다른 용도의 쿠키
    const planted = crypto.randomUUID();
    for (const value of [planted, cookies.finder_session]) {
      await login(`; finder_device=${value}`);
      assert.match(deviceKey(), /^[0-9a-f-]{36}$/);
      assert.ok(![planted, first].includes(deviceKey()));
    }
  });

  test('isBlock이 문자열 N이어도 로그인된다', async () => {
    fake.isBlock = 'N';
    assert.equal((await login()).location, '/');
  });

  test('Axyl 오류의 자세한 내용은 기록에 남기지 않는다', async (t) => {
    const log = t.mock.method(console, 'error', () => {});
    fake.failAt = '/auth/v1/provider/login';
    await login();
    const text = log.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
    assert.match(text, /HTTP 400 provider_request_failed/);
    assert.doesNotMatch(text, /secret-detail|alice|1001/);
  });

  test('이용이 제한된 계정은 로그인되지 않고 이유를 알려 준다', async () => {
    for (const isBlock of [true, 'Y', { until: 'x' }]) {
      fake.isBlock = isBlock;
      const { location, cookies } = await login();
      assert.equal(location, '/?login_error=blocked');
      assert.deepEqual(cookies, {});
    }
    assert.match((await get('/')).text, /"login\.blocked":"이용이 제한된 계정입니다\."/);
  });

  test('어느 단계든 실패하거나 계정이 서로 맞지 않으면 로그인되지 않는다', async () => {
    const cases = [
      { failAt: '/auth/v1/provider/token' },
      { failAt: '/auth/v1/provider/login' },
      { failAt: '/token/v1/issue' },
      { providerUserId: '9999' }, // ID 토큰과 다른 계정
      { tokenSub: '778' }, // 로그인 응답과 다른 플레이어
      { claims: { ...ALICE, aud: 'someone-else' } },
      { isBlock: undefined }, // 이용 제한 여부를 알 수 없음
      { isBlock: null },
    ];
    for (const change of cases) {
      fake = { claims: ALICE, isBlock: false, tokenSub: '777', ...change };
      const { location, cookies } = await login();
      assert.equal(location, '/?login_error=exchange', JSON.stringify(change));
      assert.deepEqual(cookies, {});
    }
  });

  test('Google이 서명하지 않았거나 이번 로그인의 것이 아닌 ID 토큰은 거절한다', async () => {
    const cases = [
      { sign: { key: otherKey.privateKey } }, // Axyl이 만들어 낸 토큰
      { sign: { key: otherKey.privateKey, header: { kid: 'unknown' } } },
      { sign: { header: { alg: 'none' } } },
      { sign: { header: { alg: 'HS256' } } },
      { claims: { ...ALICE, nonce: 'another-login' } },
      { claims: { ...ALICE, nonce: undefined } },
    ];
    for (const change of cases) {
      calls = [];
      fake = { claims: ALICE, isBlock: false, tokenSub: '777', ...change };
      const { location, cookies } = await login();
      assert.equal(location, '/?login_error=exchange', JSON.stringify(change));
      assert.deepEqual(cookies, {});
      assert.equal(calls.length, 1); // Axyl 로그인까지 가지 않는다
    }
  });

  test('허용하지 않는 계정은 Axyl에 가입시키지 않는다', async () => {
    config.google.allowedDomains = ['other.test'];
    assert.equal((await login()).location, '/?login_error=domain');
    config.google.allowedDomains = [];
    fake.claims = { ...ALICE, email_verified: false };
    assert.equal((await login()).location, '/?login_error=unverified');
    assert.ok(calls.every((call) => call.path === '/auth/v1/provider/token'));
  });

  test('설정은 둘 다 있어야 하고 Google 설정도 필요하다', () => {
    const load = (env) => spawnSync(process.execPath, ['-e', "process.stdout.write(JSON.stringify(require('./lib/config').loadConfig().axyl))"], {
      cwd: path.join(__dirname, '..'), env: { PATH: process.env.PATH, ...env }, encoding: 'utf8',
    });
    const google = { GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b' };
    assert.equal(load(google).stdout, 'null');
    assert.match(load({ ...google, AXYL_APP_ID: 'x' }).stderr, /AXYL_APP_ID와 AXYL_CLIENT_ID는 둘 다/);
    assert.match(load({ AXYL_APP_ID: 'x', AXYL_CLIENT_ID: 'y' }).stderr, /AXYL_APP_ID를 쓰려면/);
    assert.deepEqual(JSON.parse(load({ ...google, AXYL_APP_ID: 'x', AXYL_CLIENT_ID: 'y' }).stdout), { appId: 'x', clientId: 'y', apiUrl: 'https://core-api.hiveaxyl.com' });
  });
});
