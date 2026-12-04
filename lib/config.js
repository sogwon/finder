'use strict';

const path = require('node:path');

function numberFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} 값은 0 이상의 숫자여야 합니다 (현재: "${raw}")`);
  }
  return value;
}

/** GOOGLE_CLIENT_ID와 GOOGLE_CLIENT_SECRET이 있으면 Google 로그인을 켠다. */
function googleFromEnv() {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  if (!clientId && !clientSecret) return null;
  if (!clientId || !clientSecret) {
    throw new Error('GOOGLE_CLIENT_ID와 GOOGLE_CLIENT_SECRET은 둘 다 설정해야 합니다.');
  }
  return {
    clientId,
    clientSecret,
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    // 예: "example.com,example.org". 비워 두면 모든 Google 계정을 허용한다.
    allowedDomains: (process.env.GOOGLE_ALLOWED_DOMAINS || '')
      .split(',')
      .map((domain) => domain.trim().toLowerCase())
      .filter(Boolean),
  };
}

function loadConfig() {
  const port = numberFromEnv('PORT', 3000);
  const google = googleFromEnv();
  const requireLogin = process.env.REQUIRE_LOGIN === '1';
  if (requireLogin && !google) {
    throw new Error('REQUIRE_LOGIN=1을 쓰려면 GOOGLE_CLIENT_ID와 GOOGLE_CLIENT_SECRET을 설정해야 합니다.');
  }
  const siteAccess = (process.env.SITE_ACCESS || 'public').trim().toLowerCase();
  if (siteAccess !== 'public' && siteAccess !== 'domain') {
    throw new Error(`SITE_ACCESS 값은 public 또는 domain이어야 합니다 (현재: "${siteAccess}")`);
  }
  if (siteAccess === 'domain' && !google) {
    throw new Error('SITE_ACCESS=domain을 쓰려면 GOOGLE_CLIENT_ID와 GOOGLE_CLIENT_SECRET을 설정해야 합니다.');
  }
  return {
    google,
    // public: 주소를 아는 누구나 사이트를 볼 수 있다.
    // domain: Google 로그인을 거쳐, 사이트를 올린 계정과 같은 도메인의 계정만 볼 수 있다.
    //         이 모드에서는 소유 계정이 있어야 하므로 배포에도 로그인이 필요하다.
    siteAccess,
    // 1이면 로그인한 사용자만 새 사이트를 만들 수 있다.
    requireLogin,
    port,
    // 비워 두면 이 컴퓨터에서만 접속할 수 있다(127.0.0.1, ::1).
    host: process.env.HOST || null,
    // 서비스 주소. 사이트는 이 주소 아래 /이름/ 경로로 서빙된다.
    baseUrl: new URL(process.env.BASE_URL || `http://localhost:${port}`),
    dataDir: path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data')),
    // 기본 3년. 0이면 만료 없음.
    ttlMs: numberFromEnv('SITE_TTL_HOURS', 3 * 365 * 24) * 3600 * 1000,
    maxBytes: numberFromEnv('MAX_SITE_MB', 30) * 1024 * 1024,
    maxFiles: numberFromEnv('MAX_FILES', 5000),
    // IP당 시간당 배포 횟수. 0이면 제한 없음.
    deploysPerHour: numberFromEnv('DEPLOYS_PER_HOUR', 120),
    // 리버스 프록시 뒤에 둘 때만 1로 설정한다(X-Forwarded-For 신뢰).
    trustProxy: process.env.TRUST_PROXY === '1',
  };
}

module.exports = { loadConfig };
