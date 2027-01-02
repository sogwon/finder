'use strict';

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { HttpError } = require('./errors');

// 헷갈리는 글자(0·o, 1·l·i)와, 우연히 단어가 만들어지지 않도록 모음을 뺐다.
// 사이트 이름에는 항상 하이픈이 들어가므로(sunny-otter-42) 서로 겹치지 않는다.
const ALPHABET = '23456789bcdfghjkmnpqrstvwxyz';
const CODE_LENGTH = 6;
const CODE_PATTERN = new RegExp(`^[${ALPHABET}]{${CODE_LENGTH},}$`);
const MAX_URL = 4096;
const MAX_PER_ACCOUNT = 500;

const generateCode = (length) => Array.from({ length }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');

/**
 * 짧은 URL이 보낼 주소를 확인하고 표준형으로 바꾼다.
 * Location 헤더에 그대로 들어가므로 http(s)의 완전한 주소만 받는다(javascript:, data: 등은 거절).
 * "https://google.com@evil.com"처럼 다른 곳으로 보이게 하는 계정 정보도 받지 않는다.
 */
function normalizeTarget(raw) {
  const bad = () => new HttpError(400, 'err.badUrl');
  // 주소 해석기는 탭·줄바꿈을 조용히 지우므로 먼저 거절한다.
  if (typeof raw !== 'string' || raw.length > MAX_URL || /[\u0000-\u001f\u007f]/.test(raw)) throw bad();
  if (!/^\s*https?:\/\//i.test(raw)) throw bad();
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw bad();
  }
  if (url.username || url.password || url.href.length > MAX_URL) throw bad();
  return url.href;
}

/**
 * 짧은 URL. 하나가 <dataDir>/links/<code>.json 파일 하나다.
 * isTaken(code)는 그 코드를 이미 사이트 이름으로 쓰고 있는지 알려 준다.
 */
class Links {
  constructor(config, { isTaken = () => false } = {}) {
    this.config = config;
    this.isTaken = isTaken;
    this.dir = path.join(config.dataDir, 'links');
    this.links = new Map();
  }

  file(code) {
    return path.join(this.dir, `${code}.json`);
  }

  async init() {
    await fsp.mkdir(this.dir, { recursive: true });
    for (const name of await fsp.readdir(this.dir)) {
      const code = name.replace(/\.json$/, '');
      if (!name.endsWith('.json') || !CODE_PATTERN.test(code)) continue;
      try {
        const link = JSON.parse(await fsp.readFile(this.file(code), 'utf8'));
        if (link.code !== code) continue;
        this.links.set(code, { ...link, target: normalizeTarget(link.target) });
      } catch (err) {
        console.error(`짧은 URL을 읽지 못했습니다 (${code}):`, err.message);
      }
    }
    await this.sweep();
  }

  get(code) {
    const link = this.links.get(code);
    return link && !(link.expiresAt && link.expiresAt <= Date.now()) ? link : null;
  }

  /** 계정이 만든 짧은 URL(최근에 만든 순). */
  ownedBy(sub) {
    return [...this.links.values()]
      .filter((link) => link.owner === sub && this.get(link.code))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** 이 계정이 만들 수 있는 짧은 URL인지 확인하고, 표준형 주소를 돌려준다. */
  check(rawTarget, user) {
    const target = normalizeTarget(rawTarget);
    if (this.ownedBy(user.sub).length >= MAX_PER_ACCOUNT) {
      throw new HttpError(409, 'err.tooManyLinks', { max: MAX_PER_ACCOUNT });
    }
    return target;
  }

  async create(rawTarget, user) {
    const target = this.check(rawTarget, user);
    let code;
    for (let attempt = 0; ; attempt++) {
      code = generateCode(CODE_LENGTH + Math.floor(attempt / 20));
      if (!this.links.has(code) && !this.isTaken(code)) break;
    }
    const now = Date.now();
    const link = {
      code,
      target,
      owner: user.sub,
      ownerEmail: user.email,
      ownerDomain: user.domain ?? null,
      createdAt: now,
      expiresAt: this.config.ttlMs > 0 ? now + this.config.ttlMs : null,
    };
    this.links.set(code, link); // 저장하는 동안 같은 코드가 또 나오지 않게 먼저 잡아 둔다
    try {
      await fsp.writeFile(`${this.file(code)}.tmp`, JSON.stringify(link, null, 2));
      await fsp.rename(`${this.file(code)}.tmp`, this.file(code));
    } catch (err) {
      this.links.delete(code);
      await fsp.rm(`${this.file(code)}.tmp`, { force: true }).catch(() => {});
      throw err;
    }
    return link;
  }

  async delete(code) {
    await fsp.rm(this.file(code), { force: true });
    this.links.delete(code);
  }

  /** 만료된 짧은 URL을 지운다. */
  async sweep() {
    for (const code of [...this.links.keys()]) {
      if (this.get(code)) continue;
      await this.delete(code).catch((err) => console.error(`만료된 짧은 URL 삭제 실패 (${code}):`, err.message));
    }
  }
}

module.exports = { Links, normalizeTarget, MAX_PER_ACCOUNT };
