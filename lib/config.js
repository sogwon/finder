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
    certsUrl: 'https://www.googleapis.com/oauth2/v3/certs', // ID 토큰 서명을 확인할 공개 키(JWKS)
    // 예: "example.com,example.org". 비워 두면 모든 Google 계정을 허용한다.
    allowedDomains: (process.env.GOOGLE_ALLOWED_DOMAINS || '')
      .split(',')
      .map((domain) => domain.trim().toLowerCase())
      .filter(Boolean),
  };
}

/** AXYL_APP_ID와 AXYL_CLIENT_ID가 있으면 Google 로그인을 Hive Axyl을 거쳐 처리한다. */
function axylFromEnv() {
  const appId = (process.env.AXYL_APP_ID || '').trim();
  const clientId = (process.env.AXYL_CLIENT_ID || '').trim();
  if (!appId && !clientId) return null;
  if (!appId || !clientId) throw new Error('AXYL_APP_ID와 AXYL_CLIENT_ID는 둘 다 설정해야 합니다.');
  return { appId, clientId, apiUrl: 'https://core-api.hiveaxyl.com' };
}

/** APPS=1이면 Node.js 앱(서버 코드)을 Docker 컨테이너로 실행한다. */
function appsFromEnv() {
  if (process.env.APPS !== '1') return null;
  const namespace = (process.env.APP_NAMESPACE || 'finder').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(namespace)) {
    throw new Error(`APP_NAMESPACE는 영문 소문자·숫자·하이픈이어야 합니다 (현재: "${namespace}")`);
  }
  const cpus = numberFromEnv('APP_CPUS', 0.5);
  if (cpus <= 0) throw new Error('APP_CPUS는 0보다 커야 합니다.');
  return {
    socketPath: process.env.DOCKER_SOCKET || '/var/run/docker.sock',
    // finder도 컨테이너로 돌 때: finder와 앱 컨테이너가 함께 붙는 Docker 네트워크 이름.
    // 비워 두면 앱 포트를 127.0.0.1에 열어 호스트의 finder가 접속한다.
    network: (process.env.APP_NETWORK || '').trim() || null,
    namespace,
    nodeImage: (process.env.APP_NODE_IMAGE || 'node:22-alpine').trim(),
    memoryMb: numberFromEnv('APP_MEMORY_MB', 512),
    cpus,
    // 요청이 없으면 이 시간 뒤에 컨테이너를 멈춘다. 0이면 계속 켜 둔다.
    idleMs: numberFromEnv('APP_IDLE_MINUTES', 15) * 60 * 1000,
    buildTimeoutMs: numberFromEnv('APP_BUILD_MINUTES', 10) * 60 * 1000,
    startTimeoutMs: numberFromEnv('APP_START_SECONDS', 60) * 1000,
    // 빌드: 동시에 몇 개까지, CPU 몇 개까지. 빌드 단계(RUN)는 실행 중인 앱만큼 권한을 줄일 수 없어 자원을 묶어 둔다.
    buildConcurrency: Math.max(1, Math.floor(numberFromEnv('APP_BUILD_CONCURRENCY', 1))),
    buildCpus: numberFromEnv('APP_BUILD_CPUS', 1),
    // 빌드 컨테이너를 넣을 cgroup(예: systemd 슬라이스 "finder-build.slice"). 운영자가 프로세스 수 등을 제한해 둘 수 있다.
    buildCgroupParent: (process.env.APP_BUILD_CGROUP_PARENT || '').trim() || null,
    // 동시에 실행할 수 있는 앱 수. 넘으면 가장 오래 쉬고 있는 앱을 멈춘다. 0이면 제한 없음.
    maxRunning: Math.floor(numberFromEnv('APP_MAX_RUNNING', 20)),
    // 앱의 /tmp 크기(메모리에 잡힌다). 1이면 앱 파일 시스템을 읽기 전용으로 만든다(/tmp만 쓸 수 있다).
    tmpMb: numberFromEnv('APP_TMP_MB', 64),
    readonlyRoot: process.env.APP_READONLY === '1',
  };
}

function loadConfig() {
  const port = numberFromEnv('PORT', 3000);
  const google = googleFromEnv();
  const axyl = axylFromEnv();
  if (axyl && !google) {
    throw new Error('AXYL_APP_ID를 쓰려면 GOOGLE_CLIENT_ID와 GOOGLE_CLIENT_SECRET을 설정해야 합니다.');
  }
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
    axyl,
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
    apps: appsFromEnv(),
  };
}

module.exports = { loadConfig };
