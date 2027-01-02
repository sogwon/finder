'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');
const v8 = require('node:v8');
const vm = require('node:vm');

const { createApp, FINDER_COOKIES } = require('../server');
const { AppRuntime, detectApp, nodeDockerfile } = require('../lib/apps');
const { checkDockerfile } = require('../lib/dockerfile');
const { Docker, demux, BUILD_LOG_KEEP, BUILD_OUTPUT_LIMIT } = require('../lib/docker');
const { stripCookies, rewriteLocation, responseHeaders, forwardHeaders, privateCacheControl } = require('../lib/proxy');
const { packDirectory } = require('../lib/tar');

// node --expose-gc 없이도 gc()를 부를 수 있게 한다(메모리를 재는 테스트용).
v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc');

// ------------------------------------------------------------- Docker 없이

describe('앱 판별', () => {
  let dir;
  before(async () => { dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'finder-detect-')); });
  after(() => fsp.rm(dir, { recursive: true, force: true }));

  const write = async (files) => {
    await fsp.rm(dir, { recursive: true, force: true });
    for (const [name, content] of Object.entries(files)) {
      await fsp.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await fsp.writeFile(path.join(dir, name), content);
    }
  };

  test('start 스크립트가 있으면 npm start로 실행한다', async () => {
    await write({ 'package.json': JSON.stringify({ scripts: { start: 'node app.js' } }) });
    assert.deepEqual(await detectApp(dir), { type: 'node', command: ['npm', 'start'] });
  });

  test('main이 가리키는 파일을 node로 실행한다', async () => {
    await write({ 'package.json': JSON.stringify({ main: 'src/index' }), 'src/index.js': '' });
    assert.deepEqual(await detectApp(dir), { type: 'node', command: ['node', 'src/index.js'] });
  });

  test('main이 폴더 밖을 가리키면 무시한다', async () => {
    await write({ 'package.json': JSON.stringify({ main: '../../etc/passwd' }) });
    assert.equal(await detectApp(dir), null);
  });

  test('server.js만 있어도 앱이다', async () => {
    await write({ 'package.json': '{}', 'server.js': '' });
    assert.deepEqual(await detectApp(dir), { type: 'node', command: ['node', 'server.js'] });
  });

  test('Dockerfile이 있으면 그대로 빌드한다', async () => {
    await write({ Dockerfile: 'FROM scratch' });
    assert.deepEqual(await detectApp(dir), { type: 'dockerfile' });
  });

  test('실행할 것이 없는 package.json, 정적 파일만 있는 폴더는 정적 사이트다', async () => {
    await write({ 'package.json': JSON.stringify({ scripts: { build: 'vite build' } }), 'index.html': '' });
    assert.equal(await detectApp(dir), null);
    await write({ 'index.html': '' });
    assert.equal(await detectApp(dir), null);
    await write({ 'package.json': '{ broken' });
    assert.equal(await detectApp(dir), null);
  });

  test('Node.js용 Dockerfile', () => {
    const dockerfile = nodeDockerfile('node:22-alpine', ['npm', 'start']);
    assert.match(dockerfile, /^FROM node:22-alpine$/m);
    assert.match(dockerfile, /^USER node$/m);
    assert.match(dockerfile, /^CMD \["npm","start"\]$/m);
  });
});

describe('tar 묶기', () => {
  test('긴 경로와 한글 파일명을 포함해 tar로 풀린다', async (t) => {
    try {
      execFileSync('tar', ['--version'], { stdio: 'ignore' });
    } catch {
      return t.skip('tar 명령이 없습니다');
    }
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'finder-tar-'));
    const out = await fsp.mkdtemp(path.join(os.tmpdir(), 'finder-untar-'));
    try {
      const long = `${'a'.repeat(60)}/${'b'.repeat(60)}/파일.txt`;
      await fsp.mkdir(path.join(dir, path.dirname(long)), { recursive: true });
      await fsp.writeFile(path.join(dir, long), 'long');
      await fsp.writeFile(path.join(dir, 'Dockerfile'), 'original');
      const archive = await packDirectory(dir, { Dockerfile: 'replaced' });
      assert.equal(archive.length % 512, 0);
      // -C 대신 cwd로 지정한다. Git Bash의 GNU tar는 "C:\..."의 콜론을 원격 호스트로 해석한다.
      execFileSync('tar', ['-xf', '-'], { input: archive, cwd: out });
      assert.equal(await fsp.readFile(path.join(out, long), 'utf8'), 'long');
      assert.equal(await fsp.readFile(path.join(out, 'Dockerfile'), 'utf8'), 'replaced');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
      await fsp.rm(out, { recursive: true, force: true });
    }
  });
});

describe('프록시 보안', () => {
  const options = { prefix: '/my-app', cookieNames: new Set(['finder_session']) };
  const fromApp = (headers, path = '/sw.js') => responseHeaders({ headers }, { ...options, path });

  test('서비스 워커 범위는 앱 경로 안으로만 넓힐 수 있다', () => {
    for (const value of ['/', '/other-site/', '/my-appx/', '../', '/my-app/../', 'https://evil.example/my-app/', '//evil.example/']) {
      assert.equal(fromApp({ 'service-worker-allowed': value })['service-worker-allowed'], undefined, value);
    }
    for (const [value, path] of [['/my-app/', '/sw.js'], ['/my-app/docs/', '/sw.js'], ['../', '/static/sw.js'], ['./', '/sw.js']]) {
      assert.equal(fromApp({ 'service-worker-allowed': value }, path)['service-worker-allowed'], value, value);
    }
  });

  test('finder의 handoff 쿠키는 앱으로 넘어가지 않고 앱이 덮어쓸 수도 없다', () => {
    const names = FINDER_COOKIES;
    const headers = responseHeaders({ headers: { 'set-cookie': ['finder_handoff=x; Path=/', '__Host-finder_handoff=x; Path=/', 'own=1'] } },
      { ...options, cookieNames: names, path: '/' });
    assert.deepEqual(headers['set-cookie'], ['own=1']);
    assert.equal(stripCookies('a=1; finder_handoff=x; __Host-finder_handoff=y; b=2', names), 'a=1; b=2');
  });

  test('앱은 업로드 화면과 같은 COOP를 가질 수 없다(팝업으로 연 업로드 화면을 손대지 못하게)', () => {
    for (const value of ['same-origin', 'same-origin-allow-popups', 'unsafe-none']) {
      const headers = fromApp({ 'cross-origin-opener-policy': value, 'content-type': 'text/html' });
      assert.equal(headers['cross-origin-opener-policy'], undefined, value);
      assert.equal(headers['content-type'], 'text/html');
    }
  });

  test('앱은 도메인 전체의 사이트 데이터를 지울 수 없다', () => {
    const headers = fromApp({ 'clear-site-data': '"cookies", "storage"', 'content-type': 'text/html' });
    assert.equal(headers['clear-site-data'], undefined);
    assert.equal(headers['content-type'], 'text/html');
  });

  test('로그인한 사람만 볼 수 있는 앱의 응답은 공유 캐시에 남지 않는다', () => {
    assert.equal(privateCacheControl('public, s-maxage=600, max-age=60'), 'private, max-age=60');
    assert.equal(privateCacheControl(undefined), 'private, no-cache');
    assert.equal(privateCacheControl('no-store'), 'no-store');
    const restricted = fromApp({ 'cache-control': 'public, max-age=3600', vary: 'Accept' });
    assert.equal(restricted['cache-control'], 'public, max-age=3600'); // 공개 사이트는 그대로
    const headers = responseHeaders({ headers: { 'cache-control': 'public, max-age=3600', vary: 'Accept' } },
      { ...options, path: '/', privateCache: true });
    assert.equal(headers['cache-control'], 'private, max-age=3600');
    assert.equal(headers.vary, 'Accept, Cookie');
  });

  test('밑줄 헤더로 finder가 붙이는 헤더를 위조할 수 없다', () => {
    const req = {
      headers: { 'x_finder_user_email': 'spoof@example.com', 'x-finder-user-email': 'spoof@example.com', 'x-custom': '1', host: 'h' },
      socket: { remoteAddress: '127.0.0.1' },
    };
    const headers = forwardHeaders(req, { ...options, trustProxy: false, protocol: 'http', userEmail: null });
    assert.equal(headers['x_finder_user_email'], undefined);
    assert.equal(headers['x-finder-user-email'], undefined);
    assert.equal(headers['x-custom'], '1');
    const signedIn = forwardHeaders(req, { ...options, trustProxy: false, protocol: 'http', userEmail: 'real@example.com' });
    assert.equal(signedIn['x-finder-user-email'], 'real@example.com');
  });
});

describe('Dockerfile 검사', () => {
  test('일반 이미지·단계 이름·변수 기본값은 허용한다', () => {
    for (const text of [
      'FROM node:22-alpine\nRUN echo hi',
      'ARG V=22\nFROM node:${V}-alpine',
      'FROM node:22 AS build\nRUN x\nFROM nginx\nCOPY --from=build /a /b',
      'FROM node:22\nFROM nginx\nCOPY --from=0 /a /b',
      'FROM scratch',
      'FROM alpine\nCOPY --from=nginx:latest /etc/nginx /x',
    ]) assert.equal(checkDockerfile(text, 'finder'), null, text);
  });

  test('다른 앱의 이미지나 이미지 ID는 어떤 형태로 써도 거부한다', () => {
    for (const text of [
      'FROM finder-app/victim:abc',
      'from FINDER-APP/victim:abc',
      'FROM docker.io/finder-app/victim:abc',
      'FROM 2653',
      'FROM sha256:2653abcd',
      'ARG X=finder-app/v:1\nFROM $X',
      'FROM ${NOPE:-finder-app/v:1}',
      'FROM $NOPE',
      'FROM alpine\nCOPY --from=finder-app/v:1 /a /b',
      'FROM alpine\nCOPY --from=abcd1234 /a /b',
      'FROM \\\n  finder-app/v:1',
      '# escape=`\nFROM `\n finder-app/v:1',
      'FROM \\\n# comment\n finder-app/v:1',
      'FROM --platform=linux/amd64 finder-app/v:1',
      'FROM alpine\nRUN --mount=type=bind,from=finder-app/v:1,target=/x ls',
      'FROM alpine\nARG S=finder-app/v:1\nCOPY --from=$S /a /b',
    ]) assert.notEqual(checkDockerfile(text, 'finder'), null, text);
  });
});

describe('앱 런타임 제한', () => {
  const runtimeOptions = {
    namespace: 'unit', nodeImage: 'node:22-alpine', memoryMb: 64, cpus: 0.5, idleMs: 0,
    buildTimeoutMs: 1000, startTimeoutMs: 1000, buildConcurrency: 1, maxRunning: 2,
  };

  test('빌드는 정한 수만큼만 동시에 진행한다', async () => {
    let active = 0;
    let peak = 0;
    const docker = {
      build: async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 30));
        active--;
        return { ok: true, log: '' };
      },
    };
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'finder-build-'));
    try {
      await fsp.writeFile(path.join(dir, 'server.js'), '');
      const runtime = new AppRuntime({ apps: runtimeOptions }, docker);
      const app = { type: 'node', command: ['node', 'server.js'] };
      await Promise.all(['a', 'b', 'c', 'd'].map((name) => runtime.build(name, 'x'.repeat(32), dir, app)));
      assert.equal(peak, 1);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  test('다른 앱 이미지를 쓰는 Dockerfile은 빌드하기 전에 거부한다', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'finder-build-'));
    try {
      await fsp.writeFile(path.join(dir, 'Dockerfile'), 'FROM unit-app/victim:0123\n');
      const runtime = new AppRuntime({ apps: runtimeOptions }, { build: () => assert.fail('빌드하면 안 된다') });
      await assert.rejects(runtime.build('a', 'x'.repeat(32), dir, { type: 'dockerfile' }),
        (err) => err.key === 'err.appBuild' && /unit-app/.test(err.detail));
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  test('동시에 실행 중인 앱이 한도에 이르면 가장 오래 쉰 앱을 멈춘다', async () => {
    const stopped = [];
    const runtime = new AppRuntime({ apps: runtimeOptions }, { stopContainer: async (name) => { stopped.push(name); } });
    const now = Date.now();
    const make = (name, lastUsed, active = 0) => Object.assign(runtime.track({ name, app: { deployId: `${name}`.padEnd(32, '0') } }),
      { address: '127.0.0.1:1', lastUsed, active });
    const old = make('old', now - 5000);
    make('busy', now - 9000, 1); // 처리 중인 요청이 있으면 멈추지 않는다
    const fresh = runtime.newInstance({ name: 'new', app: { deployId: '1'.repeat(32) } });
    await runtime.makeRoom(fresh);
    assert.deepEqual(stopped, [old.container]);
    assert.equal(old.address, null);

    // 모두 바쁘면 새 앱을 띄우지 않는다.
    make('busy2', now, 1);
    await assert.rejects(runtime.makeRoom(fresh), (err) => err.status === 503);
  });

  test('컨테이너는 /tmp 크기가 정해지고, 설정하면 파일 시스템이 읽기 전용이다', () => {
    const runtime = new AppRuntime({ apps: { ...runtimeOptions, tmpMb: 32, readonlyRoot: true } }, {});
    const spec = runtime.containerSpec(runtime.newInstance({ name: 'a', app: { deployId: '0'.repeat(32) } }));
    assert.equal(spec.HostConfig.Tmpfs['/tmp'], 'rw,nosuid,nodev,size=32m');
    assert.equal(spec.HostConfig.ReadonlyRootfs, true);
    assert.ok(spec.Env.includes('npm_config_cache=/tmp/.npm'));
  });
});

describe('빌드 로그', () => {
  /** /build에 output 바이트만큼 로그를 흘려보내는 가짜 Docker 소켓. 10MB를 보낼 때마다 onProgress를 부른다. */
  async function fakeDocker(output, onProgress = () => {}) {
    const socketPath = path.join(os.tmpdir(), `finder-fake-docker-${crypto.randomBytes(4).toString('hex')}.sock`);
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        const line = `${JSON.stringify({ stream: `${'x'.repeat(1000)}\n` })}\n`;
        let sent = 0;
        let nextReport = 10 * 1024 * 1024;
        const pump = () => {
          while (sent < output) {
            sent += line.length;
            if (sent >= nextReport) {
              nextReport += 10 * 1024 * 1024;
              onProgress();
            }
            if (!res.write(line)) return res.once('drain', pump);
          }
          res.end(`${JSON.stringify({ stream: 'LAST LINE\n' })}\n`);
        };
        res.on('close', () => { sent = Infinity; });
        pump();
      });
    });
    await new Promise((resolve) => server.listen(socketPath, resolve));
    return { docker: new Docker(socketPath), close: () => new Promise((resolve) => server.close(resolve)) };
  }

  test('긴 빌드 로그는 마지막 부분만 남긴다', async () => {
    const { docker, close } = await fakeDocker(5 * 1024 * 1024);
    try {
      const result = await docker.build('t', Buffer.alloc(1024), { timeoutMs: 30 * 1000 });
      assert.equal(result.ok, true);
      assert.ok(result.log.length <= BUILD_LOG_KEEP, `${result.log.length}`);
      assert.match(result.log, /LAST LINE\n$/);
    } finally {
      await close();
    }
  });

  /**
   * 지금 실제로 붙잡고 있는 메모리. 쓰레기를 모두 치우고 잰다.
   * rss는 이미 버린 메모리까지 포함해 실행할 때마다 크게 달라지므로 쓰지 않는다.
   */
  function liveMemory() {
    gc();
    const { heapUsed, external } = process.memoryUsage();
    return heapUsed + external;
  }

  test('출력이 한도를 넘으면 빌드를 멈추고, 받는 동안 출력을 쌓아 두지 않는다', async () => {
    const samples = [];
    const { docker, close } = await fakeDocker(BUILD_OUTPUT_LIMIT + 10 * 1024 * 1024, () => samples.push(liveMemory()));
    try {
      const before = liveMemory();
      const result = await docker.build('t', Buffer.alloc(1024), { timeoutMs: 30 * 1000 });
      assert.equal(result.ok, false);
      assert.match(result.log, /빌드 출력이 너무 많아/);
      assert.ok(samples.length >= 4, `${samples.length}`);
      const grown = Math.max(...samples) - before;
      assert.ok(grown < BUILD_OUTPUT_LIMIT / 5, `output must not be buffered (${Math.round(grown / 1024 / 1024)}MB kept)`);
    } finally {
      await close();
    }
  });
});

describe('프록시 도우미', () => {
  test('finder 로그인 쿠키만 뺀다', () => {
    const names = new Set(['finder_session', '__Host-finder_session']);
    assert.equal(stripCookies('a=1; finder_session=x; b=2', names), 'a=1; b=2');
    assert.equal(stripCookies('__Host-finder_session=x', names), null);
    assert.equal(stripCookies(undefined, names), null);
  });

  test('루트 기준 리다이렉트에 앱 경로를 붙인다', () => {
    assert.equal(rewriteLocation('/login', '/my-app'), '/my-app/login');
    assert.equal(rewriteLocation('/my-app/login', '/my-app'), '/my-app/login');
    assert.equal(rewriteLocation('//evil.com/', '/my-app'), '//evil.com/');
    assert.equal(rewriteLocation('https://example.com/', '/my-app'), 'https://example.com/');
    assert.equal(rewriteLocation('next', '/my-app'), 'next');
  });

  test('Docker 로그 프레임을 푼다', () => {
    const frame = (stream, text) => {
      const body = Buffer.from(text);
      const head = Buffer.alloc(8);
      head[0] = stream;
      head.writeUInt32BE(body.length, 4);
      return Buffer.concat([head, body]);
    };
    assert.equal(demux(Buffer.concat([frame(1, 'out\n'), frame(2, 'err\n')])), 'out\nerr\n');
    assert.equal(demux(Buffer.from('plain')), 'plain');
  });
});

// ------------------------------------------------------------- Docker 필요

const SOCKET = process.env.DOCKER_SOCKET || '/var/run/docker.sock';
const NODE_IMAGE = process.env.APP_NODE_IMAGE || 'node:22-alpine';

async function dockerReady() {
  const docker = new Docker(SOCKET);
  try {
    return (await docker.ping()) && (await docker.imageExists(NODE_IMAGE));
  } catch {
    return false;
  }
}

// 테스트용 앱: 받은 요청을 JSON으로 돌려주고, 몇 가지 경로는 특별하게 응답한다.
const APP_SERVER = `
const http = require('node:http');
const version = require('./version.json');
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    if (req.url === '/go-login') {
      res.writeHead(302, { Location: '/login' });
      return res.end();
    }
    if (req.url === '/set-cookies') {
      res.writeHead(200, { 'Set-Cookie': ['finder_session=evil; Path=/', 'app=1; Path=/'] });
      return res.end('ok');
    }
    console.log('request', req.method, req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version, method: req.method, url: req.url, body, headers: req.headers, env: { PORT: process.env.PORT, BASE_PATH: process.env.BASE_PATH, NODE_ENV: process.env.NODE_ENV } }));
  });
});
server.on('upgrade', (req, socket) => {
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: echo\\r\\nConnection: Upgrade\\r\\nSet-Cookie: finder_session=evil\\r\\nX-Path: ' + req.url + '\\r\\n\\r\\n');
  socket.pipe(socket);
});
server.listen(process.env.PORT, () => console.log('listening on', process.env.PORT));
`;

const nodeApp = (version, extra = {}) => ({
  'package.json': JSON.stringify({ name: 'test-app', private: true, scripts: { start: 'node server.js' } }),
  'server.js': APP_SERVER,
  'version.json': JSON.stringify(version),
  ...extra,
});

describe('앱 실행 (Docker)', { timeout: 10 * 60 * 1000 }, async () => {
  const ready = await dockerReady();
  const skip = ready ? false : `Docker(${SOCKET})나 ${NODE_IMAGE} 이미지를 쓸 수 없습니다`;

  let server;
  let port;
  let app;
  let dataDir;
  const namespace = `ftest-${crypto.randomBytes(3).toString('hex')}`;
  const docker = new Docker(SOCKET);
  const config = {
    baseUrl: new URL('http://localhost'),
    ttlMs: 3600 * 1000,
    maxBytes: 1024 * 1024,
    maxFiles: 20,
    deploysPerHour: 0,
    trustProxy: false,
    apps: {
      socketPath: SOCKET,
      network: null,
      namespace,
      nodeImage: NODE_IMAGE,
      memoryMb: 256,
      cpus: 0.5,
      idleMs: 15 * 60 * 1000,
      buildTimeoutMs: 5 * 60 * 1000,
      startTimeoutMs: 20 * 1000,
    },
  };

  function request(method, url, { headers = {}, body, token } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method,
        path: url,
        headers: { host: `localhost:${port}`, ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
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

  async function deployFiles(files, { site, token } = {}) {
    const created = await request('POST', '/api/deploys', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(site ? { site } : {}),
      token,
    });
    assert.equal(created.status, 201, created.text);
    for (const [filePath, content] of Object.entries(files)) {
      const put = await request('PUT', `/api/deploys/${created.json.id}/files?path=${encodeURIComponent(filePath)}`, { body: content });
      assert.equal(put.status, 200, put.text);
    }
    return request('POST', `/api/deploys/${created.json.id}/publish`);
  }

  const containersOf = (name) => docker.listContainers([`finder.ns=${namespace}`, `finder.site=${name}`]);

  before(async () => {
    if (skip) return;
    dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'finder-apps-'));
    config.dataDir = dataDir;
    app = createApp(config);
    await app.store.init();
    server = http.createServer(app.handler);
    server.on('upgrade', app.handler.upgrade);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    config.baseUrl = new URL(`http://localhost:${port}`);
  });

  after(async () => {
    if (skip) return;
    await new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    for (const container of await docker.listContainers([`finder.ns=${namespace}`]).catch(() => [])) {
      await docker.removeContainer(container.Id).catch(() => {});
    }
    for (const image of await docker.listImages([`finder.ns=${namespace}`]).catch(() => [])) {
      await docker.removeImage(image.Id).catch(() => {});
    }
    await fsp.rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });

  let site; // 테스트들이 이어서 쓰는 앱 사이트 { name, token }

  test('Node.js 앱을 빌드해서 실행하고 요청을 넘긴다', { skip }, async () => {
    const res = await deployFiles(nodeApp({ v: 1 }));
    assert.equal(res.status, 201, res.text);
    assert.equal(res.json.kind, 'app');
    site = res.json;

    const hit = await request('POST', `/${site.name}/api/echo?x=1`, {
      headers: { cookie: 'finder_session=secret; theme=dark', 'x-finder-user-email': 'spoof@example.com' },
      body: 'payload',
    });
    assert.equal(hit.status, 200, hit.text);
    assert.deepEqual(hit.json.version, { v: 1 });
    assert.equal(hit.json.method, 'POST');
    assert.equal(hit.json.url, '/api/echo?x=1'); // 앱 경로(/이름)는 떼고 넘긴다
    assert.equal(hit.json.body, 'payload');
    assert.equal(hit.json.headers.cookie, 'theme=dark'); // finder 세션 쿠키는 넘기지 않는다
    assert.equal(hit.json.headers['x-finder-user-email'], undefined);
    assert.equal(hit.json.headers['x-forwarded-prefix'], `/${site.name}`);
    assert.deepEqual(hit.json.env, { PORT: '8080', BASE_PATH: `/${site.name}`, NODE_ENV: 'production' });

    // 소스 코드를 정적 파일로 내려주지 않는다.
    assert.equal((await request('GET', `/${site.name}/server.js`)).json.url, '/server.js');
    assert.equal((await request('GET', `/${site.name}`)).status, 301);
  });

  test('리다이렉트 경로를 고치고 finder 쿠키 설정은 막는다', { skip }, async () => {
    const redirect = await request('GET', `/${site.name}/go-login`);
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.location, `/${site.name}/login`);

    const cookies = await request('GET', `/${site.name}/set-cookies`);
    assert.deepEqual(cookies.headers['set-cookie'], ['app=1; Path=/']);
  });

  test('WebSocket 등 Upgrade 요청을 넘긴다', { skip }, async () => {
    const socket = net.connect(port, '127.0.0.1');
    await new Promise((resolve) => socket.on('connect', resolve));
    socket.write(`GET /${site.name}/ws?room=1 HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: echo\r\nCookie: finder_session=secret\r\n\r\n`);
    let received = '';
    socket.on('data', (chunk) => { received += chunk; });
    await new Promise((resolve) => setTimeout(resolve, 300));
    socket.write('ping!');
    await new Promise((resolve) => setTimeout(resolve, 300));
    socket.destroy();
    assert.match(received, /^HTTP\/1.1 101/);
    assert.match(received, /X-Path: \/ws\?room=1/);
    assert.doesNotMatch(received, /finder_session/);
    assert.match(received, /ping!$/);
  });

  test('로그를 볼 수 있다(토큰 필요)', { skip }, async () => {
    assert.equal((await request('GET', `/api/sites/${site.name}/logs`)).status, 401);
    const res = await request('GET', `/api/sites/${site.name}/logs`, { token: site.token });
    assert.equal(res.status, 200, res.text);
    assert.match(res.json.logs, /listening on 8080/);
    assert.match(res.json.logs, /request POST \/api\/echo\?x=1/);
  });

  test('업데이트하면 새 컨테이너로 바꾸고 이전 것은 지운다', { skip }, async () => {
    const before = await containersOf(site.name);
    assert.equal(before.length, 1);
    const res = await deployFiles(nodeApp({ v: 2 }), { site: site.name, token: site.token });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual((await request('GET', `/${site.name}/`)).json.version, { v: 2 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const now = await containersOf(site.name);
    assert.equal(now.length, 1);
    assert.notEqual(now[0].Id, before[0].Id);
  });

  test('시작하자마자 죽는 버전은 공개하지 않고, 이전 버전이 계속 동작한다', { skip }, async () => {
    const broken = nodeApp({ v: 3 }, { 'server.js': 'console.error("boom: missing config"); process.exit(3);' });
    const res = await deployFiles(broken, { site: site.name, token: site.token });
    assert.equal(res.status, 502, res.text);
    assert.equal(res.json.code, 'err.appExited');
    assert.match(res.json.log, /boom: missing config/);
    assert.deepEqual((await request('GET', `/${site.name}/`)).json.version, { v: 2 });
    assert.equal((await containersOf(site.name)).length, 1);
  });

  test('빌드에 실패하면 빌드 로그를 돌려준다', { skip }, async () => {
    const res = await deployFiles({ Dockerfile: `FROM ${NODE_IMAGE}\nRUN echo "compile error here" && false\n` });
    assert.equal(res.status, 422, res.text);
    assert.equal(res.json.code, 'err.appBuild');
    assert.match(res.json.log, /compile error here/);
  });

  test('PORT를 쓰지 않는 앱은 시간 안에 실패한다', { skip }, async () => {
    const res = await deployFiles(nodeApp({ v: 0 }, { 'server.js': 'require("node:http").createServer(() => {}).listen(3999); console.log("wrong port");' }));
    assert.equal(res.status, 502, res.text);
    assert.equal(res.json.code, 'err.appStart');
    assert.match(res.json.log, /wrong port/);
  });

  test('요청이 없으면 멈추고, 다음 요청 때 다시 켠다', { skip }, async () => {
    const instance = app.apps.instances.get(site.name);
    instance.lastUsed = Date.now() - config.apps.idleMs - 1;
    await app.store.sweep();
    assert.equal(instance.address, null);
    assert.equal((await containersOf(site.name))[0].State, 'exited');

    const res = await request('GET', `/${site.name}/again`);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.url, '/again');
    assert.equal((await containersOf(site.name))[0].State, 'running');
  });

  test('서버를 다시 시작해도 앱이 이어서 동작한다', { skip }, async () => {
    const restarted = createApp(config);
    await restarted.store.init();
    assert.equal(restarted.store.getSite(site.name).kind, 'app');
    const lease = await restarted.apps.acquire(restarted.store.getSite(site.name));
    lease.release();
    assert.match(lease.address, /^127\.0\.0\.1:\d+$/);
  });

  test('정적 사이트로 업데이트하면 컨테이너를 지운다', { skip }, async () => {
    const res = await deployFiles({ 'index.html': 'now static' }, { site: site.name, token: site.token });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.kind, 'static');
    assert.equal((await request('GET', `/${site.name}/`)).text, 'now static');
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal((await containersOf(site.name)).length, 0);
  });

  test('빌드에는 CPU 제한이, 앱에는 크기가 정해진 /tmp가 적용된다', { skip }, async () => {
    const probe = `FROM ${NODE_IMAGE}
RUN echo "quota=$(cat /sys/fs/cgroup/cpu/cpu.cfs_quota_us 2>/dev/null || cat /sys/fs/cgroup/cpu.max)"
WORKDIR /app
COPY . .
CMD ["node", "server.js"]
`;
    const server = `require('node:http').createServer((q, s) => {
  const fs = require('node:fs');
  let big = 'ok';
  try { fs.writeFileSync('/tmp/big', Buffer.alloc(80 * 1024 * 1024)); big = 'wrote'; } catch (e) { big = e.code; }
  s.end(JSON.stringify({ tmp: require('node:child_process').execSync('df -m /tmp | tail -1').toString(), big }));
}).listen(process.env.PORT);`;
    const res = await deployFiles({ Dockerfile: probe, 'server.js': server });
    assert.equal(res.status, 201, res.text);
    const hit = await request('GET', `/${res.json.name}/`);
    assert.equal(hit.json.big, 'ENOSPC'); // /tmp는 64MB
    await request('DELETE', `/api/sites/${res.json.name}`, { token: res.json.token });

    // 빌드 로그로 CPU 제한(cpuquota)을 확인한다.
    const failing = await deployFiles({ Dockerfile: `${probe}RUN false\n`, 'server.js': server });
    assert.equal(failing.status, 422, failing.text);
    assert.match(failing.json.log, /quota=(100000|100000 100000)\b/);
  });

  test('다른 앱의 이미지를 FROM으로 쓰는 Dockerfile은 거부한다', { skip }, async () => {
    const victim = await deployFiles(nodeApp({ v: 'victim' }));
    assert.equal(victim.status, 201, victim.text);
    const image = (await docker.listImages([`finder.ns=${namespace}`, `finder.site=${victim.json.name}`]))[0];
    for (const from of [image.RepoTags[0], image.Id.replace('sha256:', '').slice(0, 8)]) {
      const res = await deployFiles({ Dockerfile: `FROM ${from}\nCMD ["cat", "/app/version.json"]\n` });
      assert.equal(res.status, 422, `${from}: ${res.text}`);
      assert.match(res.json.log, /다른 앱 이미지/);
    }
    await request('DELETE', `/api/sites/${victim.json.name}`, { token: victim.json.token });
  });

  test('삭제하면 컨테이너와 이미지를 지운다', { skip }, async () => {
    const res = await deployFiles(nodeApp({ v: 9 }));
    assert.equal(res.status, 201, res.text);
    assert.equal((await containersOf(res.json.name)).length, 1);
    assert.equal((await request('DELETE', `/api/sites/${res.json.name}`, { token: res.json.token })).status, 204);
    assert.equal((await containersOf(res.json.name)).length, 0);
    assert.equal((await docker.listImages([`finder.ns=${namespace}`, `finder.site=${res.json.name}`])).length, 0);
    assert.equal((await request('GET', `/${res.json.name}/`)).status, 404);
  });
});
