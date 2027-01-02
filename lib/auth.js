'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Axyl } = require('./axyl');

const SESSION_SECONDS = 30 * 24 * 3600;
const LOGIN_SECONDS = 10 * 60;
const DEVICE_SECONDS = 365 * 24 * 3600;
const ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

/** 로그인 실패. code는 화면에 보여 줄 안내를 고르는 데 쓴다. */
class LoginError extends Error {
  constructor(code, detail) {
    super(detail || code);
    this.name = 'LoginError';
    this.code = code;
  }
}

function parseCookies(header = '') {
  const cookies = {};
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq !== -1) cookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return cookies;
}

const base64url = (input) => Buffer.from(input).toString('base64url');

/**
 * 계정이 속한 도메인. Google Workspace 조직 계정은 hd 클레임으로 판단하고,
 * 개인 Gmail 계정은 gmail.com으로 본다. 그 밖의 개인 계정은 소속 도메인이 없다(null).
 */
function accountDomain(claims) {
  if (claims.hd) return String(claims.hd).toLowerCase();
  return String(claims.email || '').toLowerCase().endsWith('@gmail.com') ? 'gmail.com' : null;
}

/**
 * Google 로그인(OAuth 2.0 인가 코드 + PKCE)과 세션 쿠키.
 *
 * 세션은 서버에 저장하지 않고, 서명한 쿠키에 사용자 정보를 담는다.
 *
 * config.axyl이 있으면 인가 코드 교환과 로그인을 Hive Axyl이 처리한다(lib/axyl.js). 그래도 계정은
 * Google 계정(sub)으로 구분하므로, 켜거나 꺼도 사이트와 짧은 URL의 주인은 바뀌지 않는다.
 *
 * 업로드된 사이트가 업로드 화면과 같은 출처(도메인/이름/)에서 열리므로, 사이트의 스크립트도
 * 세션 쿠키가 실린 요청을 보낼 수 있다. 그래서 관리 API는 쿠키만으로는 로그인을 인정하지 않고
 * "페이지 토큰"을 함께 요구한다. 페이지 토큰은 업로드 화면을 주소창으로 직접 열 때만 내려가고
 * 사이트의 스크립트는 읽을 수 없다(server.js의 renderHome 참고).
 */
class Auth {
  constructor(config) {
    this.config = config;
    this.google = config.google || null;
    this.axyl = config.axyl ? new Axyl(config.axyl) : null;
    this.cachedSecret = null;
    this.googleKeys = new Map(); // kid → 공개 키
  }

  get enabled() {
    return this.google !== null;
  }

  get redirectUri() {
    return `${this.config.baseUrl.origin}/auth/google/callback`;
  }

  // https에서는 __Host- 접두사를 붙여, 다른 호스트(서브도메인 등)에서 덮어쓸 수 없게 한다.
  get secure() {
    return this.config.baseUrl.protocol === 'https:';
  }

  get sessionCookieName() {
    return this.secure ? '__Host-finder_session' : 'finder_session';
  }

  get loginCookieName() {
    return this.secure ? '__Host-finder_login' : 'finder_login';
  }

  get handoffCookieName() {
    return this.secure ? '__Host-finder_handoff' : 'finder_handoff';
  }

  /** Hive Axyl이 브라우저를 구분하는 값(deviceKey)을 담는 쿠키. 사이트의 스크립트가 값을 심지 못하게 서명한다. */
  get deviceCookieName() {
    return this.secure ? '__Host-finder_device' : 'finder_device';
  }

  /** 쿠키 서명 키. 처음 쓸 때 만들어 데이터 폴더에 보관한다(재시작해도 로그인 유지). */
  get secret() {
    if (!this.cachedSecret) {
      const file = path.join(this.config.dataDir, 'session-secret');
      fs.mkdirSync(this.config.dataDir, { recursive: true });
      try {
        fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
      this.cachedSecret = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
    }
    return this.cachedSecret;
  }

  seal(kind, data, seconds) {
    const body = base64url(JSON.stringify({ ...data, kind, exp: Math.floor(Date.now() / 1000) + seconds }));
    const mac = crypto.createHmac('sha256', this.secret).update(body).digest('base64url');
    return `${body}.${mac}`;
  }

  unseal(kind, value) {
    if (typeof value !== 'string') return null;
    const dot = value.indexOf('.');
    if (dot === -1) return null;
    const body = value.slice(0, dot);
    const given = Buffer.from(value.slice(dot + 1), 'base64url');
    const expected = crypto.createHmac('sha256', this.secret).update(body).digest();
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    try {
      const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      return data.kind === kind && data.exp > Date.now() / 1000 ? data : null;
    } catch {
      return null;
    }
  }

  cookie(name, value, seconds) {
    return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${this.secure ? '; Secure' : ''}`;
  }

  /**
   * 세션 쿠키의 주인 { sub, email, name, domain } 또는 null.
   * 페이지를 보여 줄 때(사이트 열람 권한 확인, 업로드 화면 렌더링)만 쓴다.
   * 관리 API에는 apiUser()를 쓴다.
   */
  user(req) {
    if (!this.enabled) return null;
    const session = this.unseal('session', parseCookies(req.headers.cookie)[this.sessionCookieName]);
    // 도메인 정보가 없는 예전 세션은 다시 로그인하게 한다.
    if (!session || !('domain' in session)) return null;
    return { sub: session.sub, email: session.email, name: session.name, domain: session.domain };
  }

  /** 이 요청의 세션에 묶인 페이지 토큰. 로그인되어 있지 않으면 빈 문자열. */
  pageToken(req) {
    if (!this.user(req)) return '';
    const sessionCookie = parseCookies(req.headers.cookie)[this.sessionCookieName];
    return crypto.createHmac('sha256', this.secret).update(`page:${sessionCookie}`).digest('base64url');
  }

  /**
   * 업로드 화면이 같은 출처 안에서 자기 자신을 다시 열 때(언어 변경 등) 쓰는 일회용 값.
   * 같은 출처의 탐색에는 원래 페이지 토큰을 싣지 않으므로, 이미 토큰을 가진 업로드 화면이
   * 관리 API로 이 값을 받아 /?h=값 으로 다시 열면 그 탐색에서만 토큰을 다시 받는다.
   * 값은 HttpOnly 쿠키(지금 세션에 묶임)와 주소의 h가 모두 맞아야 인정한다. 쿠키만으로는
   * 통하지 않으므로, 쿠키가 남아 있는 동안 사이트가 연 창이 토큰을 받아 가지 못한다.
   */
  issueHandoff(req) {
    const nonce = crypto.randomBytes(18).toString('base64url');
    const value = this.seal('handoff', { session: this.sessionDigest(req), nonce }, 30);
    return { nonce, cookie: this.cookie(this.handoffCookieName, value, 30) };
  }

  /** 주소의 h(given)가 이 세션의 handoff 쿠키와 맞는지. */
  checkHandoff(req, given) {
    if (typeof given !== 'string' || !given) return false;
    const data = this.unseal('handoff', parseCookies(req.headers.cookie)[this.handoffCookieName]);
    if (!data || !this.user(req) || data.session !== this.sessionDigest(req)) return false;
    const a = Buffer.from(String(data.nonce));
    const b = Buffer.from(given);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  clearHandoffCookie() {
    return this.cookie(this.handoffCookieName, '', 0);
  }

  sessionDigest(req) {
    const sessionCookie = parseCookies(req.headers.cookie)[this.sessionCookieName] || '';
    return crypto.createHash('sha256').update(sessionCookie).digest('base64url');
  }

  /** 관리 API에서 인정하는 로그인 사용자: 세션 쿠키와 올바른 페이지 토큰이 모두 있어야 한다. */
  apiUser(req) {
    const user = this.user(req);
    if (!user) return null;
    const given = Buffer.from(String(req.headers['x-finder-page'] || ''));
    const expected = Buffer.from(this.pageToken(req));
    return given.length === expected.length && crypto.timingSafeEqual(given, expected) ? user : null;
  }

  /**
   * Google 로그인 화면으로 보낼 주소와, 돌아왔을 때 대조할 쿠키.
   * returnTo를 주면 로그인 후 그 경로로 돌아간다. language는 Google 로그인 화면의 표시 언어.
   */
  begin(returnTo = null, language = null) {
    const state = crypto.randomBytes(16).toString('base64url');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const nonce = this.axyl ? crypto.randomBytes(16).toString('base64url') : null;
    const { clientId, authUrl, allowedDomains } = this.google;
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    // 허용 도메인이 하나면 Google 계정 선택 화면에서 그 조직 계정만 보이게 한다.
    if (allowedDomains.length === 1 && allowedDomains[0] !== 'gmail.com') params.set('hd', allowedDomains[0]);
    if (language) params.set('hl', language);
    if (nonce) params.set('nonce', nonce);
    return {
      location: `${authUrl}?${params}`,
      cookie: this.cookie(this.loginCookieName, this.seal('login', { state, verifier, nonce, returnTo }, LOGIN_SECONDS), LOGIN_SECONDS),
    };
  }

  /** 콜백을 검증하고 세션 쿠키를 돌려준다. 실패하면 LoginError. */
  async finish(req, query) {
    const pending = this.unseal('login', parseCookies(req.headers.cookie)[this.loginCookieName]);
    if (!pending) throw new LoginError('expired');
    if (query.get('error')) throw new LoginError('denied', query.get('error'));

    const state = Buffer.from(query.get('state') || '');
    const expected = Buffer.from(pending.state);
    const code = query.get('code');
    if (!code || state.length !== expected.length || !crypto.timingSafeEqual(state, expected)) {
      throw new LoginError('state');
    }

    const { clientId, allowedDomains } = this.google;
    const signal = AbortSignal.timeout(15 * 1000); // 로그인 한 번에 필요한 호출 전체
    const grant = { code, redirectUri: this.redirectUri, verifier: pending.verifier };
    let idToken;
    let provider = null;
    try {
      if (this.axyl) {
        provider = await this.axyl.exchangeGoogle(grant, signal);
        idToken = provider.providerToken;
      } else {
        idToken = await this.exchangeGoogle(grant, signal);
      }
    } catch (err) {
      throw new LoginError('exchange', `토큰 교환 실패: ${err.message}`);
    }

    // Google 토큰 엔드포인트에서 TLS로 직접 받은 ID 토큰은 서명 검증 대신 클레임을 확인한다
    // (OpenID Connect Core 3.1.3.7). Axyl을 거쳐 받았으면 Google이 서명했는지도 확인해, Axyl의
    // 응답이 잘못되거나 조작되어도 다른 사람으로 로그인되지 않게 한다.
    let claims;
    try {
      claims = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
    } catch {
      throw new LoginError('exchange', 'ID 토큰을 읽을 수 없습니다.');
    }
    if (provider) {
      try {
        await this.verifyGoogleSignature(idToken, signal);
      } catch (err) {
        throw new LoginError('exchange', `ID 토큰 서명 확인 실패: ${err.message}`);
      }
      // 이 브라우저가 방금 시작한 로그인의 토큰인지(다른 때 받은 토큰을 다시 쓰지 못하게)
      if (!pending.nonce || claims.nonce !== pending.nonce) throw new LoginError('exchange', 'ID 토큰의 nonce가 다릅니다.');
    }
    if (!ISSUERS.has(claims.iss) || claims.aud !== clientId || !(claims.exp > Date.now() / 1000) || !claims.sub) {
      throw new LoginError('exchange', 'ID 토큰이 이 서비스용이 아니거나 만료되었습니다.');
    }
    if (!claims.email || claims.email_verified !== true) throw new LoginError('unverified');

    // 이메일 주소의 도메인만 같은 개인 계정은 그 조직 소속으로 보지 않는다.
    const domain = accountDomain(claims);
    if (allowedDomains.length > 0 && (!domain || !allowedDomains.includes(domain))) {
      throw new LoginError('domain', String(claims.email));
    }

    // 허용하지 않는 계정이 Axyl에 가입되지 않도록, 위의 확인을 모두 통과한 뒤에 로그인한다.
    const cookies = [];
    if (provider) {
      if (String(provider.providerUserId) !== String(claims.sub)) {
        throw new LoginError('exchange', 'Axyl이 알려 준 계정이 ID 토큰과 다릅니다.');
      }
      const known = this.unseal('device', parseCookies(req.headers.cookie)[this.deviceCookieName]);
      const deviceKey = known?.key ?? crypto.randomUUID();
      let result;
      try {
        result = await this.axyl.login({ ...provider, deviceKey }, signal);
      } catch (err) {
        throw new LoginError('exchange', err.message);
      }
      if (result.blocked) throw new LoginError('blocked');
      cookies.push(this.cookie(this.deviceCookieName, this.seal('device', { key: deviceKey }, DEVICE_SECONDS), DEVICE_SECONDS));
    }

    const session = {
      sub: String(claims.sub),
      email: String(claims.email),
      name: String(claims.name || claims.email),
      domain,
    };
    return {
      user: session,
      returnTo: pending.returnTo || null,
      cookies: [
        this.cookie(this.sessionCookieName, this.seal('session', session, SESSION_SECONDS), SESSION_SECONDS),
        this.cookie(this.loginCookieName, '', 0),
        ...cookies,
      ],
    };
  }

  /** Google 토큰 엔드포인트에서 인가 코드를 ID 토큰으로 바꾼다(Axyl을 쓰지 않을 때). */
  async exchangeGoogle({ code, redirectUri, verifier }, signal) {
    const { clientId, clientSecret, tokenUrl } = this.google;
    const response = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
      signal,
    });
    const tokens = await response.json();
    if (!response.ok) throw new Error(tokens.error_description || tokens.error || `HTTP ${response.status}`);
    return tokens.id_token;
  }

  /** ID 토큰이 Google의 공개 키로 서명되었는지 확인한다. 아니면 예외를 던진다. */
  async verifyGoogleSignature(idToken, signal) {
    const [head, body, signature, ...rest] = idToken.split('.');
    const { alg, kid } = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'));
    if (alg !== 'RS256' || !kid || !signature || rest.length) throw new Error('지원하지 않는 형식입니다.');
    // Google은 키를 주기적으로 바꾼다. 모르는 키면 목록을 새로 받아 통째로 바꾼다.
    if (!this.googleKeys.has(kid)) {
      const response = await fetch(this.google.certsUrl, { signal });
      if (!response.ok) throw new Error(`공개 키를 받지 못했습니다(HTTP ${response.status}).`);
      const { keys } = await response.json();
      this.googleKeys = new Map(keys.filter((key) => key.kty === 'RSA')
        .map((key) => [key.kid, crypto.createPublicKey({ key, format: 'jwk' })]));
    }
    const key = this.googleKeys.get(kid);
    if (!key) throw new Error('Google의 키가 아닙니다.');
    if (!crypto.verify('RSA-SHA256', Buffer.from(`${head}.${body}`), key, Buffer.from(signature, 'base64url'))) {
      throw new Error('서명이 맞지 않습니다.');
    }
  }

  clearLoginCookie() {
    return this.cookie(this.loginCookieName, '', 0);
  }

  clearSessionCookie() {
    return this.cookie(this.sessionCookieName, '', 0);
  }
}

module.exports = { Auth, LoginError };
