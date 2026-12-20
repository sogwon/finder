'use strict';

const http = require('node:http');
const net = require('node:net');

// 한 구간에서만 의미가 있어 그대로 넘기면 안 되는 헤더.
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

/** "a=1; b=2"에서 names에 든 쿠키를 뺀다. 남는 게 없으면 null. */
function stripCookies(header, names) {
  if (!header) return null;
  const kept = header.split(';').map((part) => part.trim()).filter((part) => {
    const eq = part.indexOf('=');
    return part && !names.has((eq === -1 ? part : part.slice(0, eq)).trim());
  });
  return kept.length ? kept.join('; ') : null;
}

/**
 * 앱으로 보낼 요청 헤더.
 *   - finder의 로그인 쿠키는 빼서 앱 코드가 방문자의 finder 세션을 가로채지 못하게 한다.
 *   - X-Forwarded-*로 원래 주소를, X-Forwarded-Prefix로 앱이 붙은 경로(/이름)를 알려 준다.
 *   - X-Finder-User-Email은 finder가 확인한 로그인 사용자일 때만 붙인다(클라이언트가 보낸 값은 버린다).
 */
function forwardHeaders(req, { prefix, cookieNames, trustProxy, protocol, userEmail, upgrade = false }) {
  const headers = {};
  const connectionTokens = new Set(
    String(req.headers.connection || '').split(',').map((token) => token.trim().toLowerCase()).filter(Boolean),
  );
  for (const [name, value] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.has(name) || connectionTokens.has(name)) continue;
    // CGI·WSGI 계열 서버는 '_'와 '-'를 같은 이름으로 보므로, X_Finder_User_Email 같은
    // 밑줄 헤더로 finder가 붙이는 헤더를 위조할 수 있다. 밑줄이 든 헤더는 넘기지 않는다(nginx 기본 동작).
    if (name.includes('_') || name.startsWith('x-finder-')) continue;
    headers[name] = value;
  }
  const cookie = stripCookies(req.headers.cookie, cookieNames);
  if (cookie) headers.cookie = cookie;
  else delete headers.cookie;

  const remote = req.socket.remoteAddress ?? '';
  const previous = trustProxy ? req.headers['x-forwarded-for'] : null;
  headers['x-forwarded-for'] = previous ? `${previous}, ${remote}` : remote;
  headers['x-forwarded-proto'] = (trustProxy && req.headers['x-forwarded-proto']) || protocol;
  headers['x-forwarded-host'] = (trustProxy && req.headers['x-forwarded-host']) || req.headers.host || '';
  headers['x-forwarded-prefix'] = prefix;
  if (userEmail) headers['x-finder-user-email'] = userEmail;
  if (upgrade) {
    headers.connection = 'Upgrade';
    headers.upgrade = req.headers.upgrade;
  }
  return headers;
}

/** 앱이 "/login"처럼 루트 기준으로 리다이렉트하면 앱 경로(/이름/login)로 고친다. */
function rewriteLocation(location, prefix) {
  if (typeof location !== 'string' || !location.startsWith('/') || location.startsWith('//')) return location;
  if (location === prefix || location.startsWith(`${prefix}/`) || location.startsWith(`${prefix}?`)) return location;
  return prefix + location;
}

/**
 * Service-Worker-Allowed 값이 앱 경로(prefix/) 안인지. scriptPath는 앱이 받은 경로(접두사 제외).
 * 이 헤더로 서비스 워커 범위를 앱 밖(/ 등)까지 넓히면 업로드 화면과 다른 사이트의 요청을
 * 가로챌 수 있으므로 앱 경로 안만 허용한다.
 */
function scopeWithinApp(value, prefix, scriptPath = '/') {
  if (typeof value !== 'string') return false;
  try {
    const base = new URL(`http://app.invalid${prefix}${scriptPath.startsWith('/') ? scriptPath : '/'}`);
    const scope = new URL(value, base);
    return scope.origin === base.origin && (scope.pathname === `${prefix}/` || scope.pathname.startsWith(`${prefix}/`));
  } catch {
    return false;
  }
}

/**
 * 로그인한 사람만 볼 수 있는 앱의 응답이 CDN 같은 공유 캐시에 남지 않게 한다.
 * 브라우저 캐시 지시(max-age 등)는 그대로 두고 public·s-maxage만 빼고 private를 붙인다.
 */
function privateCacheControl(value) {
  const directives = String(value || '').split(',').map((part) => part.trim()).filter(Boolean)
    .filter((part) => !/^(public|private|s-maxage\s*=.*|proxy-revalidate)$/i.test(part));
  if (!directives.some((part) => /^no-store$/i.test(part))) directives.unshift('private');
  if (!directives.some((part) => /^(max-age|no-cache|no-store)\b/i.test(part))) directives.push('no-cache');
  return directives.join(', ');
}

function appendVary(value, name) {
  const items = String(value || '').split(',').map((part) => part.trim()).filter(Boolean);
  if (items.includes('*') || items.some((part) => part.toLowerCase() === name.toLowerCase())) return items.join(', ');
  return [...items, name].join(', ');
}

function responseHeaders(res, { prefix, cookieNames, path: scriptPath, privateCache = false }) {
  const headers = {};
  for (const [name, value] of Object.entries(res.headers)) {
    if (HOP_BY_HOP.has(name)) continue;
    headers[name] = value;
  }
  if (headers['service-worker-allowed'] !== undefined && !scopeWithinApp(headers['service-worker-allowed'], prefix, scriptPath)) {
    delete headers['service-worker-allowed'];
  }
  // 앱이 도메인 전체의 쿠키·저장소를 지워(모두 로그아웃 등) 다른 사이트에 영향을 주지 못하게 한다.
  delete headers['clear-site-data'];
  // 앱 문서가 업로드 화면과 같은 COOP(same-origin)를 갖게 되면, 앱이 window.open('/')으로 연
  // 업로드 화면 창을 계속 손댈 수 있다. 앱 응답에서는 COOP를 빼서 그런 창과 항상 분리되게 한다.
  delete headers['cross-origin-opener-policy'];
  if (privateCache) {
    headers['cache-control'] = privateCacheControl(headers['cache-control']);
    headers.vary = appendVary(headers.vary, 'Cookie');
  }
  if (headers.location) headers.location = rewriteLocation(headers.location, prefix);
  if (headers['set-cookie']) {
    // 앱이 finder의 로그인 쿠키를 덮어쓰지 못하게 한다.
    const kept = headers['set-cookie'].filter((line) => !cookieNames.has(line.split('=')[0].trim()));
    if (kept.length) headers['set-cookie'] = kept;
    else delete headers['set-cookie'];
  }
  return headers;
}

function split(address) {
  const colon = address.lastIndexOf(':');
  return { host: address.slice(0, colon), port: Number(address.slice(colon + 1)) };
}

/**
 * HTTP 요청을 앱으로 넘긴다.
 * onUnreachable(err): 앱에 연결조차 못 했을 때(응답을 보내기 전) 불린다.
 */
function proxyRequest(req, res, { address, path, onUnreachable, ...options }) {
  return new Promise((resolve) => {
    const upstream = http.request({
      ...split(address),
      method: req.method,
      path,
      headers: forwardHeaders(req, options),
      agent: false,
    }, (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode, upstreamRes.statusMessage, responseHeaders(upstreamRes, { ...options, path }));
      upstreamRes.pipe(res);
      upstreamRes.on('error', () => res.destroy());
      res.on('close', () => {
        upstreamRes.destroy();
        resolve();
      });
    });
    upstream.on('error', (err) => {
      if (!res.headersSent) onUnreachable(err);
      else res.destroy();
      resolve();
    });
    req.on('aborted', () => upstream.destroy());
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
      resolve();
    });
    req.pipe(upstream);
  });
}

/** WebSocket 등 Upgrade 요청을 앱으로 이어 준다. 연결이 끝나면 resolve. */
function proxyUpgrade(req, socket, head, { address, path, ...options }) {
  return new Promise((resolve) => {
    const upstream = net.connect(split(address));
    const done = () => {
      socket.destroy();
      upstream.destroy();
      resolve();
    };
    upstream.on('connect', () => {
      const headers = forwardHeaders(req, { ...options, upgrade: true });
      const lines = [`${req.method} ${path} HTTP/1.1`];
      for (const [name, value] of Object.entries(headers)) {
        for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${item}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head?.length) upstream.write(head);

      // 응답 머리말에서 finder 쿠키를 덮어쓰는 Set-Cookie만 걸러 내고, 그 뒤로는 그대로 잇는다.
      let pending = Buffer.alloc(0);
      const onHead = (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        const end = pending.indexOf('\r\n\r\n');
        if (end === -1) {
          if (pending.length > 64 * 1024) done();
          return;
        }
        upstream.off('data', onHead);
        const kept = pending.subarray(0, end).toString('latin1').split('\r\n').filter((line) => {
          const match = /^set-cookie:\s*([^=;\s]+)/i.exec(line);
          return !match || !options.cookieNames.has(match[1]);
        });
        socket.write(Buffer.concat([Buffer.from(`${kept.join('\r\n')}\r\n\r\n`, 'latin1'), pending.subarray(end + 4)]));
        upstream.pipe(socket);
        socket.pipe(upstream);
      };
      upstream.on('data', onHead);
    });
    upstream.on('error', done);
    socket.on('error', done);
    upstream.on('close', done);
    socket.on('close', done);
  });
}

module.exports = {
  proxyRequest, proxyUpgrade, stripCookies, rewriteLocation, responseHeaders, forwardHeaders, scopeWithinApp, privateCacheControl,
};
