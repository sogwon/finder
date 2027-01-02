'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { HttpError } = require('./errors');
const { unusedName, isValidName } = require('./names');
const { extractZip } = require('./zip');
const { detectApp } = require('./apps');

const STALE_DEPLOY_MS = 30 * 60 * 1000;
const MAX_PENDING_DEPLOYS = 200;
const BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest();

const removeDir = (dir) => fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

/** Windows에서 백신 등이 파일을 잠깐 붙잡고 있을 때를 대비해 몇 번 다시 시도한다. */
async function retryWhileBusy(action) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await action();
    } catch (err) {
      if (attempt >= 5 || !BUSY_CODES.has(err.code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
    }
  }
}

// 첫 화면을 고르는 규칙이 바뀌면 올린다. 예전 규칙으로 계산된 사이트는 시작할 때 다시 계산한다.
const HOME_RULES = 2;
const MARKDOWN_HOMES = ['index.md', 'readme.md'];
const ACCESS_LEVELS = new Set(['public', 'domain', 'private']);

/**
 * index.html이 없는 사이트의 첫 화면 파일 이름 또는 null.
 * HTML 파일이 하나뿐이면 그 파일, 아니면 index.md·README.md, 아니면 하나뿐인 마크다운 파일.
 */
async function findHome(root) {
  const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
  const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  const pages = files.filter((name) => /\.html?$/i.test(name));
  if (pages.length === 1) return pages[0];
  if (pages.length > 1) return null;
  for (const wanted of MARKDOWN_HOMES) {
    const found = files.find((name) => name.toLowerCase() === wanted);
    if (found) return found;
  }
  const docs = files.filter((name) => /\.(md|markdown)$/i.test(name));
  return docs.length === 1 ? docs[0] : null;
}

/**
 * 사이트와 진행 중인 배포를 관리한다.
 *
 *   <dataDir>/sites/<name>/site.json            사이트 메타데이터
 *   <dataDir>/sites/<name>/deploys/<id>/...     현재 서빙 중인 파일
 *   <dataDir>/staging/<id>/...                  업로드 중인 배포
 *
 * 업로드는 staging에 모았다가 publish할 때 디렉터리를 통째로 옮기므로
 * 방문자는 반쯤 올라간 사이트를 보지 않는다.
 *
 * 앱(서버 코드)이면 apps(AppRuntime)가 이미지를 빌드하고 컨테이너를 띄운 뒤에 공개한다.
 * 원본 파일도 deploys/<id>에 그대로 두어, 이미지가 사라지면 다시 빌드할 수 있게 한다.
 */
class Store {
  /** isTaken(name)은 사이트가 아닌 다른 것(짧은 URL)이 이미 쓰는 이름인지 알려 준다. */
  constructor(config, { apps = null, isTaken = () => false } = {}) {
    this.config = config;
    this.isTaken = isTaken;
    this.apps = apps;
    this.reserved = new Set(); // 빌드 중인 새 사이트가 잡아 둔 이름
    this.sitesDir = path.join(config.dataDir, 'sites');
    this.stagingDir = path.join(config.dataDir, 'staging');
    this.sites = new Map();
    this.deploys = new Map();
    this.locks = new Map();
  }

  async init() {
    await removeDir(this.stagingDir);
    await fsp.mkdir(this.stagingDir, { recursive: true });
    await fsp.mkdir(this.sitesDir, { recursive: true });

    for (const entry of await fsp.readdir(this.sitesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !isValidName(entry.name)) continue;
      const siteDir = path.join(this.sitesDir, entry.name);
      let site;
      try {
        site = JSON.parse(await fsp.readFile(path.join(siteDir, 'site.json'), 'utf8'));
      } catch {
        continue; // 만들다 만 사이트
      }
      if (site.name !== entry.name || typeof site.deployId !== 'string') continue;
      this.sites.set(site.name, site);

      // 교체 도중 서버가 꺼져서 남은 이전 배포를 정리한다.
      const deploysDir = path.join(siteDir, 'deploys');
      for (const id of await fsp.readdir(deploysDir).catch(() => [])) {
        if (id !== site.deployId) await removeDir(path.join(deploysDir, id)).catch(() => {});
      }

      // 첫 화면 규칙이 바뀌기 전에 배포된 사이트는 여기서 한 번 다시 계산해 둔다.
      if (site.home === undefined || site.homeRules !== HOME_RULES) {
        site.home = site.hasIndex ? null : await findHome(this.siteRoot(site));
        site.homeRules = HOME_RULES;
        await this.saveSite(site).catch((err) => console.error(`사이트 정보 저장 실패 (${site.name}):`, err.message));
      }
    }
    if (this.apps) {
      await this.apps.init([...this.sites.values()].filter((site) => site.kind === 'app' && this.getSite(site.name)));
    }
    await this.sweep();
  }

  // ---------------------------------------------------------------- 사이트

  getSite(name) {
    const site = this.sites.get(name);
    if (!site) return null;
    if (site.expiresAt && site.expiresAt <= Date.now()) return null;
    return site;
  }

  siteRoot(site) {
    return path.join(this.sitesDir, site.name, 'deploys', site.deployId);
  }

  verifyToken(site, token) {
    if (!token || !site.tokenHash) return false;
    return crypto.timingSafeEqual(hashToken(token), Buffer.from(site.tokenHash, 'hex'));
  }

  /** 계정에 연결된 사이트 목록(최근에 고친 순). */
  sitesOwnedBy(sub) {
    return [...this.sites.values()]
      .filter((site) => site.owner === sub && this.getSite(site.name))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * 로그인 없이 만든 사이트를 계정에 연결한다.
   * 연결하면 사이트 토큰은 더 쓸 수 없다. 토큰을 아는 다른 사람(같은 주소의 다른 사이트가
   * 심어 둔 토큰의 주인 등)이 계정 주인의 이름으로 사이트를 계속 바꾸지 못하게 하기 위해서다.
   */
  async claimSite(name, user) {
    return this.withLock(name, async () => {
      const site = this.getSite(name);
      if (!site) throw new HttpError(404, 'err.siteGone');
      if (site.owner && site.owner !== user.sub) throw new HttpError(409, 'err.claimed');
      if (site.owner) return site; // 이미 내 사이트: 아무것도 바꾸지 않는다
      const { tokenHash, ...rest } = site;
      const next = { ...rest, owner: user.sub, ownerEmail: user.email, ownerDomain: user.domain ?? null };
      await this.saveSite(next);
      this.sites.set(name, next);
      return next;
    });
  }

  /** 사이트의 공개 범위를 바꾼다('public' | 'domain' | 'private'). */
  async setAccess(name, access) {
    if (!ACCESS_LEVELS.has(access)) throw new HttpError(400, 'err.badAccess');
    return this.withLock(name, async () => {
      const site = this.getSite(name);
      if (!site) throw new HttpError(404, 'err.siteGone');
      const next = { ...site, access };
      await this.saveSite(next);
      this.sites.set(name, next);
      return next;
    });
  }

  async deleteSite(name) {
    await this.withLock(name, async () => {
      const site = this.sites.get(name);
      this.sites.delete(name);
      if (site?.kind === 'app' && this.apps) {
        await this.apps.remove(name).catch((err) => console.error(`앱 정리 실패 (${name}):`, err.message));
      }
      await removeDir(path.join(this.sitesDir, name));
    });
  }

  // ------------------------------------------------------------------ 배포

  /**
   * siteName을 주면 그 사이트의 새 버전, 없으면 새 사이트가 된다.
   * access는 새 사이트의 공개 범위(주지 않으면 서버 기본값을 따른다).
   */
  async createDeploy({ siteName = null, owner = null, access = null, requester = null } = {}) {
    if (this.deploys.size >= MAX_PENDING_DEPLOYS) {
      throw new HttpError(503, 'err.busy');
    }
    const id = crypto.randomBytes(16).toString('hex');
    const deploy = {
      id,
      siteName,
      owner, // 로그인한 사용자가 만든 배포면 { sub, email, domain }
      requester, // 배포를 요청한 로그인 사용자(새 사이트·업데이트 모두). 로그인하지 않았으면 null
      access,
      dir: path.join(this.stagingDir, id),
      files: new Map(), // 경로 → 크기
      bytes: 0,
      mode: null, // 'files' | 'zip'
      active: 0, // 진행 중인 업로드 수
      state: 'open',
      createdAt: Date.now(),
    };
    await fsp.mkdir(deploy.dir, { recursive: true });
    this.deploys.set(id, deploy);
    return deploy;
  }

  getDeploy(id) {
    const deploy = this.deploys.get(id);
    return deploy && deploy.state === 'open' ? deploy : null;
  }

  async putFile(deploy, segments, source, declaredLength) {
    const { maxBytes, maxFiles } = this.config;
    if (deploy.mode === 'zip') throw new HttpError(409, 'err.mixedUpload');
    deploy.mode = 'files';

    const key = segments.join('/');
    const previous = deploy.files.get(key);
    if (previous === undefined && deploy.files.size >= maxFiles) {
      throw new HttpError(413, 'err.tooManyFiles', { max: maxFiles });
    }
    const tooLarge = () => new HttpError(413, 'err.tooLarge', { max: Math.floor(maxBytes / 1024 / 1024) });
    if (Number.isFinite(declaredLength) && deploy.bytes - (previous ?? 0) + declaredLength > maxBytes) {
      throw tooLarge();
    }
    // 여기서부터 기존 파일은 덮어쓰인다. 동시에 올라오는 다른 파일이 개수 한도를
    // 넘기지 못하도록 자리는 먼저 잡아 둔다.
    deploy.bytes -= previous ?? 0;
    deploy.files.set(key, 0);

    const target = path.join(deploy.dir, ...segments);
    let written = 0;
    const meter = new Transform({
      transform(chunk, _encoding, done) {
        written += chunk.length;
        deploy.bytes += chunk.length;
        done(deploy.bytes > maxBytes ? tooLarge() : null, chunk);
      },
    });

    deploy.active++;
    try {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await pipeline(source, meter, fs.createWriteStream(target));
      deploy.files.set(key, written);
    } catch (err) {
      // 실패한 파일은 흔적을 남기지 않는다.
      deploy.bytes -= written;
      deploy.files.delete(key);
      await fsp.rm(target, { force: true }).catch(() => {});
      throw err;
    } finally {
      deploy.active--;
    }
  }

  async putZip(deploy, source) {
    const { maxBytes, maxFiles } = this.config;
    if (deploy.mode !== null) throw new HttpError(409, 'err.mixedUpload');
    deploy.mode = 'zip';

    const zipPath = path.join(this.stagingDir, `${deploy.id}.zip`);
    let received = 0;
    const meter = new Transform({
      transform(chunk, _encoding, done) {
        received += chunk.length;
        const over = received > maxBytes;
        done(over ? new HttpError(413, 'err.tooLarge', { max: Math.floor(maxBytes / 1024 / 1024) }) : null, chunk);
      },
    });

    deploy.active++;
    try {
      await pipeline(source, meter, fs.createWriteStream(zipPath));
      for (const file of await extractZip(zipPath, deploy.dir, { maxBytes, maxFiles })) {
        deploy.files.set(file.path, file.size);
      }
      deploy.bytes = 0;
      for (const size of deploy.files.values()) deploy.bytes += size;
    } catch (err) {
      // 풀다가 실패했으면 처음 상태로 되돌려 다시 올릴 수 있게 한다.
      await removeDir(deploy.dir).catch(() => {});
      await fsp.mkdir(deploy.dir, { recursive: true });
      deploy.files.clear();
      deploy.bytes = 0;
      deploy.mode = null;
      throw err;
    } finally {
      deploy.active--;
      await fsp.rm(zipPath, { force: true }).catch(() => {});
    }
  }

  /** 올린 파일을 공개한다. { site, token }을 돌려주며 token은 새 사이트일 때만 있다. */
  async publish(deploy) {
    if (deploy.state !== 'open') throw new HttpError(409, 'err.deployDone');
    if (deploy.active > 0) throw new HttpError(409, 'err.stillUploading');
    if (deploy.files.size === 0) throw new HttpError(400, 'err.noFiles');
    deploy.state = 'publishing';

    const name = deploy.siteName ?? this.newName();
    if (!deploy.siteName) this.reserved.add(name);
    let instance = null;
    try {
      // "my-site/" 폴더째로 올렸다면 그 안쪽을 사이트 루트로 삼는다.
      let root = deploy.dir;
      for (let depth = 0; depth < 8; depth++) {
        const entries = await fsp.readdir(root, { withFileTypes: true });
        if (entries.length !== 1 || !entries[0].isDirectory()) break;
        root = path.join(root, entries[0].name);
      }
      const hasIndex = (await fsp.stat(path.join(root, 'index.html')).catch(() => null))?.isFile() ?? false;
      // index.html이 없어도 HTML 파일이 하나뿐이거나 README.md 등이 있으면 그 파일을 첫 화면으로 쓴다.
      const home = hasIndex ? null : await findHome(root);

      // 서버에서 실행할 앱이면 공개하기 전에 빌드하고 띄워 둔다. 이전 버전은 그동안 계속 서빙된다.
      const app = this.apps ? await detectApp(root) : null;
      if (app) {
        // 앱은 계정에 등록된 사이트에만, 배포를 요청한 사람 본인이 로그인해 있을 때만 올릴 수 있다.
        const requester = deploy.requester ?? deploy.owner;
        const owner = deploy.owner?.sub ?? this.getSite(name)?.owner ?? null;
        if (this.config.google && (!requester || !owner)) throw new HttpError(401, 'err.appNeedsLogin');
        await this.apps.build(name, deploy.id, root, app);
        instance = await this.apps.launch(name, deploy.id);
      }

      const result = await this.withLock(name, async () => {
        let site;
        let token = null;
        if (deploy.siteName) {
          site = this.getSite(name);
          if (!site) throw new HttpError(404, 'err.siteGone');
        } else {
          token = crypto.randomBytes(24).toString('base64url');
          site = { name, tokenHash: hashToken(token).toString('hex'), createdAt: Date.now() };
          if (deploy.access) site.access = deploy.access;
          if (deploy.owner) {
            Object.assign(site, {
              owner: deploy.owner.sub,
              ownerEmail: deploy.owner.email,
              ownerDomain: deploy.owner.domain ?? null,
            });
          }
        }

        const deploysDir = path.join(this.sitesDir, name, 'deploys');
        await fsp.mkdir(deploysDir, { recursive: true });
        await retryWhileBusy(() => fsp.rename(root, path.join(deploysDir, deploy.id)));

        const previousDeployId = site.deployId;
        const now = Date.now();
        const next = {
          ...site,
          deployId: deploy.id,
          updatedAt: now,
          expiresAt: this.config.ttlMs > 0 ? now + this.config.ttlMs : null,
          files: deploy.files.size,
          bytes: deploy.bytes,
          hasIndex,
          home,
          kind: app ? 'app' : 'static',
          app: app ? { type: app.type, deployId: deploy.id } : undefined,
          homeRules: HOME_RULES,
        };
        await this.saveSite(next);
        this.sites.set(name, next);

        if (app) {
          instance.site = next;
          const previous = this.apps.activate(instance);
          instance = null; // 이제 사이트가 쓰는 인스턴스다
          this.apps.retire(previous).catch(() => {});
        } else if (site.kind === 'app' && this.apps) {
          // 앱이던 사이트를 정적 사이트로 바꿨다.
          this.apps.remove(name).catch(() => {});
        }

        if (previousDeployId) {
          // 내려받는 중인 방문자가 있으면 지금은 못 지울 수 있다. 다음 시작 때 정리된다.
          removeDir(path.join(deploysDir, previousDeployId)).catch(() => {});
        }
        return { site: next, token };
      });

      this.deploys.delete(deploy.id);
      removeDir(deploy.dir).catch(() => {});
      return result;
    } catch (err) {
      if (instance) await this.apps.retire(instance).catch(() => {});
      // 파일이 일부 옮겨졌을 수 있으므로 이 배포는 이어서 쓸 수 없다.
      await this.discardDeploy(deploy);
      if (!deploy.siteName) await removeDir(path.join(this.sitesDir, name)).catch(() => {});
      throw err;
    } finally {
      this.reserved.delete(name);
    }
  }

  async discardDeploy(deploy) {
    deploy.state = 'discarded';
    this.deploys.delete(deploy.id);
    await removeDir(deploy.dir).catch(() => {});
  }

  /** 만료된 사이트와 방치된 배포를 지운다. */
  async sweep() {
    const now = Date.now();
    for (const site of [...this.sites.values()]) {
      if (site.expiresAt && site.expiresAt <= now) {
        await this.deleteSite(site.name).catch((err) => console.error(`만료된 사이트 삭제 실패 (${site.name}):`, err.message));
      }
    }
    for (const deploy of [...this.deploys.values()]) {
      if (deploy.state === 'open' && deploy.active === 0 && now - deploy.createdAt > STALE_DEPLOY_MS) {
        await this.discardDeploy(deploy);
      }
    }
    await this.apps?.sweep().catch((err) => console.error('앱 정리 실패:', err.message));
  }

  // ------------------------------------------------------------------ 내부

  /** site.json을 임시 파일에 쓴 뒤 바꿔치기해서, 쓰다 만 파일이 남지 않게 한다. */
  async saveSite(site) {
    const metaPath = path.join(this.sitesDir, site.name, 'site.json');
    await fsp.writeFile(`${metaPath}.tmp`, JSON.stringify(site, null, 2));
    await retryWhileBusy(() => fsp.rename(`${metaPath}.tmp`, metaPath));
  }

  /** 사이트가 쓰고 있거나 곧 쓸 이름인지. */
  hasName(name) {
    return this.sites.has(name) || this.reserved.has(name) || fs.existsSync(path.join(this.sitesDir, name));
  }

  newName() {
    return unusedName((name) => this.hasName(name) || this.isTaken(name));
  }

  /** 같은 사이트에 대한 작업을 순서대로 실행한다. */
  withLock(key, action) {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const run = previous.then(action);
    const tail = run.catch(() => {});
    this.locks.set(key, tail);
    tail.then(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    });
    return run;
  }
}

module.exports = { Store, ACCESS_LEVELS };
