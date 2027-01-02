'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { AppRuntime } = require('./lib/apps');
const { Auth, LoginError } = require('./lib/auth');
const { loadConfig } = require('./lib/config');
const { Docker } = require('./lib/docker');
const { HttpError } = require('./lib/errors');
const { axylUrl } = require('./lib/footer');
const { LANGUAGES, languageMenu, browserLanguage, pickLanguage, translate, messagesFor, direction } = require('./lib/i18n');
const { Links } = require('./lib/links');
const { toSegments, isIgnored } = require('./lib/paths');
const { sendMarkdown, wantsRendered } = require('./lib/mdpage');
const { proxyRequest, proxyUpgrade } = require('./lib/proxy');
const { resolveFile, sendFile, isMarkdown } = require('./lib/static');
const { Store, ACCESS_LEVELS } = require('./lib/store');

const PUBLIC_DIR = path.join(__dirname, 'public');
const HOME_FILE = path.join(PUBLIC_DIR, 'index.html');

// 업로드된 사이트는 업로드 화면과 같은 출처(도메인/이름/)에서 열린다. 사이트의 스크립트가
// 업로드 화면이나 API 응답을 프레임·팝업으로 띄워 그 안에서 요청을 보내지 못하도록,
// 사이트 콘텐츠가 아닌 모든 응답에 이 헤더를 붙인다. 사이트 문서가 같은 COOP를 가지면
// 팝업과 분리되지 않으므로, 앱 응답의 COOP는 proxy에서 지우고 페이지 토큰은 같은 출처에서
// 시작된 탐색에 싣지 않는다(renderHome).
const GUARD_HEADERS = {
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
};
const APP_HEADERS = {
  ...GUARD_HEADERS,
  'Cache-Control': 'no-cache',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Referrer-Policy': 'no-referrer',
};
const SITE_HEADERS = { 'Cache-Control': 'public, max-age=0, must-revalidate' };
// 로그인한 사람만 볼 수 있는 사이트는 공유 캐시에 남기지 않는다.
const PRIVATE_SITE_HEADERS = { 'Cache-Control': 'private, max-age=0, must-revalidate' };
// 사이트 이름으로 쓸 수 없는 첫 경로 조각(업로드 화면이 쓰는 경로).
const RESERVED = new Set(['api', 'auth', 'locales']);
// 파일/폴더 이름이 서로 충돌하는 등 업로드 경로 자체가 잘못됐을 때 나는 오류.
const BAD_PATH_CODES = new Set(['EEXIST', 'ENOTDIR', 'EISDIR', 'ENAMETOOLONG', 'EINVAL', 'ERR_FS_EISDIR']);
const ABORT_CODES = new Set(['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'EPIPE']);
// 앱으로 넘기지 않는(앱이 덮어쓸 수도 없는) finder의 로그인 쿠키.
const FINDER_COOKIES = new Set([
  'finder_session', 'finder_login', 'finder_handoff', 'finder_device',
  '__Host-finder_session', '__Host-finder_login', '__Host-finder_handoff', '__Host-finder_device',
]);

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** 로그인 후 돌아갈 내부 경로. 다른 호스트나 API로 보내는 값은 버린다. */
function safeNext(next) {
  if (typeof next !== 'string' || next.length > 2000) return '/';
  if (!next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return '/';
  // 브라우저는 주소의 탭·줄바꿈을 지우고 해석하므로 "/\t/evil.com"이 "//evil.com"이 된다.
  if (/[\u0000-\u001f\u007f]/.test(next)) return '/';
  if (next.startsWith('/api/') || next.startsWith('/auth/')) return '/';
  return next;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...GUARD_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function redirect(res, location, cookies = []) {
  res.writeHead(302, { Location: location, 'Set-Cookie': cookies, 'Cache-Control': 'no-store' });
  res.end();
}

// 서비스 워커 스크립트 요청에 돌려주는 스크립트. 이미 등록된 워커도 브라우저가 업데이트를
// 확인할 때 이것으로 바뀌어, 아무 요청도 가로채지 않고 스스로 등록을 해제한다.
const SERVICE_WORKER_KILLER = [
  "self.addEventListener('install', () => self.skipWaiting());",
  "self.addEventListener('activate', (event) => event.waitUntil(self.registration.unregister()));",
  '',
].join('\n');

function sendServiceWorkerKiller(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/javascript; charset=utf-8',
    'Content-Length': Buffer.byteLength(SERVICE_WORKER_KILLER),
    'Cache-Control': 'no-store',
  });
  res.end(req.method === 'HEAD' ? undefined : SERVICE_WORKER_KILLER);
}

/**
 * 간단한 안내 페이지. link를 주면 { href, label } 버튼을 함께 보여 준다.
 * link.external이면 버튼 위에 주소 전체를 보여 주고, 어느 사이트인지 알아보도록 호스트를 굵게 쓴다.
 */
function sendPage(req, res, status, lang, title, message, link = null) {
  const external = link?.external ? new URL(link.href) : null;
  const address = external
    ? `\n  <p class="address" dir="ltr">${escapeHtml(`${external.protocol}//`)}<b>${escapeHtml(external.host)}</b>${escapeHtml(external.href.slice(external.origin.length))}</p>`
    : '';
  const rel = external ? ' rel="nofollow noreferrer"' : '';
  const button = link ? `\n  <a class="button" href="${escapeHtml(link.href)}"${rel}>${escapeHtml(link.label)}</a>` : '';
  const body = `<!doctype html>
<html lang="${lang}" dir="${direction(lang)}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f4f6fa; color: #12151b;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Malgun Gothic", sans-serif; }
  main { padding: 24px; max-width: 34em; text-align: center; }
  :lang(ko) main { word-break: keep-all; }
  .code { font: 600 13px ui-monospace, Consolas, monospace; letter-spacing: .12em; color: #1277ff; }
  h1 { margin: 12px 0 8px; font-size: 24px; }
  p { margin: 0; color: #626a78; line-height: 1.6; }
  .address { margin-top: 20px; padding: 12px 16px; max-height: 40vh; overflow: auto; border-radius: 12px; background: #e6eaf1;
    font: 14px/1.6 ui-monospace, Consolas, monospace; overflow-wrap: anywhere; text-align: left; }
  .address b { color: #12151b; }
  .button { display: inline-block; margin-top: 24px; padding: 10px 18px; border-radius: 12px; background: #1277ff;
    color: #fff; font-weight: 600; text-decoration: none; }
  @media (prefers-color-scheme: dark) { body { background: #0f1216; color: #e9edf3; } p { color: #939baa; } .code { color: #5aa0ff; }
    .button { background: #5aa0ff; color: #06172f; } .address { background: #1d232c; } .address b { color: #e9edf3; } }
</style>
<main>
  <div class="code">${external ? 'finder' : status}</div>
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(message)}</p>${address}${button}
</main>
</html>
`;
  res.writeHead(status, {
    ...GUARD_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Content-Language': lang,
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    'Cache-Control': 'no-store',
    Vary: 'Accept-Language, Cookie',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new HttpError(413, 'err.bodyTooLarge');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* 아래에서 처리 */ }
  throw new HttpError(400, 'err.badJson');
}

function bearerToken(req) {
  return /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1] ?? null;
}

function createApp(config, { docker = null } = {}) {
  let store = null;
  const apps = config.apps
    ? new AppRuntime(config, docker ?? new Docker(config.apps.socketPath), { sourceDir: (site) => store.siteRoot(site) })
    : null;
  // 사이트와 짧은 URL은 같은 주소 공간(도메인/이름)을 쓰므로, 새 이름을 정할 때 서로 피한다.
  const links = new Links(config, { isTaken: (name) => store.hasName(name) });
  store = new Store(config, { apps, isTaken: (name) => links.links.has(name) });
  const auth = new Auth(config);
  const recentDeploys = new Map(); // IP → 최근 배포 시각들

  const siteUrl = (name) => `${config.baseUrl.origin}/${name}/`;

  const publicSite = (site) => ({
    name: site.name,
    url: siteUrl(site.name),
    createdAt: site.createdAt,
    updatedAt: site.updatedAt,
    expiresAt: site.expiresAt,
    files: site.files,
    bytes: site.bytes,
    hasIndex: site.hasIndex,
    home: site.home ?? null, // index.html 대신 첫 화면으로 쓰는 파일
    claimed: Boolean(site.owner), // 계정에 연결된 사이트인지
    kind: site.kind ?? 'static', // 'static' | 'app'(서버에서 실행되는 앱)
    access: accessOf(site), // 'public' | 'domain' | 'private'
  });

  const publicLink = (link) => ({
    code: link.code,
    url: `${config.baseUrl.origin}/${link.code}`,
    target: link.target,
    createdAt: link.createdAt,
    expiresAt: link.expiresAt,
  });

  function checkRateLimit(req) {
    if (!config.deploysPerHour) return;
    const forwarded = config.trustProxy && req.headers['x-forwarded-for'];
    const ip = forwarded ? forwarded.split(',')[0].trim() : req.socket.remoteAddress;
    const cutoff = Date.now() - 3600 * 1000;
    const recent = (recentDeploys.get(ip) || []).filter((time) => time > cutoff);
    if (recent.length >= config.deploysPerHour) throw new HttpError(429, 'err.rateLimit');
    recent.push(Date.now());
    recentDeploys.set(ip, recent);
  }

  /** 관리 권한(사이트 토큰 또는 소유 계정 로그인)이 확인된 사이트를 돌려준다. */
  function ownedSite(req, name) {
    const site = store.getSite(name);
    if (!site) throw new HttpError(404, 'err.siteGone');
    const token = bearerToken(req);
    const user = auth.apiUser(req);
    if (token && store.verifyToken(site, token)) return site;
    if (user && site.owner === user.sub) return site;
    if (!token && !user) throw new HttpError(401, 'err.needAuth');
    throw new HttpError(403, token ? 'err.badToken' : 'err.forbidden');
  }

  // SITE_ACCESS=domain이면 서버 전체에서 전체 공개를 막고, 사이트는 기본으로 도메인 제한이 된다.
  const restricted = () => config.siteAccess === 'domain';
  // 접근 제한 모드에서는 사이트마다 소유 계정이 있어야 하므로 배포에도 로그인이 필요하다.
  const loginRequired = () => Boolean(config.requireLogin) || restricted();

  /** 새 사이트를 만들 수 있는지 확인하고, 로그인한 사용자가 있으면 돌려준다. */
  function creator(req) {
    const user = auth.apiUser(req);
    if (loginRequired() && !user) throw new HttpError(401, 'err.loginToDeploy');
    return user;
  }

  /** 사이트를 올린 계정의 도메인. 이 기능 이전에 등록된 사이트는 이메일 주소에서 구한다. */
  function ownerDomain(site) {
    if (site.ownerDomain !== undefined) return site.ownerDomain;
    return site.ownerEmail ? site.ownerEmail.split('@').pop().toLowerCase() : null;
  }

  /** 이 서버에서 고를 수 있는 공개 범위. 도메인 제한·비공개는 Google 로그인이 있어야 한다. */
  function accessOptions() {
    if (!auth.enabled) return ['public'];
    return restricted() ? ['domain', 'private'] : ['public', 'domain', 'private'];
  }

  /**
   * 사이트의 실제 공개 범위. 따로 정하지 않은 사이트는 서버 기본값을 따르고,
   * 서버가 전체 공개를 막아 두었으면(SITE_ACCESS=domain) 전체 공개로 정한 사이트도 도메인 제한이 된다.
   */
  function accessOf(site) {
    const access = ACCESS_LEVELS.has(site.access) ? site.access : restricted() ? 'domain' : 'public';
    return access === 'public' && restricted() ? 'domain' : access;
  }

  /**
   * 새로 정하려는 공개 범위를 확인한다. 값이 없으면 null(서버 기본값).
   * hasOwner: 계정에 연결된 사이트인지. 도메인 제한·비공개는 소유 계정을 기준으로 판단하므로 꼭 필요하다.
   */
  function checkAccess(access, hasOwner) {
    if (access === undefined || access === null || access === '') return null;
    if (!ACCESS_LEVELS.has(access)) throw new HttpError(400, 'err.badAccess');
    if (access === 'public' && restricted()) throw new HttpError(400, 'err.accessPublicOff');
    if (access !== 'public' && (!auth.enabled || !hasOwner)) throw new HttpError(400, 'err.accessNeedsAccount');
    return access;
  }

  /** who({ sub, domain })가 공개 범위가 access인 사이트를 볼 수 있는지. */
  function canView(site, who, access) {
    if (!site.owner) return false;
    if (who.sub === site.owner) return true;
    if (access === 'private') return false;
    const domain = ownerDomain(site);
    return Boolean(domain) && who.domain === domain;
  }

  /** 브라우저가 다른 출처에서 보낸 변경 요청을 거부한다. */
  function assertSameOrigin(req) {
    if (req.method === 'GET' || req.method === 'HEAD') return;
    const fetchSite = req.headers['sec-fetch-site'];
    let allowed = fetchSite === undefined || fetchSite === 'same-origin' || fetchSite === 'none';
    if (allowed && req.headers.origin !== undefined) {
      try {
        allowed = new URL(req.headers.origin).host === req.headers.host;
      } catch {
        allowed = false; // "null" 등
      }
    }
    if (!allowed) throw new HttpError(403, 'err.crossOrigin');
  }

  function openDeploy(id) {
    const deploy = store.getDeploy(id);
    if (!deploy) throw new HttpError(404, 'err.deployGone');
    return deploy;
  }

  async function publishResponse(res, deploy) {
    const { site, token } = await store.publish(deploy);
    sendJson(res, deploy.siteName ? 200 : 201, { ...publicSite(site), ...(token ? { token } : {}) });
  }

  /** ZIP 하나로 생성/업데이트를 한 번에 끝낸다(curl용). 새 사이트는 ?access=로 공개 범위를 정할 수 있다. */
  async function deployZip(req, res, siteName, query) {
    const owner = siteName ? null : creator(req);
    const access = siteName ? null : checkAccess(query.get('access'), Boolean(owner));
    checkRateLimit(req);
    const deploy = await store.createDeploy({ siteName, owner, access, requester: auth.apiUser(req) });
    try {
      await store.putZip(deploy, req);
      await publishResponse(res, deploy);
    } catch (err) {
      await store.discardDeploy(deploy);
      throw err;
    }
  }

  async function handleApi(req, res, pathname, query) {
    const { method } = req;
    assertSameOrigin(req);

    if (pathname === '/api/config' && method === 'GET') {
      return sendJson(res, 200, {
        maxBytes: config.maxBytes,
        maxFiles: config.maxFiles,
        ttlHours: config.ttlMs / 3600 / 1000,
        googleLogin: auth.enabled,
        loginRequired: loginRequired(),
        siteAccess: restricted() ? 'domain' : 'public',
        apps: Boolean(apps),
        accessOptions: accessOptions(),
      });
    }

    // 업로드 화면이 같은 출처 안에서 자기 자신을 다시 열기 직전에 부른다(renderHome 참고).
    if (pathname === '/api/page-handoff' && method === 'POST') {
      if (!auth.apiUser(req)) throw new HttpError(401, 'err.needAuth');
      const { nonce, cookie } = auth.issueHandoff(req);
      res.setHeader('Set-Cookie', [cookie]);
      return sendJson(res, 200, { handoff: nonce });
    }

    if (pathname === '/api/me' && method === 'GET') {
      const user = auth.apiUser(req);
      return sendJson(res, 200, { user: user ? { email: user.email, name: user.name } : null });
    }

    if (pathname === '/api/deploys' && method === 'POST') {
      const body = await readJson(req);
      const site = body.site ? ownedSite(req, body.site) : null;
      const owner = site ? null : creator(req);
      // 공개 범위는 새 사이트를 만들 때만 정한다. 업데이트는 원래 범위를 그대로 둔다.
      const access = site ? null : checkAccess(body.access, Boolean(owner));
      checkRateLimit(req);
      const deploy = await store.createDeploy({ siteName: site?.name ?? null, owner, access, requester: auth.apiUser(req) });
      return sendJson(res, 201, { id: deploy.id });
    }

    let match = /^\/api\/deploys\/([a-f0-9]{32})(\/files|\/zip|\/publish)?$/.exec(pathname);
    if (match) {
      const [, id, action] = match;
      if (action === '/files' && method === 'PUT') {
        const deploy = openDeploy(id);
        const segments = toSegments(query.get('path') ?? '', { backslashIsSeparator: true });
        if (!segments || segments.length === 0) {
          throw new HttpError(400, 'err.badPath', { path: query.get('path') ?? '' });
        }
        if (isIgnored(segments)) {
          req.resume();
          return sendJson(res, 200, { skipped: true });
        }
        const length = req.headers['content-length'];
        await store.putFile(deploy, segments, req, length === undefined ? NaN : Number(length));
        return sendJson(res, 200, { path: segments.join('/') });
      }
      if (action === '/zip' && method === 'PUT') {
        const deploy = openDeploy(id);
        await store.putZip(deploy, req);
        return sendJson(res, 200, { files: deploy.files.size, bytes: deploy.bytes });
      }
      if (action === '/publish' && method === 'POST') {
        return publishResponse(res, openDeploy(id));
      }
      if (!action && method === 'DELETE') {
        const deploy = store.getDeploy(id);
        if (deploy) await store.discardDeploy(deploy);
        res.writeHead(204);
        return res.end();
      }
    }

    if (pathname === '/api/sites' && method === 'POST') {
      return deployZip(req, res, null, query);
    }

    if (pathname === '/api/sites' && method === 'GET') {
      const user = auth.apiUser(req);
      if (!user) throw new HttpError(401, 'err.loginRequired');
      return sendJson(res, 200, { sites: store.sitesOwnedBy(user.sub).map(publicSite) });
    }

    // 로그인 없이 만든 사이트를 계정에 연결한다. 사이트 토큰과 로그인이 모두 필요하고, 연결하면 토큰은 폐기된다.
    match = /^\/api\/sites\/([^/]+)\/claim$/.exec(pathname);
    if (match && method === 'POST') {
      const user = auth.apiUser(req);
      if (!user) throw new HttpError(401, 'err.loginRequired');
      if (!bearerToken(req)) throw new HttpError(401, 'err.tokenRequired');
      const site = ownedSite(req, match[1]);
      return sendJson(res, 200, publicSite(await store.claimSite(site.name, user)));
    }

    // 앱 컨테이너의 최근 로그.
    match = /^\/api\/sites\/([^/]+)\/logs$/.exec(pathname);
    if (match && method === 'GET') {
      const site = ownedSite(req, match[1]);
      if (site.kind !== 'app' || !apps) throw new HttpError(404, 'err.notApp');
      const lines = Math.min(Math.max(Number(query.get('lines')) || 200, 1), 5000);
      return sendJson(res, 200, { logs: await apps.logs(site, lines) });
    }

    match = /^\/api\/sites\/([^/]+)$/.exec(pathname);
    if (match) {
      if (method === 'GET') return sendJson(res, 200, publicSite(ownedSite(req, match[1])));
      if (method === 'PUT') return deployZip(req, res, ownedSite(req, match[1]).name, query);
      // 공개 범위 바꾸기: { "access": "public" | "domain" | "private" }
      if (method === 'PATCH') {
        const site = ownedSite(req, match[1]);
        const body = await readJson(req);
        const access = checkAccess(body.access, Boolean(site.owner));
        if (!access) throw new HttpError(400, 'err.badAccess');
        return sendJson(res, 200, publicSite(await store.setAccess(site.name, access)));
      }
      if (method === 'DELETE') {
        await store.deleteSite(ownedSite(req, match[1]).name);
        res.writeHead(204);
        return res.end();
      }
    }

    // 짧은 URL. 다른 곳으로 보내는 주소는 악용하기 쉬우므로 로그인한 계정으로만 만들 수 있다.
    match = /^\/api\/links(?:\/([^/]+))?$/.exec(pathname);
    if (match) {
      const user = auth.apiUser(req);
      if (!user) throw new HttpError(401, 'err.loginRequired');
      const [, code] = match;
      if (!code && method === 'GET') {
        return sendJson(res, 200, { links: links.ownedBy(user.sub).map(publicLink) });
      }
      if (!code && method === 'POST') {
        const body = await readJson(req);
        links.check(body.url, user); // 만들 수 없는 요청은 배포 횟수를 쓰지 않는다
        checkRateLimit(req);
        return sendJson(res, 201, publicLink(await links.create(body.url, user)));
      }
      if (code && method === 'DELETE') {
        if (links.get(code)?.owner !== user.sub) throw new HttpError(404, 'err.linkGone');
        await links.delete(code);
        res.writeHead(204);
        return res.end();
      }
    }

    throw new HttpError(404, 'err.noApi');
  }

  /**
   * 공개 범위에 따라 방문자를 들여보낸다. 볼 수 있으면 { access, viewer }, 아니면 로그인 화면이나
   * 안내로 응답을 끝내고 null. item은 사이트나 짧은 URL, path는 로그인 후 돌아올 경로.
   */
  function admit(req, res, item, path, lang, t) {
    const access = accessOf(item);
    if (access === 'public') return { access, viewer: null };
    // 로그인 설정을 나중에 끈 서버: 누구인지 확인할 방법이 없으므로 아무도 볼 수 없다.
    if (!auth.enabled) {
      sendPage(req, res, 403, lang, t('page.denied.title'), t('page.loginOff.body'));
      return null;
    }
    const user = auth.user(req);
    if (user && canView(item, user, access)) return { access, viewer: user };

    // 이미지·스크립트 같은 하위 요청은 로그인 화면으로 보내 봐야 의미가 없다.
    const dest = req.headers['sec-fetch-dest'];
    if (dest && dest !== 'document') {
      res.writeHead(401, { 'Cache-Control': 'no-store' });
      res.end();
      return null;
    }
    const here = safeNext(path);
    if (!user) {
      const { location, cookie } = auth.begin(here, lang);
      redirect(res, location, [cookie]);
      return null;
    }
    const domain = ownerDomain(item);
    const reason = !item.owner
      ? t('page.denied.unowned')
      : domain && access === 'domain'
        ? t('page.denied.domain', { domain, email: user.email })
        : t('page.denied.ownerOnly', { email: user.email });
    sendPage(req, res, 403, lang, t('page.denied.title'), reason, {
      href: `/auth/google?return=${encodeURIComponent(here)}`,
      label: t('page.denied.switch'),
    });
    return null;
  }

  /**
   * 짧은 URL. 짧은 주소만 봐서는 어디로 가는지 알 수 없으므로(피싱) 바로 보내지 않고,
   * 목적지를 보여 준 뒤 방문자가 버튼을 눌러야 이동한다.
   */
  function followLink(req, res, link, lang, t) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      return res.end();
    }
    if (!admit(req, res, link, `/${link.code}`, lang, t)) return undefined;
    res.setHeader('X-Robots-Tag', 'noindex');
    return sendPage(req, res, 200, lang, t('page.link.title'), t('page.link.body'), {
      href: link.target,
      label: t('page.link.continue'),
      external: true,
    });
  }

  /** 사이트 파일을 서빙한다. rest는 사이트 이름 뒤의 경로("/css/a.css"), 없으면 undefined. */
  async function serveSite(req, res, site, rest, search, query, lang, t) {
    const isApp = site.kind === 'app';
    const readOnly = req.method === 'GET' || req.method === 'HEAD';
    if (!isApp && !readOnly) {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      return res.end();
    }
    const base = `/${site.name}`;
    if (rest === undefined && isApp && !readOnly) rest = '/';
    if (rest === undefined) {
      // 상대 경로 리소스가 사이트 폴더 기준으로 풀리도록 슬래시를 붙인다.
      res.writeHead(301, { Location: `${base}/${search}` });
      return res.end();
    }

    const gate = admit(req, res, site, base + rest + search, lang, t);
    if (!gate) return;
    const { viewer } = gate;
    const headers = gate.access === 'public' ? SITE_HEADERS : PRIVATE_SITE_HEADERS;

    if (isApp) return proxyApp(req, res, site, rest + search, viewer, lang, t);
    // 마크다운 파일은 브라우저로 열면 HTML 문서로 렌더링하고, 스크립트가 읽어 갈 때는 원문을 준다.
    const send = async ({ file, stat }, status = 200) => {
      if (!isMarkdown(file)) return sendFile(req, res, file, stat, { status, headers });
      const mdHeaders = { ...headers, Vary: 'Sec-Fetch-Dest, Accept' };
      const labels = { rendered: t('page.md.rendered'), source: t('page.md.source'), raw: t('page.md.raw') };
      const rendered = { status, headers: { ...mdHeaders, Vary: 'Sec-Fetch-Dest, Accept, Accept-Language, Cookie' }, labels, lang };
      if (wantsRendered(req, query) && await sendMarkdown(req, res, file, stat, rendered)) return;
      return sendFile(req, res, file, stat, { status, headers: mdHeaders });
    };

    const root = store.siteRoot(site);
    // index.html이 없는 사이트: 하나뿐인 HTML 파일이나 README.md 등을 첫 화면으로 보여 준다.
    if (site.home && /^\/+$/.test(rest)) {
      const home = await resolveFile(root, `/${encodeURIComponent(site.home)}`);
      if (home?.file) return send(home);
    }

    const found = await resolveFile(root, rest, { markdown: true });
    if (found?.redirect) {
      res.writeHead(301, { Location: base + found.redirect + search });
      return res.end();
    }
    if (found) return send(found);

    const custom = await resolveFile(root, '/404.html');
    if (custom?.file) return send(custom, 404);
    return sendPage(req, res, 404, lang, t('page.notFound.title'), t('page.notFound.site'));
  }

  const proxyOptions = (site, viewer) => ({
    prefix: `/${site.name}`,
    cookieNames: FINDER_COOKIES,
    trustProxy: config.trustProxy,
    protocol: config.baseUrl.protocol.replace(/:$/, ''),
    // 도메인 제한·비공개 사이트에서만, finder가 확인한 방문자 이메일을 앱에 알려 준다.
    userEmail: viewer?.email ?? null,
    // 로그인한 사람만 볼 수 있는 앱의 응답은 공유 캐시에 남지 않게 한다.
    privateCache: Boolean(viewer),
  });

  /** 앱 사이트 요청을 컨테이너로 넘긴다. 멈춰 있으면 깨운다. */
  async function proxyApp(req, res, site, target, viewer, lang, t) {
    const down = (status) => sendPage(req, res, status, lang, t('page.appDown.title'), t('page.appDown.body'));
    if (!apps) return down(503);
    let lease;
    try {
      lease = await apps.acquire(site);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      if (err.detail) console.error(`앱 시작 실패 (${site.name}): ${t(err.key, err.params)}\n${err.detail}`);
      return down(503);
    }
    try {
      await proxyRequest(req, res, {
        address: lease.address,
        path: target,
        ...proxyOptions(site, viewer),
        onUnreachable: () => {
          lease.fail();
          down(502);
        },
      });
    } finally {
      lease.release();
    }
  }

  /** WebSocket 등 Upgrade 요청. 앱 사이트로만 넘긴다. */
  async function routeUpgrade(req, socket, head) {
    const reject = (status, text) => socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    const queryStart = req.url.indexOf('?');
    const pathname = queryStart === -1 ? req.url : req.url.slice(0, queryStart);
    const search = queryStart === -1 ? '' : req.url.slice(queryStart);
    const match = /^\/([a-z0-9][a-z0-9-]*)(\/.*)?$/.exec(pathname);
    const site = match && !RESERVED.has(match[1]) ? store.getSite(match[1]) : null;
    if (!site || site.kind !== 'app' || !apps) return reject(404, 'Not Found');

    let viewer = null;
    const access = accessOf(site);
    if (access !== 'public') {
      viewer = auth.enabled ? auth.user(req) : null;
      if (!viewer || !canView(site, viewer, access)) return reject(401, 'Unauthorized');
    }
    let lease;
    try {
      lease = await apps.acquire(site);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      return reject(503, 'Service Unavailable');
    }
    try {
      await proxyUpgrade(req, socket, head, {
        address: lease.address,
        path: (match[2] ?? '/') + search,
        ...proxyOptions(site, viewer),
      });
    } finally {
      lease.release();
    }
  }

  async function handleAuth(req, res, pathname, query, lang, t) {
    if (!auth.enabled) {
      return sendPage(req, res, 404, lang, t('page.loginOff.title'), t('page.loginOff.body'));
    }
    if (pathname === '/auth/google' && req.method === 'GET') {
      const wanted = safeNext(query.get('return'));
      const { location, cookie } = auth.begin(wanted === '/' ? null : wanted, lang);
      return redirect(res, location, [cookie]);
    }
    if (pathname === '/auth/google/callback' && req.method === 'GET') {
      try {
        const { cookies, returnTo } = await auth.finish(req, query);
        return redirect(res, safeNext(returnTo), cookies);
      } catch (err) {
        if (!(err instanceof LoginError)) throw err;
        if (err.code === 'exchange') console.error(`로그인 실패: ${err.message}`);
        return redirect(res, `/?login_error=${err.code}`, [auth.clearLoginCookie()]);
      }
    }
    if (pathname === '/auth/logout' && req.method === 'POST') {
      assertSameOrigin(req);
      // 사이트의 스크립트가 방문자를 로그아웃시키지 못하도록 페이지 토큰을 확인한다.
      if (auth.user(req) && !auth.apiUser(req)) throw new HttpError(403, 'err.crossOrigin');
      res.writeHead(204, { 'Set-Cookie': [auth.clearSessionCookie()], 'Cache-Control': 'no-store' });
      return res.end();
    }
    return sendPage(req, res, 404, lang, t('page.notFound.title'), t('page.notFound.app'));
  }

  /**
   * 업로드 화면. 고른 언어의 문구를 채워서 내려보낸다.
   *
   * 이 응답에는 로그인한 사람의 페이지 토큰이 들어 있으므로, 문서로 여는 경우
   * (Sec-Fetch-Dest: document)에만 토큰을 싣고 스크립트의 fetch에는 응답하지 않는다.
   * 또 같은 출처에서 시작된 탐색(Sec-Fetch-Site: same-origin)에는 토큰을 싣지 않는다.
   * 업로드된 사이트의 스크립트가 window.open('/')이나 링크로 연 창에서 토큰을 읽어 가지
   * 못하게 하기 위해서다. 주소창·북마크(none)나 Google 로그인에서 돌아오는 경우(cross-site)에는
   * 싣고, 업로드 화면이 스스로 다시 여는 경우는 일회용 handoff 값(/api/page-handoff)으로 허용한다.
   */
  async function renderHome(req, res, lang) {
    const dest = req.headers['sec-fetch-dest'];
    if (dest !== undefined && dest !== 'document') throw new HttpError(403, 'err.crossOrigin');
    const fetchSite = req.headers['sec-fetch-site'];
    const given = new URL(req.url, 'http://x').searchParams.get('h');
    const handoff = auth.enabled && fetchSite === 'same-origin' && auth.checkHandoff(req, given);
    const withToken = dest === 'document' && fetchSite !== undefined && (fetchSite !== 'same-origin' || handoff);

    const messages = messagesFor(lang);
    const boot = {
      lang,
      // 안내 페이지 문구(page.*)는 서버에서만 쓴다.
      messages: Object.fromEntries(Object.entries(messages).filter(([key]) => !key.startsWith('page.'))),
      pageToken: withToken ? auth.pageToken(req) : '',
    };
    const languageOptions = languageMenu(browserLanguage(req))
      .map(({ code, name }) => `<option value="${code}"${code === lang ? ' selected' : ''}>${escapeHtml(name)}</option>`)
      .join('');

    const template = await fsp.readFile(HOME_FILE, 'utf8');
    const body = template.replace(/\{\{(@?[A-Za-z0-9.]+)\}\}/g, (placeholder, key) => {
      if (key === '@lang') return lang;
      if (key === '@dir') return direction(lang);
      if (key === '@languages') return languageOptions;
      if (key === '@axylUrl') return axylUrl(lang);
      if (key === '@tabsHidden') return auth.enabled ? '' : ' hidden';
      if (key === '@boot') return JSON.stringify(boot).replace(/</g, '\\u003c');
      return key in messages ? escapeHtml(messages[key]) : placeholder;
    });

    res.writeHead(200, {
      ...APP_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Content-Language': lang,
      'Cache-Control': 'no-store',
      Vary: 'Accept-Language, Cookie, Sec-Fetch-Dest, Sec-Fetch-Site',
      // handoff 값은 한 번만 쓴다. 값이 맞지 않는 요청(사이트가 연 창 등)으로는 지우지 않는다.
      ...(handoff ? { 'Set-Cookie': [auth.clearHandoffCookie()] } : {}),
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  async function serveApp(req, res, pathname, lang, t, looksLikeSite) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      return res.end();
    }
    const found = await resolveFile(PUBLIC_DIR, pathname);
    if (found?.file === HOME_FILE) return renderHome(req, res, lang);
    if (found?.file) return sendFile(req, res, found.file, found.stat, { headers: APP_HEADERS });
    if (looksLikeSite) return sendPage(req, res, 404, lang, t('page.siteNotFound.title'), t('page.siteNotFound.body'));
    return sendPage(req, res, 404, lang, t('page.notFound.title'), t('page.notFound.app'));
  }

  async function route(req, res) {
    if (!req.url.startsWith('/')) throw new HttpError(400, 'err.badRequest');
    // 서비스 워커는 응답 헤더(COOP 등)를 마음대로 붙일 수 있어, 같은 출처의 업로드 화면을
    // 지키는 장치를 우회할 수 있다. 그래서 어느 경로에서도 서비스 워커를 등록하지 못하게 한다.
    if (req.headers['service-worker'] === 'script') return sendServiceWorkerKiller(req, res);
    // new URL()로 파싱하면 "//evil.com/x"가 호스트로 해석되므로 직접 나눈다.
    const queryStart = req.url.indexOf('?');
    const pathname = queryStart === -1 ? req.url : req.url.slice(0, queryStart);
    const search = queryStart === -1 ? '' : req.url.slice(queryStart);
    const query = new URLSearchParams(search);
    const lang = pickLanguage(req, query);
    const t = (key, params) => translate(lang, key, params);

    if (pathname.startsWith('/api/')) return handleApi(req, res, pathname, query);
    if (pathname.startsWith('/auth/')) return handleAuth(req, res, pathname, query, lang, t);

    // 첫 경로 조각이 사이트 이름이면 그 사이트로 보낸다: /sunny-otter-42/css/style.css
    const match = /^\/([a-z0-9][a-z0-9-]*)(\/.*)?$/.exec(pathname);
    const name = match && !RESERVED.has(match[1]) ? match[1] : null;
    const site = name ? store.getSite(name) : null;
    if (site) return serveSite(req, res, site, match[2], search, query, lang, t);
    // 짧은 URL: /sunny-otter-42 (뒤에 다른 경로가 붙으면 짧은 URL로 보지 않는다)
    const link = name && /^\/?$/.test(match[2] ?? '') ? links.get(name) : null;
    if (link) return followLink(req, res, link, lang, t);
    return serveApp(req, res, pathname, lang, t, Boolean(name));
  }

  function fail(req, res, err) {
    if (ABORT_CODES.has(err.code)) {
      res.destroy();
      return;
    }
    let status = 500;
    let key = 'err.server';
    let params = {};
    if (err instanceof HttpError) {
      ({ status, key, params } = err);
    } else if (BAD_PATH_CODES.has(err.code)) {
      status = 400;
      key = 'err.pathConflict';
    } else if (err.code === 'ENOSPC') {
      status = 507;
      key = 'err.noSpace';
    } else {
      console.error(err);
    }
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (!req.complete) {
      // 업로드 도중 거절하는 경우: 연결을 바로 닫으면 클라이언트가 응답 대신 연결 끊김(RST)을
      // 보게 되므로, 연결은 유지한 채 남은 본문을 흘려보낸다. 끝없이 보내는 경우만 끊는다.
      req.resume();
      res.on('finish', () => setTimeout(() => {
        if (!req.complete) req.destroy();
      }, 30 * 1000).unref());
    }
    // error는 요청한 사람의 언어로 쓴 안내문, code는 언어와 무관한 식별자.
    // log는 앱 빌드·시작이 실패했을 때의 로그(번역하지 않는다).
    const detail = err instanceof HttpError && err.detail ? { log: err.detail } : {};
    sendJson(res, status, { error: translate(pickLanguage(req), key, params), code: key, ...detail });
  }

  const handler = (req, res) => {
    route(req, res).catch((err) => fail(req, res, err));
  };
  handler.upgrade = (req, socket, head) => {
    socket.on('error', () => {});
    routeUpgrade(req, socket, head).catch((err) => {
      console.error(err);
      socket.destroy();
    });
  };

  return { store, links, auth, apps, handler };
}

function listen(handler, port, host) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    if (handler.upgrade) server.on('upgrade', handler.upgrade);
    // 느린 회선에서 큰 사이트를 올릴 수 있도록 기본 5분 제한을 늘린다.
    server.requestTimeout = 30 * 60 * 1000;
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

async function main() {
  // 프로젝트 폴더에 .env가 있으면 읽는다(이미 설정된 환경 변수가 우선).
  const envFile = path.join(__dirname, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

  const config = loadConfig();
  const { store, links, auth, handler } = createApp(config);
  await store.init();
  await links.init();
  setInterval(() => {
    store.sweep().catch((err) => console.error(err));
    links.sweep().catch((err) => console.error(err));
  }, 60 * 1000).unref();

  if (config.host) {
    await listen(handler, config.port, config.host);
  } else {
    await listen(handler, config.port, '127.0.0.1');
    // 브라우저가 localhost를 ::1로 먼저 시도하는 경우를 위해. IPv6가 없으면 건너뛴다.
    await listen(handler, config.port, '::1').catch(() => {});
  }

  const ttlHours = config.ttlMs / 3600 / 1000;
  const ttlText = ttlHours % (365 * 24) === 0 ? `${ttlHours / 365 / 24}년` : `${ttlHours}시간`;
  console.log(`finder 실행 중`);
  console.log(`  업로드 화면   ${config.baseUrl.origin}`);
  console.log(`  사이트 주소   ${config.baseUrl.origin}/<이름>/`);
  console.log(`  저장 위치     ${config.dataDir}`);
  console.log(`  보관 기간     ${config.ttlMs > 0 ? ttlText : '무제한'}`);
  console.log(`  사이트 한도   ${Math.floor(config.maxBytes / 1024 / 1024)}MB · 파일 ${config.maxFiles}개`);
  console.log(`  접속 범위     ${config.host ? config.host : '이 컴퓨터에서만 (다른 기기에 공개하려면 HOST=0.0.0.0)'}`);
  if (auth.enabled) {
    const domains = config.google.allowedDomains;
    const mode = config.requireLogin || config.siteAccess === 'domain' ? '배포하려면 필수' : '선택';
    console.log(`  로그인        Google${config.axyl ? ' · Hive Axyl' : ''} (${mode})${domains.length ? ` · 허용 도메인: ${domains.join(', ')}` : ''}`);
    console.log(`  리디렉션 URI  ${auth.redirectUri}  (Google Cloud 콘솔에 등록)`);
    console.log(`  사이트 열람   ${config.siteAccess === 'domain'
      ? '사이트별 도메인 제한·비공개 (전체 공개는 막힘)'
      : '사이트별 전체 공개·도메인 제한·비공개 (기본: 전체 공개)'}`);
  } else {
    console.log('  로그인        사용 안 함 (.env에 GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET을 넣으면 켜짐)');
  }
  if (config.apps) {
    const { memoryMb, cpus, idleMs, network } = config.apps;
    console.log(`  앱 실행       Docker · 메모리 ${memoryMb}MB · CPU ${cpus} · ${idleMs ? `${idleMs / 60000}분 동안 요청이 없으면 정지` : '항상 실행'}${network ? ` · 네트워크 ${network}` : ''}`);
  } else {
    console.log('  앱 실행       사용 안 함 (APPS=1이면 Node.js 앱을 Docker로 실행)');
  }
  console.log(`  지원 언어     ${LANGUAGES.length}개`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.code === 'EADDRINUSE' ? `포트가 이미 사용 중입니다: ${err.port}` : err);
    process.exit(1);
  });
}

module.exports = { createApp, FINDER_COOKIES };
