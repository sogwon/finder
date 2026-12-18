'use strict';

// finder에서 실행되는 Node.js 앱 샘플. 외부 패키지 없이 node:http만 쓴다.
//
// finder와의 약속(Cloud Run과 같다):
//   - PORT 환경 변수의 포트(항상 8080)에서 기다린다.
//   - 사이트 주소 앞부분(/이름)은 떼고 들어온다. /이름/api/hello → /api/hello
//     떼어 낸 앞부분은 BASE_PATH 환경 변수에 있으니, HTML의 링크·fetch 주소에 붙인다.
//   - 도메인 제한·비공개 사이트면 finder가 로그인을 확인하고 X-Finder-User-Email 헤더로 알려 준다.
//   - 디스크에 상태를 남기지 않는다(업데이트·유휴 종료 때 컨테이너가 바뀐다).

const http = require('node:http');
const os = require('node:os');

const PORT = Number(process.env.PORT) || 8080;
const BASE = process.env.BASE_PATH || ''; // 예: "/node-hello". 로컬에서 돌리면 빈 문자열
const startedAt = new Date();
let visits = 0; // 메모리에만 있으므로 컨테이너가 다시 시작되면 0으로 돌아간다

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function info(req) {
  return {
    message: 'Hello from Node.js on finder!',
    visitor: req.headers['x-finder-user-email'] || null,
    time: new Date().toISOString(),
    startedAt: startedAt.toISOString(),
    visits,
    node: process.version,
    host: os.hostname(),
    basePath: BASE,
  };
}

function page(req) {
  const data = info(req);
  const who = data.visitor ? `${escapeHtml(data.visitor)} 님, 안녕하세요.` : '안녕하세요.';
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Node.js 샘플</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, "Malgun Gothic", sans-serif; }
  body { max-width: 640px; margin: 48px auto; padding: 0 20px; line-height: 1.6; }
  h1 { margin-bottom: 4px; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; }
  dt { color: GrayText; }
  dd { margin: 0; font-family: ui-monospace, Consolas, monospace; }
  button { font: inherit; padding: 6px 14px; cursor: pointer; }
  pre { padding: 12px; border-radius: 8px; background: color-mix(in srgb, currentColor 8%, transparent); overflow: auto; }
</style>
</head>
<body>
<h1>Node.js 샘플 앱</h1>
<p>${who} 이 페이지는 finder가 컨테이너에서 실행한 서버가 만들었습니다.</p>
<dl>
  <dt>방문 수</dt><dd>${data.visits}</dd>
  <dt>서버 시작</dt><dd>${escapeHtml(data.startedAt)}</dd>
  <dt>Node.js</dt><dd>${escapeHtml(data.node)}</dd>
  <dt>BASE_PATH</dt><dd>${escapeHtml(data.basePath || '(없음)')}</dd>
</dl>
<p><button id="call">API 호출</button> <a href="${escapeHtml(BASE)}/api/hello">${escapeHtml(BASE)}/api/hello</a></p>
<pre id="out">버튼을 누르면 응답이 여기에 나옵니다.</pre>
<script>
  // 사이트 주소 앞부분(BASE_PATH)을 붙여서 부른다.
  document.getElementById('call').addEventListener('click', async () => {
    const res = await fetch(${JSON.stringify(`${BASE}/api/hello`)});
    document.getElementById('out').textContent = JSON.stringify(await res.json(), null, 2);
  });
</script>
</body>
</html>
`;
}

function send(res, status, type, body) {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain; charset=utf-8', 'Method Not Allowed');

  if (pathname === '/') {
    visits += 1;
    return send(res, 200, 'text/html; charset=utf-8', page(req));
  }
  if (pathname === '/api/hello') return send(res, 200, 'application/json; charset=utf-8', JSON.stringify(info(req)));
  if (pathname === '/healthz') return send(res, 200, 'text/plain; charset=utf-8', 'ok');
  return send(res, 404, 'text/plain; charset=utf-8', 'Not Found');
});

server.listen(PORT, () => console.log(`listening on :${PORT} (BASE_PATH=${BASE || '-'})`));

// 업데이트·유휴 종료 때 finder(Docker)가 SIGTERM을 보낸다. 받던 요청을 마치고 끝낸다.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    console.log(`${signal} received, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
