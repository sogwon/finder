'use strict';

/**
 * 클라이언트에게 보여 줄 수 있는 오류.
 * key는 번역 문구의 키(public/locales/*.json의 err.*)이고, 응답할 때 요청한 사람의 언어로 바꾼다.
 */
class HttpError extends Error {
  constructor(status, key, params = {}) {
    super(key);
    this.name = 'HttpError';
    this.status = status;
    this.key = key;
    this.params = params;
  }
}

module.exports = { HttpError };
