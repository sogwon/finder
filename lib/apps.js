'use strict';

const fsp = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { checkDockerfile } = require('./dockerfile');
const { HttpError } = require('./errors');
const { packDirectory } = require('./tar');

const APP_PORT = 8080;
// 시작에 실패한 앱은 이 시간 동안 다시 시작하지 않는다(요청마다 재시작을 반복하지 않도록).
const FAILURE_BACKOFF_MS = 10 * 1000;
const LOG_LIMIT = 16 * 1024;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tail = (text, limit = LOG_LIMIT) => (text.length > limit ? `…\n${text.slice(-limit)}` : text);

async function isFile(file) {
  return (await fsp.stat(file).catch(() => null))?.isFile() ?? false;
}

/**
 * 배포 폴더가 서버에서 실행할 앱인지 판단한다.
 *   - Dockerfile이 있으면 그대로 빌드한다(어떤 언어든 가능).
 *   - package.json에 start 스크립트나 main이 있거나 server.js가 있으면 Node.js 앱이다.
 * 앱이 아니면 null(정적 사이트로 서빙한다).
 */
async function detectApp(root) {
  if (await isFile(path.join(root, 'Dockerfile'))) return { type: 'dockerfile' };
  let pkg;
  try {
    pkg = JSON.parse(await fsp.readFile(path.join(root, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  if (!pkg || typeof pkg !== 'object') return null;
  if (typeof pkg.scripts?.start === 'string' && pkg.scripts.start.trim()) {
    return { type: 'node', command: ['npm', 'start'] };
  }
  if (typeof pkg.main === 'string' && pkg.main.trim()) {
    const main = pkg.main.trim();
    const candidates = [main, `${main}.js`, path.join(main, 'index.js')];
    for (const candidate of candidates) {
      const full = path.resolve(root, candidate);
      if (full.startsWith(root + path.sep) && await isFile(full)) {
        return { type: 'node', command: ['node', path.relative(root, full).split(path.sep).join('/')] };
      }
    }
  }
  if (await isFile(path.join(root, 'server.js'))) return { type: 'node', command: ['node', 'server.js'] };
  return null;
}

function nodeDockerfile(nodeImage, command) {
  return [
    `FROM ${nodeImage}`,
    'WORKDIR /app',
    'RUN chown node:node /app',
    'COPY --chown=node:node . .',
    'USER node',
    'RUN if [ -f package-lock.json ] || [ -f npm-shrinkwrap.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi',
    'RUN if [ "$(npm pkg get scripts.build)" != "{}" ]; then npm run build; fi && npm prune --omit=dev --no-audit --no-fund',
    `ENV NODE_ENV=production PORT=${APP_PORT}`,
    `EXPOSE ${APP_PORT}`,
    `CMD ${JSON.stringify(command)}`,
    '',
  ].join('\n');
}

/** address(host:port)가 HTTP로 응답하는지. 상태 코드는 상관없다. */
function probe(address) {
  const [host, port] = splitAddress(address);
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: '/', agent: false, timeout: 2000, headers: { 'user-agent': 'finder-probe' } }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

function splitAddress(address) {
  const colon = address.lastIndexOf(':');
  return [address.slice(0, colon), Number(address.slice(colon + 1))];
}

/**
 * 앱 사이트를 Docker 컨테이너로 빌드·실행한다.
 *
 * 이미지와 컨테이너 이름은 사이트 이름과 배포 id로 정해지므로 site.json에는 배포 id만 남긴다.
 *   이미지:   <ns>-app/<사이트>:<배포 id>
 *   컨테이너: <ns>-app-<사이트>-<배포 id 앞 12자>
 * 업데이트할 때는 새 컨테이너가 응답하기 시작한 뒤에 바꿔 끼우고 이전 것을 지운다.
 * 요청이 없는 앱은 idleMs가 지나면 멈추고, 다음 요청이 오면 다시 시작한다.
 */
class AppRuntime {
  constructor(config, docker, { sourceDir } = {}) {
    this.config = config;
    this.options = config.apps;
    this.docker = docker;
    this.sourceDir = sourceDir; // (site) => 저장된 원본 폴더. 이미지가 사라졌을 때 다시 빌드한다.
    this.instances = new Map(); // 사이트 이름 → 현재 인스턴스
    this.building = 0; // 진행 중인 빌드 수
    this.buildQueue = []; // 차례를 기다리는 빌드
  }

  /** 동시에 진행하는 빌드 수를 buildConcurrency로 묶는다. */
  async withBuildSlot(action) {
    const limit = this.options.buildConcurrency ?? 1;
    if (this.building >= limit) await new Promise((resolve) => this.buildQueue.push(resolve));
    else this.building++;
    try {
      return await action();
    } finally {
      const next = this.buildQueue.shift();
      if (next) next();
      else this.building--;
    }
  }

  get ns() {
    return this.options.namespace;
  }

  imageName(name, deployId) {
    return `${this.ns}-app/${name}:${deployId}`;
  }

  containerName(name, deployId) {
    return `${this.ns}-app-${name}-${deployId.slice(0, 12)}`;
  }

  labels(name, deployId) {
    return { 'finder.ns': this.ns, 'finder.site': name, 'finder.deploy': deployId };
  }

  /** Docker를 쓸 수 없으면 503. */
  unavailable(err) {
    if (err instanceof HttpError) return err;
    console.error(`Docker 오류: ${err.message}`);
    return new HttpError(503, 'err.appsUnavailable');
  }

  // ---------------------------------------------------------------- 시작

  /** 서버를 시작할 때 저장된 앱 사이트를 다시 연결하고, 남은 컨테이너·이미지를 정리한다. */
  async init(sites) {
    try {
      await this.docker.ping();
    } catch (err) {
      console.error(`Docker에 연결할 수 없습니다 (${this.options.socketPath}): ${err.message}. 앱 사이트는 Docker가 준비되면 동작합니다.`);
      for (const site of sites) this.track(site);
      return;
    }
    const current = new Map(sites.map((site) => [site.name, site.app.deployId]));
    for (const site of sites) this.track(site);

    const containers = await this.docker.listContainers([`finder.ns=${this.ns}`]).catch(() => []);
    for (const container of containers) {
      const { 'finder.site': name, 'finder.deploy': deployId } = container.Labels ?? {};
      if (current.get(name) !== deployId) {
        await this.docker.removeContainer(container.Id).catch(() => {});
      } else if (container.State === 'running') {
        // 지난번 실행 때부터 떠 있던 컨테이너는 그대로 쓴다.
        const instance = this.instances.get(name);
        instance.address = await this.address(instance).catch(() => null);
        instance.lastUsed = Date.now();
      }
    }
    const images = await this.docker.listImages([`finder.ns=${this.ns}`]).catch(() => []);
    for (const image of images) {
      const { 'finder.site': name, 'finder.deploy': deployId } = image.Labels ?? {};
      if (current.get(name) !== deployId) await this.docker.removeImage(image.Id).catch(() => {});
    }
    if (this.options.idleMs === 0) {
      // 항상 켜 두는 설정이면 미리 띄워 둔다.
      for (const instance of this.instances.values()) {
        this.ensureRunning(instance).catch((err) => console.error(`앱 시작 실패 (${instance.name}): ${err.message}`));
      }
    }
  }

  track(site) {
    const instance = this.newInstance(site);
    this.instances.set(site.name, instance);
    return instance;
  }

  newInstance(site) {
    return {
      name: site.name,
      deployId: site.app.deployId,
      image: this.imageName(site.name, site.app.deployId),
      container: this.containerName(site.name, site.app.deployId),
      address: null,
      starting: null,
      active: 0,
      lastUsed: Date.now(),
      failedAt: 0,
      stopping: null,
      site,
    };
  }

  // ------------------------------------------------------------- 배포

  /** 이미지를 빌드한다. 실패하면 빌드 로그를 담은 HttpError. */
  async build(name, deployId, root, app) {
    if (app.type === 'dockerfile') {
      const problem = checkDockerfile(await fsp.readFile(path.join(root, 'Dockerfile'), 'utf8'), this.ns);
      if (problem) throw new HttpError(422, 'err.appBuild', {}, `Dockerfile: ${problem}\n`);
    }
    const extra = app.type === 'dockerfile' ? {} : { Dockerfile: nodeDockerfile(this.options.nodeImage, app.command) };
    const context = await packDirectory(root, extra);
    let result;
    try {
      result = await this.withBuildSlot(() => this.docker.build(this.imageName(name, deployId), context, {
        timeoutMs: this.options.buildTimeoutMs,
        memory: this.options.memoryMb * 1024 * 1024 * 2, // npm install은 실행보다 메모리를 더 쓴다
        cpus: this.options.buildCpus ?? 1,
        cgroupParent: this.options.buildCgroupParent ?? null,
        labels: this.labels(name, deployId),
      }));
    } catch (err) {
      throw this.unavailable(err);
    }
    if (!result.ok) throw new HttpError(422, 'err.appBuild', {}, tail(result.log));
  }

  /** 새 배포의 컨테이너를 띄우고 응답할 때까지 기다린다. 실패하면 흔적을 지우고 HttpError. */
  async launch(name, deployId) {
    // activate 전까지는 현재 인스턴스가 아니므로 instances에 넣지 않는다.
    const instance = this.newInstance({ name, app: { deployId } });
    try {
      await this.ensureRunning(instance, { fresh: true });
    } catch (err) {
      await this.retire(instance);
      throw err;
    }
    return instance;
  }

  /** 새 인스턴스를 현재 것으로 바꾸고 이전 인스턴스를 돌려준다. */
  activate(instance) {
    const previous = this.instances.get(instance.name) ?? null;
    instance.lastUsed = Date.now();
    this.instances.set(instance.name, instance);
    return previous;
  }

  /** 인스턴스의 컨테이너와 이미지를 지운다. 처리 중인 요청이 있으면 잠시 기다린다. */
  async retire(instance) {
    if (!instance) return;
    if (this.instances.get(instance.name) === instance) this.instances.delete(instance.name);
    for (let waited = 0; instance.active > 0 && waited < 30 * 1000; waited += 200) await sleep(200);
    instance.address = null;
    await this.docker.removeContainer(instance.container).catch(() => {});
    await this.docker.removeImage(instance.image).catch(() => {});
  }

  /** 사이트를 지울 때 그 사이트의 모든 컨테이너와 이미지를 지운다. */
  async remove(name) {
    const instance = this.instances.get(name);
    this.instances.delete(name);
    if (instance) await this.retire(instance);
    const labels = [`finder.ns=${this.ns}`, `finder.site=${name}`];
    for (const container of await this.docker.listContainers(labels).catch(() => [])) {
      await this.docker.removeContainer(container.Id).catch(() => {});
    }
    for (const image of await this.docker.listImages(labels).catch(() => [])) {
      await this.docker.removeImage(image.Id).catch(() => {});
    }
  }

  // ------------------------------------------------------------- 실행

  containerSpec(instance) {
    const { memoryMb, cpus, network, tmpMb = 64, readonlyRoot = false } = this.options;
    const hostConfig = {
      // 쓰기 공간: /tmp는 크기를 정한 메모리 파일 시스템. 읽기 전용 설정이면 /tmp만 쓸 수 있다.
      Tmpfs: { '/tmp': `rw,nosuid,nodev,size=${Math.max(1, Math.round(tmpMb))}m` },
      ReadonlyRootfs: readonlyRoot,
      Memory: memoryMb * 1024 * 1024,
      MemorySwap: memoryMb * 1024 * 1024,
      NanoCpus: Math.round(cpus * 1e9),
      PidsLimit: 256,
      Init: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      RestartPolicy: { Name: 'no' },
      LogConfig: { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '2' } },
    };
    if (network) {
      hostConfig.NetworkMode = network;
    } else {
      // finder가 호스트에서 돌 때: 이 컴퓨터에서만 접속되는 임의 포트로 연다.
      hostConfig.PortBindings = { [`${APP_PORT}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: '' }] };
    }
    return {
      Image: instance.image,
      // 읽기 전용이면 npm이 캐시·로그를 쓸 곳을 /tmp로 돌린다.
      Env: [`PORT=${APP_PORT}`, `BASE_PATH=/${instance.name}`, ...(readonlyRoot ? ['npm_config_cache=/tmp/.npm'] : [])],
      ExposedPorts: { [`${APP_PORT}/tcp`]: {} },
      Labels: this.labels(instance.name, instance.deployId),
      HostConfig: hostConfig,
    };
  }

  /** finder가 컨테이너에 접속할 주소(host:port). */
  async address(instance) {
    if (this.options.network) return `${instance.container}:${APP_PORT}`;
    const info = await this.docker.inspectContainer(instance.container);
    const bindings = info?.NetworkSettings?.Ports?.[`${APP_PORT}/tcp`] ?? [];
    const binding = bindings.find((item) => item.HostPort);
    if (!binding) throw new Error('컨테이너 포트를 찾을 수 없습니다');
    return `127.0.0.1:${binding.HostPort}`;
  }

  /** 컨테이너가 떠서 응답할 때까지 기다린다. 동시에 여러 번 불려도 한 번만 시작한다. */
  ensureRunning(instance, { fresh = false } = {}) {
    if (instance.address) return Promise.resolve(instance.address);
    if (!instance.starting) {
      instance.starting = this.start(instance, fresh)
        .then((address) => {
          instance.address = address;
          instance.failedAt = 0;
          return address;
        }, (err) => {
          instance.failedAt = Date.now();
          throw err;
        })
        .finally(() => { instance.starting = null; });
    }
    return instance.starting;
  }

  /** 동시에 실행 중인 앱이 maxRunning에 이르렀으면 가장 오래 쉬고 있는 앱을 멈춘다. 모두 바쁘면 503. */
  async makeRoom(instance) {
    const max = this.options.maxRunning ?? 0;
    if (!max) return;
    const running = [...this.instances.values()].filter((other) => other !== instance && (other.address || other.starting));
    if (running.length < max) return;
    const idle = running.filter((other) => other.address && !other.starting && other.active === 0)
      .sort((a, b) => a.lastUsed - b.lastUsed);
    if (!idle.length) throw new HttpError(503, 'err.appDown');
    const victim = idle[0];
    victim.address = null;
    victim.stopping = this.docker.stopContainer(victim.container)
      .catch((err) => console.error(`앱 정지 실패 (${victim.name}): ${err.message}`))
      .finally(() => { victim.stopping = null; });
    await victim.stopping;
  }

  async start(instance, fresh) {
    if (instance.stopping) await instance.stopping;
    await this.makeRoom(instance);
    let info;
    try {
      info = fresh ? null : await this.docker.inspectContainer(instance.container);
      if (!info) {
        if (!fresh && !(await this.docker.imageExists(instance.image))) await this.rebuild(instance);
        await this.docker.createContainer(instance.container, this.containerSpec(instance));
      }
      if (!info?.State?.Running) await this.docker.startContainer(instance.container);
    } catch (err) {
      throw this.unavailable(err);
    }

    const deadline = Date.now() + this.options.startTimeoutMs;
    while (Date.now() < deadline) {
      const state = (await this.docker.inspectContainer(instance.container).catch((err) => {
        throw this.unavailable(err);
      }))?.State;
      if (!state?.Running) {
        const logs = await this.docker.logs(instance.container).catch(() => '');
        throw new HttpError(502, 'err.appExited', { code: state?.ExitCode ?? '?' }, tail(logs));
      }
      const address = await this.address(instance).catch(() => null);
      if (address && await probe(address)) return address;
      await sleep(250);
    }
    const logs = await this.docker.logs(instance.container).catch(() => '');
    await this.docker.stopContainer(instance.container, 1).catch(() => {});
    throw new HttpError(502, 'err.appStart', { port: APP_PORT }, tail(logs));
  }

  /** 이미지가 사라졌으면(docker image prune 등) 저장해 둔 원본으로 다시 빌드한다. */
  async rebuild(instance) {
    const root = this.sourceDir?.(instance.site);
    const app = root ? await detectApp(root) : null;
    if (!app) throw new HttpError(503, 'err.appsUnavailable');
    console.log(`이미지가 없어 다시 빌드합니다: ${instance.image}`);
    await this.build(instance.name, instance.deployId, root, app);
  }

  // ------------------------------------------------------------- 요청

  /**
   * 요청을 보낼 주소를 돌려준다. 멈춰 있으면 시작한다.
   * 다 쓰면 release()를 불러야 유휴 시간 계산이 맞다.
   */
  async acquire(site) {
    let instance = this.instances.get(site.name);
    if (!instance || instance.deployId !== site.app.deployId) instance = this.track(site);
    if (!instance.address && instance.failedAt && Date.now() - instance.failedAt < FAILURE_BACKOFF_MS) {
      throw new HttpError(503, 'err.appDown');
    }
    instance.active++;
    instance.lastUsed = Date.now();
    try {
      const address = await this.ensureRunning(instance);
      let released = false;
      return {
        address,
        release: () => {
          if (released) return;
          released = true;
          instance.active--;
          instance.lastUsed = Date.now();
        },
        // 연결이 거부되면(앱이 죽었으면) 다음 요청 때 상태를 다시 확인한다.
        fail: () => {
          if (instance.address === address) instance.address = null;
        },
      };
    } catch (err) {
      instance.active--;
      throw err;
    }
  }

  async logs(site, lines = 200) {
    try {
      const container = this.containerName(site.name, site.app.deployId);
      if (!(await this.docker.inspectContainer(container))) return '';
      return await this.docker.logs(container, lines);
    } catch (err) {
      throw this.unavailable(err);
    }
  }

  /** 오래 요청이 없던 앱을 멈춘다. */
  async sweep() {
    const { idleMs } = this.options;
    if (!idleMs) return;
    const now = Date.now();
    for (const instance of this.instances.values()) {
      if (instance.address && !instance.starting && instance.active === 0 && now - instance.lastUsed > idleMs) {
        instance.address = null;
        instance.stopping = this.docker.stopContainer(instance.container)
          .catch((err) => console.error(`앱 정지 실패 (${instance.name}): ${err.message}`))
          .finally(() => { instance.stopping = null; });
        await instance.stopping;
      }
    }
  }
}

module.exports = { AppRuntime, detectApp, nodeDockerfile, APP_PORT };
