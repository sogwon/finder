'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { afterEach, beforeEach, describe, test } = require('node:test');

const SCRIPT = path.join(__dirname, '..', 'deploy', 'auto-deploy.sh');

// docker, curl, flock은 가짜로 바꾸고 git은 진짜 저장소로 시험한다.
const DOCKER = `#!/bin/sh
echo "$*" >> "$T/docker.log"
case "$*" in
  "compose ps -q finder") echo c1 ;;
  "inspect -f {{.Config.Image}} c1") echo finder-finder ;;
  "inspect -f {{.Image}} c1") echo sha256:old ;;
  "compose build"*) [ ! -e "$T/build-fails" ] ;;
  "compose exec"*) [ ! -e "$T/unhealthy" ] || [ "$(cat version)" = 1 ] ;;
esac
`;
const CURL = '#!/bin/sh\ncat "$T/ci.json"\n';

describe('자동 배포 스크립트', { skip: process.platform === 'win32' }, () => {
  let dir;
  let server;
  let source;
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
  const commit = (version) => {
    fs.writeFileSync(path.join(source, 'version'), `${version}\n`);
    git(source, 'add', '.');
    git(source, 'commit', '-qm', `v${version}`);
    return git(source, 'rev-parse', 'HEAD');
  };
  const ci = (sha, conclusion) => fs.writeFileSync(path.join(dir, 'ci.json'), JSON.stringify({ workflow_runs: sha ? [{ head_sha: sha, conclusion }] : [] }));
  const deploy = () => spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, T: dir, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, FINDER_DIR: server, STATE_DIRECTORY: path.join(dir, 'state'), HEALTH_TRIES: '2', HEALTH_WAIT: '0' },
  });
  const version = () => fs.readFileSync(path.join(server, 'version'), 'utf8').trim();
  const dockerLog = () => (fs.existsSync(path.join(dir, 'docker.log')) ? fs.readFileSync(path.join(dir, 'docker.log'), 'utf8') : '');

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finder-deploy-test-'));
    source = path.join(dir, 'source');
    server = path.join(dir, 'server');
    fs.mkdirSync(path.join(dir, 'bin'));
    for (const [name, body] of Object.entries({ docker: DOCKER, curl: CURL, flock: '#!/bin/sh\nexit 0\n' })) {
      fs.writeFileSync(path.join(dir, 'bin', name), body, { mode: 0o755 });
    }
    fs.mkdirSync(source);
    git(source, 'init', '-q', '-b', 'main');
    commit(1);
    git(dir, 'clone', '-q', source, server);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('새 커밋이 없으면 아무것도 하지 않는다', () => {
    assert.equal(deploy().status, 0);
    assert.equal(dockerLog(), '');
  });

  test('CI를 통과한 커밋만 배포한다', () => {
    const sha = commit(2);
    for (const [runSha, conclusion] of [[null], [sha, null], [sha, 'failure'], ['0'.repeat(40), 'success']]) {
      ci(runSha, conclusion);
      assert.equal(deploy().status, 0);
      assert.equal(version(), '1');
      assert.equal(dockerLog(), '');
    }
    ci(sha, 'success');
    const result = deploy();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(version(), '2');
    assert.match(dockerLog(), /tag sha256:old finder-finder:rollback\n[\s\S]*compose build -q finder\ncompose up -d\n/);
  });

  for (const [name, flag] of [['빌드에 실패하면', 'build-fails'], ['새 버전이 응답하지 않으면', 'unhealthy']]) {
    test(`${name} 이전 버전으로 되돌리고 같은 커밋을 반복하지 않는다`, () => {
      ci(commit(2), 'success');
      fs.writeFileSync(path.join(dir, flag), '');
      assert.equal(deploy().status, 1);
      assert.equal(version(), '1');
      assert.match(dockerLog(), /tag finder-finder:rollback finder-finder\ncompose up -d --no-build\n/);

      fs.rmSync(path.join(dir, 'docker.log'));
      assert.equal(deploy().status, 0);
      assert.equal(dockerLog(), '');

      fs.rmSync(path.join(dir, flag));
      ci(commit(3), 'success');
      assert.equal(deploy().status, 0);
      assert.equal(version(), '3');
    });
  }

  test('서버에서 고친 파일이 있으면 덮어쓰지 않는다', () => {
    ci(commit(2), 'success');
    fs.writeFileSync(path.join(server, 'version'), 'edited\n');
    assert.equal(deploy().status, 1);
    assert.equal(version(), 'edited');
    assert.equal(dockerLog(), '');
  });
});
