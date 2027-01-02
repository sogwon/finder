'use strict';

const crypto = require('node:crypto');

/**
 * Hive Axyl 플레이어 인증 API(서버 간 호출).
 * 사용자는 Google 화면에서 로그인하고, 받은 인가 코드를 여기서 Axyl에 넘겨 교환·로그인한다.
 * Google 클라이언트 시크릿은 Axyl Console에 등록되어 있어 finder는 쓰지 않는다.
 */
class Axyl {
  constructor({ appId, clientId, apiUrl }) {
    this.appId = appId;
    this.clientId = clientId;
    this.apiUrl = apiUrl;
  }

  /** 성공하면 응답의 data. 실패하면 Axyl의 오류 코드가 담긴 Error(토큰이나 계정 정보는 담지 않는다). */
  async post(path, body, signal) {
    const response = await fetch(`${this.apiUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-App-Id': this.appId },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    });
    const json = await response.json().catch(() => null);
    if (!response.ok || !json?.data) {
      const code = /^[a-z0-9_]{1,64}$/.test(json?.code) ? json.code : 'unknown';
      throw new Error(`Axyl ${path}: HTTP ${response.status} ${code}`);
    }
    return json.data;
  }

  /** Google 인가 코드를 교환한다. { providerUserId, providerToken(= Google ID 토큰) } */
  exchangeGoogle({ code, redirectUri, verifier }, signal) {
    return this.post('/auth/v1/provider/token', {
      providerId: 'GOOGLE', providerCode: code, redirectUri, codeVerifier: verifier,
    }, signal);
  }

  /**
   * 교환한 Google 계정으로 Axyl에 로그인한다(처음이면 가입). { blocked }를 돌려준다.
   * 받은 access token은 로그인이 끝났는지 확인하는 데만 쓰고 보관하지 않는다. 세션은 finder가 따로 만든다.
   */
  async login({ providerUserId, providerToken, deviceKey }, signal) {
    const verifier = crypto.randomBytes(48).toString('base64url');
    const player = await this.post('/auth/v1/provider/login', {
      deviceKey,
      providerId: 'GOOGLE',
      providerUserId,
      providerToken,
      clientId: this.clientId,
      codeChallenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      codeChallengeMethod: 'S256',
    }, signal);
    // "아니요"라고 분명히 답한 경우에만 통과시킨다. 값이 없으면 응답 형식이 바뀐 것이므로 로그인을 멈춘다.
    if (player.isBlock === undefined || player.isBlock === null) throw new Error('Axyl 로그인 응답에 isBlock이 없습니다.');
    if (player.isBlock !== false && player.isBlock !== 'N') return { blocked: true };

    const { accessToken } = await this.post('/token/v1/issue', {
      grantType: 'authorization_code',
      clientId: this.clientId,
      authorizationCode: player.authorizationCode,
      codeVerifier: verifier,
    }, signal);
    let sub;
    try {
      ({ sub } = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8')));
    } catch {
      throw new Error('Axyl access token을 읽을 수 없습니다.');
    }
    if (!sub || String(sub) !== String(player.playerId)) throw new Error('Axyl 플레이어가 로그인 응답과 다릅니다.');
    return { blocked: false };
  }
}

module.exports = { Axyl };
