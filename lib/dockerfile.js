'use strict';

/**
 * 업로드된 Dockerfile이 다른 사이트의 이미지를 쓰지 않는지 확인한다.
 *
 * 같은 Docker를 쓰므로 FROM이나 COPY --from에 다른 앱의 이미지 이름(<ns>-app/...)이나
 * 이미지 ID 앞부분을 쓰면, 그 사이트의 원본과 설치된 파일을 읽을 수 있다.
 * 변수(ARG)는 기본값으로 풀어서 확인하고, 풀 수 없는 변수가 남으면 거부한다.
 */

/** 줄 이어 쓰기와 주석을 처리해 [{ instruction, args }] 목록으로 만든다. */
function parseInstructions(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  // 맨 위의 파서 지시문(# escape=`)으로 줄 이어 쓰기 문자를 바꿀 수 있다.
  let escape = '\\';
  for (const line of lines) {
    const directive = /^#\s*([A-Za-z]+)\s*=\s*(\S+)\s*$/.exec(line);
    if (!directive) break;
    if (directive[1].toLowerCase() === 'escape') escape = directive[2];
  }

  const instructions = [];
  let current = '';
  for (const raw of lines) {
    const trimmed = raw.trim();
    // 주석 줄은 이어 쓰는 도중이라도 건너뛴다(Docker와 같다).
    if (trimmed.startsWith('#')) continue;
    if (!current && !trimmed) continue;
    const continued = trimmed.endsWith(escape);
    current += `${continued ? trimmed.slice(0, -escape.length) : trimmed} `;
    if (continued) continue;
    const match = /^(\S+)\s*(.*)$/.exec(current.trim());
    if (match) instructions.push({ instruction: match[1].toUpperCase(), args: match[2] });
    current = '';
  }
  if (current.trim()) {
    const match = /^(\S+)\s*(.*)$/.exec(current.trim());
    if (match) instructions.push({ instruction: match[1].toUpperCase(), args: match[2] });
  }
  return instructions;
}

const unquote = (value) => value.replace(/^(["'])(.*)\1$/, '$2');

/** $VAR, ${VAR}, ${VAR:-기본값}을 args로 푼다. 풀 수 없으면 null. */
function expand(value, args) {
  let unresolved = false;
  const result = value.replace(/\$(?:\{([A-Za-z_]\w*)(?::?([-+])([^}]*))?\}|([A-Za-z_]\w*))/g,
    (whole, braced, op, word, bare) => {
      const name = braced || bare;
      const has = Object.prototype.hasOwnProperty.call(args, name) && args[name] !== '';
      if (op === '-') return has ? args[name] : word;
      if (op === '+') return has ? word : '';
      if (!has) {
        unresolved = true;
        return '';
      }
      return args[name];
    });
  return unresolved || result.includes('$') ? null : result;
}

/** 이미지 참조가 이 finder의 앱 이미지나 이미지 ID를 가리키는지. */
function isForbiddenImage(ref, namespace) {
  let name = ref.toLowerCase();
  name = name.replace(/^(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)\//, '').replace(/^library\//, '');
  if (name.split(/[/:@]/).includes(`${namespace}-app`)) return true;
  // 이미지 ID(전체 또는 앞부분). Docker는 4자 이상의 ID 앞부분으로도 이미지를 찾는다.
  return /^(?:sha256:)?[0-9a-f]{4,64}$/.test(name.replace(/:latest$/, ''));
}

/**
 * Dockerfile을 확인한다. 문제가 없으면 null, 있으면 사용자에게 보여 줄 설명.
 */
function checkDockerfile(text, namespace) {
  const globalArgs = {};
  const stages = [];
  let inStage = false;
  let stageArgs = {};
  for (const { instruction, args } of parseInstructions(text)) {
    if (instruction === 'ARG') {
      for (const part of args.split(/\s+/).filter(Boolean)) {
        const eq = part.indexOf('=');
        const name = eq === -1 ? part : part.slice(0, eq);
        const value = eq === -1 ? (globalArgs[name] ?? '') : unquote(part.slice(eq + 1));
        if (inStage) stageArgs[name] = eq === -1 ? (globalArgs[name] ?? '') : expand(value, { ...globalArgs, ...stageArgs }) ?? '';
        else globalArgs[name] = expand(value, globalArgs) ?? '';
      }
      continue;
    }
    if (instruction === 'FROM') {
      const words = args.split(/\s+/).filter((word) => word && !word.startsWith('--'));
      const image = words[0] ? expand(words[0], globalArgs) : null;
      if (!image) return `FROM ${args}: 기본값 없는 변수가 들어 있어 확인할 수 없습니다. 이미지 이름을 직접 쓰세요.`;
      const known = stages.some((stage) => stage === image.toLowerCase());
      if (!known && isForbiddenImage(image, namespace)) {
        return `FROM ${args}: 이 서버의 다른 앱 이미지나 이미지 ID는 쓸 수 없습니다.`;
      }
      const alias = words[1]?.toUpperCase() === 'AS' ? words[2]?.toLowerCase() : null;
      stages.push(alias ?? `#${stages.length}`);
      inStage = true;
      stageArgs = {};
      continue;
    }
    if (instruction === 'COPY' || instruction === 'ADD' || instruction === 'RUN') {
      for (const flag of args.match(/--[a-z-]+=\S+/gi) || []) {
        // COPY --from=이름 과 RUN --mount=...,from=이름
        const from = /^--from=(\S+)$/i.exec(flag)?.[1] ?? /(?:^--mount=|,)from=([^,\s]+)/i.exec(flag)?.[1];
        if (!from) continue;
        const value = expand(from, { ...globalArgs, ...stageArgs });
        if (!value) return `${instruction} ${flag}: 기본값 없는 변수가 들어 있어 확인할 수 없습니다.`;
        const lower = value.toLowerCase();
        const isStage = stages.includes(lower) || (/^\d+$/.test(lower) && Number(lower) < stages.length);
        if (!isStage && isForbiddenImage(value, namespace)) {
          return `${instruction} ${flag}: 이 서버의 다른 앱 이미지나 이미지 ID는 쓸 수 없습니다.`;
        }
      }
    }
  }
  return null;
}

module.exports = { checkDockerfile, parseInstructions, isForbiddenImage };
