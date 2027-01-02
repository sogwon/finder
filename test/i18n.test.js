'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');

const { createApp } = require('../server');
const { axylUrl } = require('../lib/footer');
const { LANGUAGES, FALLBACK, pickLanguage, matchLanguage, translate } = require('../lib/i18n');
const { checkLocale } = require('../scripts/check-locales');

const catalog = (code) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'locales', `${code}.json`), 'utf8'));

let server;
let port;
let dataDir;

function get(url, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end();
  });
}

const bootOf = (html) => JSON.parse(/<script type="application\/json" id="boot">(.*?)<\/script>/s.exec(html)[1]);

before(async () => {
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'finder-i18n-test-'));
  const config = {
    baseUrl: new URL('http://localhost'),
    dataDir,
    ttlMs: 3600 * 1000,
    maxBytes: 1024 * 1024,
    maxFiles: 20,
    deploysPerHour: 0,
    trustProxy: false,
  };
  const app = createApp(config);
  await app.store.init();
  server = http.createServer(app.handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  config.baseUrl = new URL(`http://localhost:${port}`);
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await fsp.rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
});

describe('번역 파일', () => {
  test('31개 언어를 지원한다', () => {
    assert.equal(LANGUAGES.length, 31);
    assert.equal(new Set(LANGUAGES.map((language) => language.code)).size, 31);
    assert.ok(LANGUAGES.some((language) => language.code === FALLBACK));
  });

  for (const { code } of LANGUAGES) {
    test(`${code}: 문구가 빠짐없이 있고 자리표시자가 보존되어 있다`, () => {
      assert.deepEqual(checkLocale(code), []);
    });
  }

  test('오른쪽에서 왼쪽으로 쓰는 언어에 방향 제어 문자를 넣지 않았다', () => {
    for (const code of ['ar', 'he']) {
      for (const [key, value] of Object.entries(catalog(code))) {
        assert.doesNotMatch(value, /[‎‏‪-‮⁦-⁩]/, `${code} ${key}`);
      }
    }
  });
});

describe('언어 고르기', () => {
  const pick = (headers, query = '') => pickLanguage({ headers }, new URLSearchParams(query));

  test('브라우저의 Accept-Language를 우선순위대로 따른다', () => {
    assert.equal(pick({ 'accept-language': 'ko-KR,ko;q=0.9,en;q=0.8' }), 'ko');
    assert.equal(pick({ 'accept-language': 'fr-CA,fr;q=0.9,en;q=0.8' }), 'fr');
    assert.equal(pick({ 'accept-language': 'xx;q=1.0, de;q=0.5, ja;q=0.9' }), 'ja');
    assert.equal(pick({ 'accept-language': 'en;q=0, es' }), 'es');
  });

  test('지역·문자 변형을 가까운 지원 언어로 맞춘다', () => {
    assert.equal(matchLanguage('zh'), 'zh-CN');
    assert.equal(matchLanguage('zh-SG'), 'zh-CN');
    assert.equal(matchLanguage('zh-HK'), 'zh-TW');
    assert.equal(matchLanguage('zh-Hant'), 'zh-TW');
    assert.equal(matchLanguage('pt'), 'pt-BR');
    assert.equal(matchLanguage('pt-PT'), 'pt-BR');
    assert.equal(matchLanguage('no'), 'nb');
    assert.equal(matchLanguage('iw'), 'he');
    assert.equal(matchLanguage('tl-PH'), 'fil');
    assert.equal(matchLanguage('en-GB'), 'en');
    assert.equal(matchLanguage('sw'), null);
  });

  test('지원하지 않는 언어와 잘못된 값은 기본 언어가 된다', () => {
    assert.equal(pick({}), FALLBACK);
    assert.equal(pick({ 'accept-language': 'sw, tlh' }), FALLBACK);
    assert.equal(pick({ 'accept-language': '../../etc/passwd' }), FALLBACK);
    assert.equal(pick({ cookie: 'finder_lang=<script>' }), FALLBACK);
  });

  test('직접 고른 언어(쿠키)와 ?lang=이 브라우저 설정보다 우선한다', () => {
    assert.equal(pick({ 'accept-language': 'ko', cookie: 'a=1; finder_lang=de; b=2' }), 'de');
    assert.equal(pick({ 'accept-language': 'ko', cookie: 'finder_lang=de' }, 'lang=ja'), 'ja');
    assert.equal(pick({ 'accept-language': 'ko', cookie: 'finder_lang=nope' }), 'ko');
  });

  test('번역이 없는 문구는 기본 언어로, 자리표시자는 값으로 채운다', () => {
    assert.equal(translate('ko', 'site.files', { count: 3 }), '파일 3개');
    assert.equal(translate('en', 'err.tooLarge', { max: 30 }), 'The size exceeds the limit (30 MB).');
    assert.equal(translate('ko', 'no.such.key'), 'no.such.key');
  });
});

describe('업로드 화면', () => {
  for (const { code, dir = 'ltr' } of LANGUAGES) {
    test(`${code}: 그 언어로 그려진다`, async () => {
      const res = await get('/', { 'accept-language': code });
      assert.equal(res.status, 200);
      assert.equal(res.headers['content-language'], code);
      assert.match(res.text, new RegExp(`<html lang="${code}" dir="${dir}">`));
      assert.match(res.text, new RegExp(`<option value="${code}" selected>`));
      assert.doesNotMatch(res.text, /\{\{[@A-Za-z]/); // 채워지지 않은 자리

      const boot = bootOf(res.text);
      assert.equal(boot.lang, code);
      assert.equal(boot.messages['drop.title'], catalog(code)['drop.title']);
      assert.equal(boot.messages['page.notFound.title'], undefined);
    });
  }

  test('배너 주소: 모든 언어가 실제로 있는 소개 페이지로 연결된다', () => {
    // hiveplatform.ai에서 200으로 열리는 것을 확인한 경로. ar, fi, he는 페이지가 없어(404) 영어로 보낸다.
    const paths = {
      en: '', ar: '', fi: '', he: '', 'zh-CN': '/zh-Hans', 'zh-TW': '/zh-Hant', 'pt-BR': '/pt', nb: '/no',
      cs: '/cs', da: '/da', de: '/de', el: '/el', es: '/es', fr: '/fr', hi: '/hi', hu: '/hu', id: '/id',
      it: '/it', ja: '/ja', ko: '/ko', ms: '/ms', nl: '/nl', pl: '/pl', ro: '/ro', ru: '/ru', sv: '/sv',
      th: '/th', tr: '/tr', uk: '/uk', vi: '/vi', fil: '/tl',
    };
    assert.deepEqual(Object.keys(paths).sort(), LANGUAGES.map(({ code }) => code).sort());
    for (const [code, page] of Object.entries(paths)) {
      assert.equal(axylUrl(code), `https://hiveplatform.ai${page}/hiveaxyl`, code);
    }
    for (const unknown of ['xx', undefined, '../evil']) {
      assert.equal(axylUrl(unknown), 'https://hiveplatform.ai/hiveaxyl');
    }
  });

  test('하단 Hive Axyl 배너가 그 언어의 소개 페이지로 연결된다', async () => {
    const expected = {
      ko: '/ko/hiveaxyl',
      en: '/hiveaxyl',
      'zh-TW': '/zh-Hant/hiveaxyl',
      nb: '/no/hiveaxyl',
      ar: '/hiveaxyl', // 소개 페이지가 없어 영어로 연결한다
    };
    for (const [code, page] of Object.entries(expected)) {
      const { text } = await get('/', { 'accept-language': code });
      const footer = /<footer[\s\S]*<\/footer>/.exec(text)[0];
      assert.ok(footer.includes(`href="https://hiveplatform.ai${page}"`), code);
      assert.ok(footer.includes(catalog(code)['footer.axyl']), code);
    }
    const logo = await get('/hive-axyl.svg');
    assert.equal(logo.status, 200);
    assert.match(logo.headers['content-type'], /image\/svg\+xml/);
  });

  test('배너가 광고라는 안내문이 배너보다 먼저, 모든 언어로 나온다', async () => {
    for (const { code } of LANGUAGES) {
      const { text } = await get('/', { 'accept-language': code });
      const notice = text.indexOf(catalog(code)['footer.adNotice']);
      assert.ok(notice !== -1 && notice < text.indexOf('class="axyl"'), code);
    }
  });

  test('모든 언어가 선택 목록에 그 언어의 이름으로 나온다', async () => {
    const res = await get('/', { 'accept-language': 'en' });
    for (const { code, name } of LANGUAGES) {
      assert.ok(res.text.includes(`<option value="${code}"`), code);
      assert.ok(res.text.includes(`>${name}</option>`), name);
    }
  });

  test('언어 목록은 브라우저 설정 언어, 영어, 나머지 알파벳순으로 나온다', async () => {
    const rest = ['id', 'ms', 'cs', 'da', 'de', 'es', 'fil', 'fr', 'it', 'hu', 'nl', 'nb', 'pl', 'pt-BR', 'ro', 'fi', 'sv', 'vi', 'tr',
      'el', 'ru', 'uk', 'he', 'ar', 'hi', 'th', 'ko', 'ja', 'zh-CN', 'zh-TW'];
    const order = async (headers) => {
      const { text } = await get('/', headers);
      const menu = /<select[^>]*id="lang-select"[^>]*>(.*?)<\/select>/s.exec(text)[1];
      return [...menu.matchAll(/<option value="([^"]+)"/g)].map((match) => match[1]);
    };
    const first = (code) => [code, 'en', ...rest.filter((other) => other !== code)];
    assert.deepEqual(await order({ 'accept-language': 'ko-KR,ko;q=0.9,en;q=0.8' }), first('ko'));
    // 화면 언어를 직접 바꿔도 맨 위는 브라우저 설정 언어다.
    assert.deepEqual(await order({ 'accept-language': 'ja', cookie: 'finder_lang=de' }), first('ja'));
    assert.deepEqual(await order({ 'accept-language': 'en-US' }), ['en', ...rest]);
    assert.deepEqual(await order({ 'accept-language': 'sw' }), ['en', ...rest]); // 지원하지 않는 언어
    assert.deepEqual(await order({}), ['en', ...rest]);
  });

  test('문구의 특수 문자가 HTML과 내장 데이터를 깨뜨리지 않는다', async () => {
    const res = await get('/', { 'accept-language': 'en' });
    assert.ok(res.text.includes('Drop a folder, get a website'));
    assert.match(res.text, /<p class="warn"[^>]*>[^<]*isn&#39;t exactly/); // 본문에서는 이스케이프된다
    assert.equal(bootOf(res.text).messages['done.noIndex'], catalog('en')['done.noIndex']);
  });

  test('언어를 바꿔도 캐시가 섞이지 않게 한다', async () => {
    const res = await get('/', { 'accept-language': 'ja' });
    assert.match(res.headers.vary, /Accept-Language/);
    assert.match(res.headers.vary, /Cookie/);
    assert.equal(res.headers['cache-control'], 'no-store');
  });

  test('쿠키로 고른 언어가 적용된다', async () => {
    const res = await get('/', { 'accept-language': 'ko', cookie: 'finder_lang=es' });
    assert.match(res.text, /<html lang="es"/);
    assert.ok(res.text.includes(catalog('es')['drop.title']));
  });
});

describe('서버가 보내는 안내', () => {
  test('오류 메시지는 요청한 사람의 언어로, 식별자는 언어와 무관하게 온다', async () => {
    for (const code of ['ko', 'de', 'ja', 'ar']) {
      const res = await get('/api/nope', { 'accept-language': code });
      assert.equal(res.status, 404);
      assert.deepEqual(JSON.parse(res.text), { error: catalog(code)['err.noApi'], code: 'err.noApi' });
    }
  });

  test('자리표시자가 있는 오류도 채워져서 온다', async () => {
    const created = JSON.parse((await get('/api/deploys', { 'accept-language': 'fr' }, 'POST')).text);
    const res = await get(`/api/deploys/${created.id}/files?path=${encodeURIComponent('../x')}`, { 'accept-language': 'fr' }, 'PUT');
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.text).error, catalog('fr')['err.badPath'].replace('{path}', '../x'));
  });

  test('없는 사이트 안내 페이지도 언어와 글 방향을 따른다', async () => {
    const french = await get('/no-such-site-11/', { 'accept-language': 'fr' });
    assert.equal(french.status, 404);
    assert.match(french.text, /<html lang="fr" dir="ltr">/);
    assert.ok(french.text.includes(catalog('fr')['page.siteNotFound.title'].replace(/'/g, '&#39;')));

    const hebrew = await get('/no-such-site-11/', { 'accept-language': 'he' });
    assert.match(hebrew.text, /<html lang="he" dir="rtl">/);
  });
});
