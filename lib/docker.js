'use strict';

const http = require('node:http');

// 빌드 로그는 이만큼만 남긴다(실패했을 때 보여 줄 마지막 부분).
const BUILD_LOG_KEEP = 64 * 1024;
// 빌드 출력이 이보다 많으면 빌드를 멈춘다. 끝없이 출력하는 빌드가 finder를 붙잡지 못하게 한다.
const BUILD_OUTPUT_LIMIT = 50 * 1024 * 1024;
// Docker가 보내는 한 줄(JSON)의 최대 길이. 이보다 길면 버린다.
const MAX_LINE = 1024 * 1024;

class DockerError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'DockerError';
    this.status = status;
  }
}

/**
 * Docker Engine API를 유닉스 소켓으로 부르는 최소한의 클라이언트.
 * https://docs.docker.com/reference/api/engine/
 */
class Docker {
  constructor(socketPath = '/var/run/docker.sock') {
    this.socketPath = socketPath;
  }

  /**
   * 응답 본문을 Buffer로 받는다. 2xx가 아니면 DockerError.
   * onData를 주면 성공 응답의 본문은 모아 두지 않고 onData에만 넘긴다(빈 Buffer로 resolve).
   * onData가 Error를 돌려주면 요청을 끊고 그 오류로 reject한다.
   * totalTimeoutMs를 주면 응답이 계속 오더라도 그 시간이 지나면 끊는다.
   */
  request(method, apiPath, { body, headers = {}, timeoutMs = 60 * 1000, totalTimeoutMs = 0, onData } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined || Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
      const req = http.request({
        socketPath: this.socketPath,
        method,
        path: apiPath,
        headers: {
          host: 'docker',
          ...(payload ? { 'content-length': payload.length } : {}),
          ...(body !== undefined && !Buffer.isBuffer(body) ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
      }, (res) => {
        const chunks = [];
        const streaming = onData && res.statusCode >= 200 && res.statusCode < 300;
        res.on('data', (chunk) => {
          if (!streaming) {
            chunks.push(chunk);
            return;
          }
          const stop = onData(chunk);
          if (stop instanceof Error) req.destroy(stop);
        });
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          if (res.statusCode >= 200 && res.statusCode < 300) return resolve(buffer);
          let message = buffer.toString('utf8');
          try { message = JSON.parse(message).message || message; } catch { /* 문자열 응답 */ }
          reject(new DockerError(res.statusCode, message.trim()));
        });
        res.on('error', reject);
      });
      req.setTimeout(timeoutMs, () => req.destroy(new DockerError(504, `Docker API 응답 시간 초과: ${method} ${apiPath}`)));
      if (totalTimeoutMs) {
        const timer = setTimeout(() => req.destroy(new DockerError(504, `Docker API 시간 초과: ${method} ${apiPath}`)), totalTimeoutMs);
        req.on('close', () => clearTimeout(timer));
      }
      req.on('error', reject);
      req.end(payload);
    });
  }

  async json(method, apiPath, options) {
    const buffer = await this.request(method, apiPath, options);
    return buffer.length ? JSON.parse(buffer.toString('utf8')) : null;
  }

  async ping() {
    return (await this.request('GET', '/_ping', { timeoutMs: 5000 })).toString() === 'OK';
  }

  /**
   * 빌드 컨텍스트(tar)로 이미지를 만든다. { ok, log }를 돌려준다.
   * 빌드 실패(Dockerfile 오류, npm install 실패 등)는 예외가 아니라 ok: false다.
   */
  async build(tag, context, { timeoutMs, memory, cpus, cgroupParent, labels = {}, buildArgs = {} } = {}) {
    // version=1: 고전 빌더. Dockerfile 검사(lib/dockerfile.js)가 이 빌더의 문법을 기준으로 한다.
    const query = new URLSearchParams({ t: tag, rm: '1', forcerm: '1', pull: '0', version: '1' });
    if (memory) {
      query.set('memory', String(memory));
      query.set('memswap', String(memory)); // 스왑 없이
    }
    if (cpus) {
      query.set('cpuperiod', '100000');
      query.set('cpuquota', String(Math.round(cpus * 100000)));
    }
    if (cgroupParent) query.set('cgroupparent', cgroupParent);
    if (Object.keys(labels).length) query.set('labels', JSON.stringify(labels));
    if (Object.keys(buildArgs).length) query.set('buildargs', JSON.stringify(buildArgs));
    // 로그는 마지막 BUILD_LOG_KEEP만 남긴다. 출력을 통째로 모으면 빌드 하나로 finder의 메모리가 바닥난다.
    let log = '';
    let received = 0;
    let error = null;
    let pending = '';
    const keep = (text) => {
      log += text;
      if (log.length > BUILD_LOG_KEEP * 2) log = log.slice(-BUILD_LOG_KEEP);
    };
    const onData = (chunk) => {
      received += chunk.length;
      if (received > BUILD_OUTPUT_LIMIT) {
        return new DockerError(413, `빌드 출력이 너무 많아 중단했습니다 (${BUILD_OUTPUT_LIMIT / 1024 / 1024}MB 초과)`);
      }
      pending += chunk.toString('utf8');
      let newline;
      while ((newline = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (!line) continue;
        try {
          const message = JSON.parse(line);
          if (message.stream) keep(message.stream);
          if (message.status) keep(`${message.status}\n`);
          if (message.error) error = message.error;
        } catch { /* 줄이 잘려 온 경우는 무시 */ }
      }
      if (pending.length > MAX_LINE) pending = '';
      return null;
    };
    try {
      await this.request('POST', `/build?${query}`, {
        body: context,
        headers: { 'content-type': 'application/x-tar' },
        timeoutMs,
        totalTimeoutMs: timeoutMs,
        onData,
      });
    } catch (err) {
      if (!(err instanceof DockerError)) throw err;
      error = err.message;
    }
    if (log.length > BUILD_LOG_KEEP) log = log.slice(-BUILD_LOG_KEEP);
    if (error) log += `\n${error}\n`;
    return { ok: !error, log };
  }

  /** 없으면 null. */
  async inspectContainer(nameOrId) {
    try {
      return await this.json('GET', `/containers/${encodeURIComponent(nameOrId)}/json`);
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  async createContainer(name, spec) {
    const result = await this.json('POST', `/containers/create?name=${encodeURIComponent(name)}`, { body: spec });
    return result.Id;
  }

  async startContainer(id) {
    await this.request('POST', `/containers/${encodeURIComponent(id)}/start`).catch((err) => {
      if (err.status !== 304) throw err; // 이미 실행 중
    });
  }

  async stopContainer(id, seconds = 5) {
    await this.request('POST', `/containers/${encodeURIComponent(id)}/stop?t=${seconds}`, {
      timeoutMs: (seconds + 30) * 1000,
    }).catch((err) => {
      if (err.status !== 304 && err.status !== 404) throw err;
    });
  }

  async removeContainer(id) {
    await this.request('DELETE', `/containers/${encodeURIComponent(id)}?force=1&v=1`).catch((err) => {
      if (err.status !== 404) throw err;
    });
  }

  async listContainers(labels) {
    const filters = JSON.stringify({ label: labels });
    return this.json('GET', `/containers/json?all=1&filters=${encodeURIComponent(filters)}`);
  }

  async listImages(labels) {
    const filters = JSON.stringify({ label: labels });
    return this.json('GET', `/images/json?filters=${encodeURIComponent(filters)}`);
  }

  async removeImage(nameOrId) {
    await this.request('DELETE', `/images/${encodeURIComponent(nameOrId)}?force=1`).catch((err) => {
      if (err.status !== 404 && err.status !== 409) throw err;
    });
  }

  async imageExists(name) {
    try {
      await this.request('GET', `/images/${encodeURIComponent(name)}/json`);
      return true;
    } catch (err) {
      if (err.status === 404) return false;
      throw err;
    }
  }

  /** 컨테이너 로그 마지막 tail줄. stdout/stderr를 합친 텍스트. */
  async logs(id, tail = 200) {
    const buffer = await this.request('GET', `/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&timestamps=1&tail=${tail}`);
    return demux(buffer);
  }
}

/** TTY 없이 만든 컨테이너의 로그는 8바이트 머리말이 붙은 프레임으로 온다. */
function demux(buffer) {
  const parts = [];
  let offset = 0;
  while (offset + 8 <= buffer.length && buffer[offset] <= 2 && buffer.readUInt16BE(offset + 1) === 0) {
    const size = buffer.readUInt32BE(offset + 4);
    parts.push(buffer.subarray(offset + 8, offset + 8 + size));
    offset += 8 + size;
  }
  if (offset === 0) return buffer.toString('utf8');
  return Buffer.concat(parts).toString('utf8');
}

module.exports = { Docker, DockerError, demux, BUILD_LOG_KEEP, BUILD_OUTPUT_LIMIT };
