'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, test } = require('node:test');

const SCRIPT = path.join(__dirname, '..', 'deploy', 'auto-deploy.sh');

// docker, curl, flock은 가짜로 바꾸고 git은 진짜 저장소로 시험한다.
// 상태 확인은 스크립트가 실제로 보내는 명령과 정확히 같을 때만 응답한다.
const DOCKER = `#!/bin/sh
echo "$*" >> "$T/docker.log"
case "$*" in
  "compose ps -q finder") echo c1 ;;
  "inspect -f {{.Config.Image}} c1") echo finder-finder ;;
  "inspect -f {{.Image}} c1") echo sha256:old ;;
  "tag finder-deploy:rollback finder-finder") [ ! -e "$T/no-rollback-image" ] ;;
  "tag sha256:old finder-deploy:rollback" | "compose up -d" | "compose up -d --no-build") ;;
  "compose build -q finder") [ ! -e "$T/build-fails" ] ;;
  "compose exec -T finder wget -q -T 5 -O /dev/null http://127.0.0.1:3000/") [ ! -e "$T/unhealthy" ] || [ "$(cat version)" = 1 ] ;;
  *) echo "unexpected: docker $*" >&2; exit 64 ;;
esac
`;
// main에 push된 그 커밋의 CI 결과를 물을 때만 답한다.
const CURL = `#!/bin/sh
[ ! -e "$T/curl-fails" ] || exit 22
sha=$(git -C "$T/source" rev-parse main)
case "$*" in
  *"https://api.github.com/repos/sogwon/finder/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=$sha") cat "$T/ci.json" ;;
  *) echo "unexpected: curl $*" >&2; exit 64 ;;
esac
`;

const run = (file, args, options) => new Promise((resolve) => {
  execFile(file, args, { encoding: 'utf8', ...options }, (err, stdout, stderr) => resolve({ status: err ? err.code : 0, output: stdout + stderr }));
});

/** 원본 저장소(source)와 그것을 내려받은 서버 폴더(server). 둘 다 버전 1에서 시작한다. */
async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finder-deploy-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (...parts) => path.join(dir, ...parts);
  const read = (file) => (fs.existsSync(at(file)) ? fs.readFileSync(at(file), 'utf8') : '');
  const git = async (cwd, ...args) => {
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
    const { status, output } = await run('git', [...identity, ...args], { cwd: at(cwd) });
    assert.equal(status, 0, output);
    return output.trim();
  };
  const commit = async (version) => {
    fs.writeFileSync(at('source', 'version'), `${version}\n`);
    await git('source', 'add', '.');
    await git('source', 'commit', '-qm', `v${version}`);
    return git('source', 'rev-parse', 'HEAD');
  };
  const env = { ...process.env, T: dir, PATH: `${at('bin')}:${process.env.PATH}`, FINDER_DIR: at('server'), STATE_DIRECTORY: at('state'), HEALTH_TRIES: '2', HEALTH_WAIT: '0' };

  for (const name of ['bin', 'source', 'state']) fs.mkdirSync(at(name));
  for (const [name, body] of Object.entries({ docker: DOCKER, curl: CURL, flock: '#!/bin/sh\nexit 0\n' })) {
    fs.writeFileSync(at('bin', name), body, { mode: 0o755 });
  }
  await git('source', 'init', '-q', '-b', 'main');
  await commit(1);
  await git('.', 'clone', '-q', at('source'), at('server'));
  return {
    at,
    git,
    commit,
    ci: (sha, conclusion) => fs.writeFileSync(at('ci.json'), JSON.stringify({ workflow_runs: sha ? [{ head_sha: sha, conclusion }] : [] })),
    flag: (name, on = true) => (on ? fs.writeFileSync(at(name), '') : fs.rmSync(at(name))),
    deploy: () => run('bash', [SCRIPT], { env }),
    version: () => read('server/version').trim(),
    state: (name) => read(`state/${name}`).trim(),
    /** 지난번 호출 뒤에 실행된 docker 명령들. */
    docker: () => {
      const log = read('docker.log');
      fs.rmSync(at('docker.log'), { force: true });
      return log;
    },
  };
}

describe('자동 배포 스크립트', { skip: process.platform === 'win32', concurrency: 4 }, () => {
  test('새 커밋이 없으면 아무것도 하지 않는다', async (t) => {
    const s = await setup(t);
    assert.equal((await s.deploy()).status, 0);
    assert.equal(s.docker(), '');
  });

  test('CI를 통과한 커밋만 배포한다', async (t) => {
    const s = await setup(t);
    const sha = await s.commit(2);
    for (const [runSha, conclusion] of [[null], [sha, null], [sha, 'failure'], ['0'.repeat(40), 'success']]) {
      s.ci(runSha, conclusion);
      assert.equal((await s.deploy()).status, 0);
      assert.equal(s.version(), '1');
      assert.equal(s.docker(), '');
    }
    s.ci(sha, 'success');
    const { status, output } = await s.deploy();
    assert.equal(status, 0, output);
    assert.equal(s.version(), '2');
    assert.match(s.docker(), /^tag sha256:old finder-deploy:rollback\ncompose build -q finder\ncompose up -d\n/m);
    assert.equal(s.state('in-progress'), '');
  });

  test('GitHub에 접속하지 못하면 배포하지 않고 다음을 기다린다', async (t) => {
    const s = await setup(t);
    s.ci(await s.commit(2), 'success');
    s.flag('curl-fails');
    assert.equal((await s.deploy()).status, 0);
    s.flag('curl-fails', false);
    fs.renameSync(s.at('source'), s.at('moved'));
    assert.equal((await s.deploy()).status, 0);
    assert.equal(s.version(), '1');
    assert.equal(s.docker(), '');
  });

  for (const [name, flag] of [['빌드에 실패하면', 'build-fails'], ['새 버전이 응답하지 않으면', 'unhealthy']]) {
    test(`${name} 이전 버전으로 되돌리고 같은 커밋을 반복하지 않는다`, async (t) => {
      const s = await setup(t);
      s.ci(await s.commit(2), 'success');
      s.flag(flag);
      assert.equal((await s.deploy()).status, 1);
      assert.equal(s.version(), '1');
      assert.match(s.docker(), /^tag finder-deploy:rollback finder-finder\ncompose up -d --no-build\n/m);

      assert.equal((await s.deploy()).status, 0);
      assert.equal(s.docker(), '');

      s.flag(flag, false);
      s.ci(await s.commit(3), 'success');
      assert.equal((await s.deploy()).status, 0);
      assert.equal(s.version(), '3');
    });
  }

  test('되돌리기에도 실패하면 조용히 끝내지 않고 알린다', async (t) => {
    const s = await setup(t);
    const sha = await s.commit(2);
    s.ci(sha, 'success');
    s.flag('unhealthy');
    s.flag('no-rollback-image');
    const { status, output } = await s.deploy();
    assert.equal(status, 1);
    assert.match(output, /되돌리지 못했습니다/);
    assert.equal(s.state('failed'), sha);
  });

  test('손으로 배포한 뒤 실패하면 손으로 배포한 그 버전으로 되돌린다', async (t) => {
    const s = await setup(t);
    s.ci(await s.commit(2), 'success');
    assert.equal((await s.deploy()).status, 0);
    await s.commit(3);
    await s.git('server', 'pull', '-q', '--ff-only');
    s.ci(await s.commit(4), 'success');
    s.flag('build-fails');
    assert.equal((await s.deploy()).status, 1);
    assert.equal(s.version(), '3');
  });

  test('도중에 끊긴 배포는 되돌릴 이미지를 덮어쓰지 않고 이어서 한다', async (t) => {
    const s = await setup(t);
    const before = await s.git('server', 'rev-parse', 'HEAD');
    s.ci(await s.commit(2), 'success');
    await s.git('server', 'pull', '-q', '--ff-only');
    fs.writeFileSync(s.at('state', 'in-progress'), `${before}\n`);
    s.flag('unhealthy');
    assert.equal((await s.deploy()).status, 1);
    assert.equal(s.version(), '1');
    const log = s.docker();
    assert.match(log, /^compose build/m);
    assert.doesNotMatch(log, /^tag sha256:old/m);
  });

  test('서버 폴더가 예상과 다르면 건드리지 않는다', async (t) => {
    const s = await setup(t);
    s.ci(await s.commit(2), 'success');
    fs.writeFileSync(s.at('server', 'version'), 'edited\n');
    assert.equal((await s.deploy()).status, 1); // 서버에서 고친 파일
    assert.equal(s.version(), 'edited');
    await s.git('server', 'checkout', '-q', '-b', 'other');
    await s.git('server', 'checkout', '-q', '--', '.');
    assert.equal((await s.deploy()).status, 1); // main이 아닌 브랜치
    await s.git('server', 'checkout', '-q', 'main');
    await s.git('source', 'checkout', '-q', '--orphan', 'fresh');
    const rewritten = await s.commit(10);
    await s.git('source', 'branch', '-f', 'main', rewritten);
    s.ci(rewritten, 'success');
    const { status, output } = await s.deploy();
    assert.equal(status, 1); // 이력이 바뀐 main
    assert.match(output, /이력이 바뀌어/);
    assert.equal(s.docker(), '');
  });
});
