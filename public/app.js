(() => {
  'use strict';

  const STORAGE_KEY = 'finder.sites.v1';
  const CONCURRENCY = 6;
  const IGNORED = new Set([
    '.git', '.svn', '.hg', '.ds_store', '__macosx', 'thumbs.db', 'desktop.ini', 'node_modules',
  ]);

  const $ = (id) => document.getElementById(id);
  const dropzone = $('dropzone');
  const bar = $('bar');
  const barFill = $('bar-fill');
  const inputFolder = $('input-folder');
  const inputFile = $('input-file');
  const accessPick = $('access-pick');
  const accessSelect = $('access-select');

  // 서버가 페이지에 넣어 준 값: 고른 언어, 그 언어의 문구, 로그인한 사람의 페이지 토큰.
  const BOOT = JSON.parse($('boot').textContent);
  const LANG = BOOT.lang;

  let config = { maxBytes: Infinity, maxFiles: Infinity, ttlHours: 0, accessOptions: ['public'] };
  let target = null; // 업데이트할 사이트 { name, token, ... }
  let job = null; // 진행 중인 배포 { xhrs, cancelled }
  let user = null; // 로그인한 사용자 { email, name }
  let login = { available: false, required: false };
  let accountSites = []; // 로그인한 계정에 연결된 사이트(서버에서 받아 온다)
  let links = []; // 로그인한 계정이 만든 짧은 URL

  class Cancelled extends Error {}

  // ----------------------------------------------------------------- 문구

  /** 문구를 가져와 {자리표시자}를 채운다. */
  function t(key, params = {}) {
    const template = BOOT.messages[key] ?? key;
    return template.replace(/\{([a-z]+)\}/g, (placeholder, name) => (name in params ? String(params[name]) : placeholder));
  }

  // ------------------------------------------------------------ 표시 형식
  // 숫자·용량·시간은 번역 문구에 넣지 않고 브라우저의 Intl로 언어에 맞게 만든다.

  const formatNumber = (value) => value.toLocaleString(LANG);

  function formatUnit(value, unit, unitDisplay = 'short') {
    try {
      return new Intl.NumberFormat(LANG, { style: 'unit', unit, unitDisplay, maximumFractionDigits: 1 }).format(value);
    } catch {
      return `${formatNumber(value)} ${unit}`; // unit 형식을 지원하지 않는 오래된 브라우저
    }
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return formatUnit(bytes, 'byte');
    if (bytes < 1024 * 1024) return formatUnit(bytes / 1024, 'kilobyte');
    return formatUnit(bytes / 1024 / 1024, 'megabyte');
  }

  const relative = new Intl.RelativeTimeFormat(LANG, { numeric: 'auto' });

  /** "3분 전", "3년 후"처럼 지금을 기준으로 한 시각. */
  function formatWhen(time) {
    const seconds = (time - Date.now()) / 1000;
    const size = Math.abs(seconds);
    const sign = seconds < 0 ? -1 : 1;
    if (size < 60) return relative.format(0, 'second');
    if (size < 3600) return relative.format(sign * Math.round(size / 60), 'minute');
    if (size < 2 * 86400) return relative.format(sign * Math.round(size / 3600), 'hour');
    if (size < 365 * 86400) return relative.format(sign * Math.round(size / 86400), 'day');
    return relative.format(sign * Math.round(size / 86400 / 365 * 10) / 10, 'year');
  }

  function formatExpiry(time) {
    if (!time) return t('site.noExpiry');
    if (time <= Date.now()) return t('site.expired');
    return t('site.expires', { when: formatWhen(time) });
  }

  function formatRetention(hours) {
    if (!hours) return t('limits.noExpiry');
    let duration;
    if (hours < 1) duration = formatUnit(Math.round(hours * 60), 'minute', 'long');
    else if (hours % (365 * 24) === 0) duration = formatUnit(hours / 365 / 24, 'year', 'long');
    else if (hours % 24 === 0) duration = formatUnit(hours / 24, 'day', 'long');
    else duration = formatUnit(hours, 'hour', 'long');
    return t('limits.retention', { duration });
  }

  const siteSummary = (site) => [
    ...(site.kind === 'app' ? [t('site.app')] : []),
    t('site.files', { count: formatNumber(site.files) }),
    formatBytes(site.bytes),
  ].join(' · ');

  /** 화면에 보여 줄 주소: 프로토콜과 끝의 슬래시를 뗀다. */
  const displayUrl = (url) => url.replace(/^https?:\/\//, '').replace(/\/$/, '');

  // ------------------------------------------------------------ 서버 통신

  async function api(method, url, { json, token } = {}) {
    const headers = {};
    if (json !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    // 로그인 세션은 이 토큰을 함께 보내야 인정된다(같은 주소 아래 업로드된 사이트의 스크립트는 이 값을 모른다).
    if (BOOT.pageToken) headers['X-Finder-Page'] = BOOT.pageToken;
    let response;
    try {
      response = await fetch(url, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
    } catch {
      throw new Error(t('error.network'));
    }
    const data = response.status === 204 ? {} : await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || t('error.request', { status: response.status }));
      error.status = response.status;
      error.log = data.log || ''; // 앱 빌드·시작 실패 로그
      throw error;
    }
    return data;
  }

  function upload(current, url, file, { onProgress, onSent }) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      current.xhrs.add(xhr);
      xhr.open('PUT', url);
      xhr.responseType = 'json';
      xhr.upload.onprogress = (event) => onProgress(event.loaded);
      xhr.upload.onload = () => onSent?.();
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress(file.size);
          resolve(xhr.response);
        } else {
          reject(new Error(xhr.response?.error || t('error.request', { status: xhr.status })));
        }
      };
      xhr.onerror = () => reject(new Error(t('error.connectionLost')));
      xhr.onabort = () => reject(new Cancelled());
      xhr.onloadend = () => current.xhrs.delete(xhr);
      xhr.send(file);
    });
  }

  // ---------------------------------------------------------- 파일 모으기

  const isIgnored = (path) => path.split('/').some((part) => IGNORED.has(part.toLowerCase()));

  async function walk(entry, out) {
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      out.push({ path: entry.fullPath.replace(/^\/+/, ''), file });
    } else if (entry.isDirectory) {
      if (IGNORED.has(entry.name.toLowerCase())) return;
      const reader = entry.createReader();
      for (;;) {
        // readEntries는 한 번에 일부만 돌려주므로 빈 배열이 나올 때까지 부른다.
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (batch.length === 0) break;
        for (const child of batch) await walk(child, out);
      }
    }
  }

  async function filesFromDrop(dataTransfer) {
    // DataTransfer는 이벤트 핸들러가 끝나면 비워지므로 await 전에 모두 꺼내 둔다.
    const plainFiles = [...dataTransfer.files];
    const entries = [...dataTransfer.items]
      .filter((item) => item.kind === 'file')
      .map((item) => (item.webkitGetAsEntry ? item.webkitGetAsEntry() : null))
      .filter(Boolean);
    if (entries.length === 0) return plainFiles.map((file) => ({ path: file.name, file }));
    const out = [];
    for (const entry of entries) await walk(entry, out);
    return out;
  }

  const filesFromInput = (input) =>
    [...input.files].map((file) => ({ path: file.webkitRelativePath || file.name, file }));

  // ------------------------------------------------------------ 화면 상태

  function setState(state) {
    dropzone.dataset.state = state;
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function showIdle() {
    const locked = login.required && !user && !target;
    $('target').hidden = !target;
    if (target) {
      // "{name} 업데이트" 문구에서 이름만 굵게 넣는다(언어마다 이름의 위치가 다르다).
      const [before, after = ''] = t('update.banner').split('{name}');
      const name = element('b', '', target.name);
      name.dir = 'ltr';
      $('target-label').replaceChildren(before, name, after);
    }
    $('idle-title').textContent = t(target ? 'drop.titleUpdate' : locked ? 'drop.titleLocked' : 'drop.title');
    $('idle-sub').textContent = t(locked ? 'drop.subLocked' : 'drop.sub');
    $('idle-actions').hidden = locked;
    $('idle-login').hidden = !locked;
    // 공개 범위는 계정에 등록되는 새 사이트를 만들 때만 고른다(업데이트는 원래 범위를 유지한다).
    accessPick.hidden = !canChooseAccess() || Boolean(target);
    renderLimits();
    setState('idle');
    renderSites();
  }

  function showError(message, title = t('error.deployTitle'), log = '') {
    $('error-title').textContent = title;
    $('error-detail').textContent = message;
    $('error-log').textContent = log;
    $('error-log').hidden = !log;
    setState('error');
  }

  function showProgress(title, detail, ratio) {
    $('upload-title').textContent = title;
    $('upload-detail').textContent = detail;
    bar.classList.toggle('indeterminate', ratio === null);
    if (ratio !== null) {
      const percent = Math.round(ratio * 100);
      barFill.style.width = `${percent}%`;
      bar.setAttribute('aria-valuenow', String(percent));
    } else {
      bar.removeAttribute('aria-valuenow');
    }
  }

  function showDone(site, updated) {
    $('done-title').textContent = t(updated ? 'done.updated' : 'done.deployed');
    $('done-url').textContent = displayUrl(site.url);
    $('done-url').href = site.url;
    $('done-open').href = site.url;
    $('done-detail').textContent = `${siteSummary(site)} · ${formatExpiry(site.expiresAt)}`;
    $('done-warn').hidden = site.hasIndex || Boolean(site.home) || site.kind === 'app';
    $('done-copy').dataset.url = site.url;
    $('done-copy').textContent = t('done.copyUrl');
    setState('done');
  }

  // ---------------------------------------------------------- 공개 범위

  const ACCESS_LEVELS = ['public', 'domain', 'private'];
  // 공개 범위별로 누가 볼 수 있는지 알려 주는 문구
  const VIEWERS = { public: 'limits.publicView', domain: 'limits.domainOnly', private: 'limits.privateOnly' };

  /** 로그인한 계정의 사이트만 도메인 제한·비공개로 둘 수 있다. */
  const canChooseAccess = () => Boolean(user) && config.accessOptions.length > 1;

  /** 선택된 공개 범위의 색을 입힌다(data-access). */
  function paintAccess(select) {
    select.dataset.access = select.value;
  }

  /**
   * 삭제 확인 팝업. 주소에서 도메인 뒤의 경로를 그대로 입력해야 삭제 버튼이 켜진다.
   * 삭제까지 팝업에서 하고, 지웠으면(이미 없던 사이트 포함) true.
   */
  function confirmDelete(site) {
    const dialog = $('delete-dialog');
    const form = $('delete-form');
    const input = $('delete-dialog-input');
    const ok = $('delete-dialog-ok');
    const cancel = $('delete-dialog-cancel');
    const error = $('delete-dialog-error');

    const [before, after = ''] = t('sites.deleteBody').split('{name}');
    const bold = element('b', '', site.name);
    bold.dir = 'ltr';
    $('delete-dialog-body').replaceChildren(before, bold, after);
    const url = new URL(site.url || `/${site.name}/`, location.origin);
    $('delete-dialog-url').replaceChildren(`${url.origin}/`, element('b', '', site.name), '/');
    input.value = '';
    input.placeholder = site.name;
    error.hidden = true;
    ok.disabled = true;
    ok.textContent = t('sites.delete');
    cancel.disabled = false;

    // 앞뒤 공백과 슬래시는 무시한다("/name/"도 받는다).
    const matches = () => input.value.trim().replace(/^\/+|\/+$/g, '') === site.name;
    let busy = false;
    let deleted = false;

    return new Promise((resolve) => {
      const onInput = () => { ok.disabled = busy || !matches(); };
      const onCancel = (event) => { if (busy) event.preventDefault(); };
      const close = () => dialog.close();
      const onSubmit = async (event) => {
        event.preventDefault();
        if (busy || !matches()) return;
        busy = true;
        ok.disabled = true;
        cancel.disabled = true;
        input.readOnly = true;
        ok.textContent = t('sites.deleting');
        error.hidden = true;
        try {
          await api('DELETE', `/api/sites/${site.name}`, { token: site.token });
          deleted = true;
        } catch (failure) {
          // 이미 없거나 이 브라우저에 권한이 없는 사이트는 목록에서만 지운다.
          deleted = failure.status === 404 || failure.status === 403;
          if (!deleted) {
            error.textContent = failure.message;
            error.hidden = false;
          }
        }
        busy = false;
        input.readOnly = false;
        cancel.disabled = false;
        ok.textContent = t('sites.delete');
        if (deleted) close();
        else onInput();
      };
      input.addEventListener('input', onInput);
      dialog.addEventListener('cancel', onCancel);
      cancel.addEventListener('click', close);
      form.addEventListener('submit', onSubmit);
      dialog.addEventListener('close', () => {
        input.removeEventListener('input', onInput);
        dialog.removeEventListener('cancel', onCancel);
        cancel.removeEventListener('click', close);
        form.removeEventListener('submit', onSubmit);
        resolve(deleted);
      }, { once: true });
      dialog.showModal();
      input.focus();
    });
  }

  /** 공개 범위 확인 팝업. 바꾸기로 하면 true. */
  function confirmAccessChange(name, from, to) {
    const dialog = $('access-dialog');
    const [before, after = ''] = t('access.confirmBody').split('{name}');
    const bold = element('b', '', name);
    bold.dir = 'ltr';
    $('access-dialog-body').replaceChildren(before, bold, after);
    for (const [id, level] of [['access-dialog-from', from], ['access-dialog-to', to]]) {
      $(id).textContent = t(`access.${level}`);
      $(id).dataset.access = level;
    }
    $('access-dialog-note').textContent = t(VIEWERS[to]);
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise((resolve) => {
      dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
    });
  }

  function accessSelectFor(current) {
    const select = element('select', 'access-select');
    select.setAttribute('aria-label', t('access.label'));
    select.autocomplete = 'off';
    for (const level of ACCESS_LEVELS) {
      if (!config.accessOptions.includes(level) && level !== current) continue;
      const option = element('option', '', t(`access.${level}`));
      option.value = level;
      option.selected = level === current;
      option.disabled = !config.accessOptions.includes(level);
      select.append(option);
    }
    paintAccess(select);
    return select;
  }

  function renderAccessPick() {
    const previous = accessSelect.value;
    const fallback = config.siteAccess === 'domain' ? 'domain' : 'public';
    const fresh = accessSelectFor(config.accessOptions.includes(previous) ? previous : fallback);
    accessSelect.replaceChildren(...fresh.children);
    paintAccess(accessSelect);
  }

  /** 드롭 박스 아래 안내. 열람 범위는 공개 범위를 고를 수 있으면 고른 값을 따른다. */
  function renderLimits() {
    if (!config.loaded) return; // 서버 설정을 받기 전에는 비워 둔다
    const access = accessPick.hidden ? (config.siteAccess === 'domain' ? 'domain' : null) : accessSelect.value;
    const viewers = VIEWERS[access];
    $('limits').textContent = [
      login.required && !user ? t('limits.loginRequired') : null, // 로그인한 뒤에는 필요 없는 안내
      viewers ? t(viewers) : null,
      formatRetention(config.ttlHours),
      t('limits.maxSize', { size: formatBytes(config.maxBytes) }),
    ].filter(Boolean).join(' · ');
  }
  accessSelect.addEventListener('change', () => {
    paintAccess(accessSelect);
    renderLimits();
  });

  // -------------------------------------------------------------- 배포

  async function deploy(collect) {
    if (job) return;
    if (login.required && !user && !target) {
      showError(t('err.loginToDeploy'), t('error.loginTitle'));
      return;
    }
    const current = { xhrs: new Set(), cancelled: false };
    const updating = target;
    job = current;
    showProgress(t('upload.checking'), ' ', null);
    setState('uploading');
    renderSites();

    let deployId = null;
    try {
      const files = (await collect()).filter(({ path }) => !isIgnored(path));
      if (current.cancelled) throw new Cancelled();
      if (files.length === 0) throw new Error(t('err.noFiles'));

      const isZip = files.length === 1 && /\.zip$/i.test(files[0].path);
      const totalBytes = files.reduce((sum, { file }) => sum + file.size, 0);
      if (!isZip && files.length > config.maxFiles) {
        throw new Error(t('error.tooManyFiles', { count: formatNumber(files.length), max: formatNumber(config.maxFiles) }));
      }
      if (totalBytes > config.maxBytes) {
        throw new Error(t('error.tooLarge', { size: formatBytes(totalBytes), max: formatBytes(config.maxBytes) }));
      }

      const created = await api('POST', '/api/deploys', {
        json: updating ? { site: updating.name } : canChooseAccess() ? { access: accessSelect.value } : {},
        token: updating?.token,
      });
      deployId = created.id;
      if (current.cancelled) throw new Cancelled();

      const loaded = new Array(files.length).fill(0);
      let finished = 0;
      let frame = 0;
      let sending = true;
      const render = () => {
        frame = 0;
        if (job !== current || !sending) return;
        const sent = loaded.reduce((sum, bytes) => sum + bytes, 0);
        const size = `${formatBytes(sent)} / ${formatBytes(totalBytes)}`;
        const detail = isZip ? size : `${formatNumber(finished)} / ${formatNumber(files.length)} · ${size}`;
        showProgress(t('upload.uploading'), detail, totalBytes ? Math.min(1, sent / totalBytes) : finished / files.length);
      };
      const schedule = () => {
        if (!frame) frame = requestAnimationFrame(render);
      };
      render();

      if (isZip) {
        await upload(current, `/api/deploys/${deployId}/zip`, files[0].file, {
          onProgress: (bytes) => { loaded[0] = bytes; schedule(); },
          onSent: () => {
            sending = false;
            showProgress(t('upload.extracting'), files[0].file.name, null);
          },
        });
      } else {
        let next = 0;
        const worker = async () => {
          while (next < files.length) {
            if (current.cancelled) throw new Cancelled();
            const index = next++;
            const { path, file } = files[index];
            await upload(current, `/api/deploys/${deployId}/files?path=${encodeURIComponent(path)}`, file, {
              onProgress: (bytes) => { loaded[index] = Math.min(bytes, file.size); schedule(); },
            });
            finished++;
            schedule();
          }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, worker));
      }

      sending = false;
      // 서버에서 실행할 앱(package.json, Dockerfile)은 빌드하느라 시간이 걸린다.
      const looksLikeApp = config.apps && files.some(({ path }) => /^([^/]+\/)?(package\.json|Dockerfile)$/.test(path));
      showProgress(t(looksLikeApp ? 'upload.buildingApp' : 'upload.publishing'), ' ', null);
      const site = await api('POST', `/api/deploys/${deployId}/publish`);
      deployId = null;

      rememberSite({ ...site, token: site.token || updating?.token });
      target = null;
      showDone(site, Boolean(updating));
      renderSites();
    } catch (error) {
      for (const xhr of [...current.xhrs]) xhr.abort();
      if (deployId) api('DELETE', `/api/deploys/${deployId}`).catch(() => {});
      if (error instanceof Cancelled || current.cancelled) {
        showIdle();
      } else {
        if (updating && (error.status === 404 || error.status === 403)) {
          forgetSite(updating.name);
          target = null;
          renderSites();
        }
        showError(error.message, undefined, error.log);
      }
    } finally {
      job = null;
      renderSites(); // 배포 중 잠가 둔 버튼을 다시 푼다.
    }
  }

  // ----------------------------------------------------------- 내 사이트

  function localSites() {
    try {
      const list = JSON.parse(localStorage.getItem(STORAGE_KEY));
      return Array.isArray(list) ? list.filter((site) => site && site.name && site.token) : [];
    } catch {
      return [];
    }
  }

  function saveLocalSites(list) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    } catch { /* 저장소를 쓸 수 없으면 목록 없이 동작한다 */ }
  }

  /**
   * 화면에 보여 줄 목록.
   * 로그인했으면 그 계정에 연결된 사이트만, 로그인하지 않았으면 이 브라우저에서
   * 로그인 없이 배포한 사이트만 보여 준다. 둘을 섞지 않는다.
   */
  function loadSites() {
    const sites = user ? accountSites : localSites();
    return [...sites].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function rememberSite(site) {
    if (user && site.claimed) {
      // 계정에 연결된 사이트는 로그인으로 관리하므로 이 브라우저에 토큰을 남기지 않는다.
      const { token, ...info } = site;
      accountSites = [info, ...accountSites.filter((other) => other.name !== site.name)];
      saveLocalSites(localSites().filter((other) => other.name !== site.name));
    } else if (site.token) {
      saveLocalSites([site, ...localSites().filter((other) => other.name !== site.name)]);
    }
  }

  function forgetSite(name) {
    saveLocalSites(localSites().filter((site) => site.name !== name));
    accountSites = accountSites.filter((site) => site.name !== name);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 보안 컨텍스트(https, localhost)가 아니면 clipboard API를 쓸 수 없다.
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      document.body.append(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
  }

  function flashCopied(button) {
    const label = button.dataset.label || (button.dataset.label = button.textContent);
    button.textContent = t('common.copied');
    setTimeout(() => { button.textContent = label; }, 1500);
  }

  function siteRow(site) {
    const row = element('li', 'site');
    if (target?.name === site.name) row.classList.add('is-target');

    const main = element('div', 'site-main');
    const link = element('a', 'site-link', displayUrl(site.url));
    link.href = site.url;
    link.target = '_blank';
    link.rel = 'noopener';
    link.dir = 'ltr';
    const meta = element('p', 'site-meta', [
      siteSummary(site),
      t('site.updated', { when: formatWhen(site.updatedAt) }),
      formatExpiry(site.expiresAt),
    ].join(' · '));
    main.append(link, meta);

    const actions = element('div', 'site-actions');
    const copy = element('button', 'btn btn-small', t('common.copy'));
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      await copyText(site.url);
      flashCopied(copy);
    });

    const update = element('button', 'btn btn-small', t('sites.update'));
    update.type = 'button';
    update.disabled = Boolean(job);
    update.addEventListener('click', () => {
      if (job) return;
      target = site;
      showIdle();
      dropzone.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });

    // 팝업에서 주소의 경로(사이트 이름)를 직접 입력해야 지워진다.
    const remove = element('button', 'btn btn-small', t('sites.delete'));
    remove.type = 'button';
    remove.addEventListener('click', async () => {
      if (!(await confirmDelete(site))) return;
      forgetSite(site.name);
      if (target?.name === site.name) {
        target = null;
        if (dropzone.dataset.state === 'idle') showIdle();
      }
      renderSites();
    });

    // 계정에 등록된 사이트는 여기서 공개 범위를 바꿀 수 있다.
    if (user && site.claimed && config.accessOptions.length > 1) {
      const select = accessSelectFor(site.access || 'public');
      select.classList.add('site-access');
      select.disabled = Boolean(job);
      select.addEventListener('change', async () => {
        const wanted = select.value;
        const before = site.access || 'public';
        // 팝업에서 확인하기 전까지는 원래 값으로 둔다.
        select.value = before;
        if (!(await confirmAccessChange(site.name, before, wanted))) return;
        select.value = wanted;
        paintAccess(select);
        select.disabled = true;
        try {
          const info = await api('PATCH', `/api/sites/${site.name}`, { json: { access: wanted } });
          Object.assign(site, info);
          accountSites = accountSites.map((other) => (other.name === info.name ? { ...other, ...info } : other));
        } catch (error) {
          select.value = before;
          paintAccess(select);
          showError(error.message, t('access.failedTitle'));
        } finally {
          select.disabled = Boolean(job);
        }
      });
      actions.append(select);
    }
    actions.append(copy, update, remove);
    row.append(main, actions);
    return row;
  }

  function renderSites() {
    const sites = loadSites();
    $('sites').hidden = sites.length === 0;
    $('sites-note').textContent = user
      ? t('sites.noteAccount', { email: user.email })
      : t(login.available ? 'sites.noteLocalLogin' : 'sites.noteLocal');
    $('site-list').replaceChildren(...sites.map(siteRow));
  }

  // ---------------------------------------------------------------- 탭
  // 고른 탭은 주소에 남긴다(/#links). 새로고침해도 유지되고, 링크로 공유할 수 있다.

  const LINKS_HASH = '#links';

  function showTab(name) {
    const onLinks = name === 'links' && !$('tabs').hidden;
    for (const [tab, panel, selected] of [['tab-sites', 'panel-sites', !onLinks], ['tab-links', 'panel-links', onLinks]]) {
      $(tab).setAttribute('aria-selected', String(selected));
      $(tab).tabIndex = selected ? 0 : -1;
      $(panel).hidden = !selected;
    }
    const hash = onLinks ? LINKS_HASH : '';
    if (location.hash !== hash) history.replaceState(null, '', location.pathname + location.search + hash);
    // 로그인하고 돌아와도 보던 탭이 열리게 한다.
    $('account-login').href = onLinks ? '/auth/google?return=%2F%23links' : '/auth/google';
  }

  const showTabFromAddress = () => showTab(location.hash === LINKS_HASH ? 'links' : 'sites');
  window.addEventListener('hashchange', showTabFromAddress);
  $('tab-sites').addEventListener('click', () => showTab('sites'));
  $('tab-links').addEventListener('click', () => showTab('links'));
  $('tabs').addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next = event.target === $('tab-sites') ? 'links' : 'sites'; // 탭이 둘뿐이라 어느 방향이든 다른 탭이다
    showTab(next);
    $(`tab-${next}`).focus();
  });

  // ----------------------------------------------------------- 짧은 URL

  function linkRow(link) {
    const row = element('li', 'site');
    const main = element('div', 'site-main');
    const anchor = element('a', 'site-link', displayUrl(link.url));
    anchor.href = link.url;
    anchor.target = '_blank';
    anchor.rel = 'noopener';
    anchor.dir = 'ltr';
    const destination = element('p', 'site-meta link-target', displayUrl(link.target));
    destination.dir = 'ltr';
    destination.title = link.target;
    main.append(anchor, destination, element('p', 'site-meta', formatExpiry(link.expiresAt)));

    const copy = element('button', 'btn btn-small', t('common.copy'));
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      await copyText(link.url);
      flashCopied(copy);
    });
    const remove = element('button', 'btn btn-small', t('sites.delete'));
    remove.type = 'button';
    remove.addEventListener('click', async () => {
      if (!confirm(t('links.deleteConfirm', { url: displayUrl(link.url) }))) return;
      remove.disabled = true;
      showLinkError('');
      try {
        await api('DELETE', `/api/links/${link.code}`);
      } catch (error) {
        if (error.status !== 404) { // 이미 없는 것은 목록에서만 지운다
          remove.disabled = false;
          showLinkError(error.message);
          return;
        }
      }
      links = links.filter((other) => other.code !== link.code);
      renderLinks();
    });
    const actions = element('div', 'site-actions');
    actions.append(copy, remove);
    row.append(main, actions);
    return row;
  }

  function showLinkError(message) {
    $('link-error').textContent = message;
    $('link-error').hidden = !message;
  }

  function renderLinks() {
    $('link-login').hidden = Boolean(user);
    $('link-form').hidden = !user;
    $('links').hidden = !user || links.length === 0;
    $('link-list').replaceChildren(...(user ? links.map(linkRow) : []));
  }

  async function refreshLinks() {
    if (user) {
      try {
        ({ links } = await api('GET', '/api/links'));
      } catch { /* 다음에 열 때 다시 불러온다 */ }
    }
    renderLinks();
  }

  $('link-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = $('link-input');
    const button = $('link-create');
    const typed = input.value.trim();
    if (!typed || button.disabled) return;
    button.disabled = true;
    showLinkError('');
    try {
      // "example.com/page"처럼 앞부분 없이 적은 주소는 https로 본다.
      const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`;
      const link = await api('POST', '/api/links', { json: { url } });
      links = [link, ...links];
      input.value = '';
      renderLinks();
    } catch (error) {
      showLinkError(error.message);
    } finally {
      button.disabled = false;
    }
  });

  function renderAccount() {
    $('account').hidden = !login.available;
    $('account-login').hidden = Boolean(user);
    $('account-user').hidden = !user;
    $('account-email').textContent = user ? user.email : '';
  }

  // 이 화면에서 이미 계정 등록을 물어본 사이트(거절했으면 새로 열 때까지 다시 묻지 않는다).
  const claimAsked = new Set();

  /** 목록을 서버 상태와 맞춘다(만료·삭제된 사이트 제거, 계정 사이트 불러오기). */
  async function refreshSites() {
    if (user) {
      try {
        accountSites = (await api('GET', '/api/sites')).sites;
      } catch (error) {
        if (error.status === 401) { // 세션이 만료됐다
          user = null;
          accountSites = [];
          renderAccount();
          renderLinks();
        }
      }
    }
    // 이 브라우저에 토큰이 남아 있는, 로그인 없이 배포한 사이트들
    const sites = localSites();
    const checked = await Promise.all(sites.map(async (site) => {
      try {
        const info = await api('GET', `/api/sites/${site.name}`, { token: site.token });
        // 어느 계정에든 등록된 사이트는 그 계정으로 로그인해야만 보인다.
        if (login.available && info.claimed) return null;
        return { ...site, ...info };
      } catch (error) {
        return error.status === 404 || error.status === 403 ? null : site;
      }
    }));
    // 로그인했으면 이 브라우저에서 로그인 없이 만든 사이트를 지금 계정에 등록할지 묻는다.
    // 목록은 같은 주소의 다른 사이트 스크립트도 바꿀 수 있으므로, 묻지 않고 등록하지 않는다.
    const unclaimed = user ? checked.filter((site) => site && !site.claimed && !claimAsked.has(site.name)) : [];
    if (unclaimed.length) {
      unclaimed.forEach((site) => claimAsked.add(site.name));
      const names = unclaimed.map((site) => `• ${site.name}`).join('\n');
      if (confirm(t('sites.claimConfirm', { email: user.email, names }))) {
        for (const site of unclaimed) {
          try {
            const info = await api('POST', `/api/sites/${site.name}/claim`, { token: site.token });
            accountSites = [...accountSites.filter((other) => other.name !== info.name), info];
            checked[checked.indexOf(site)] = null; // 계정 목록으로 옮겨 간다(토큰은 이제 쓸 수 없다)
          } catch { /* 다음에 다시 확인한다 */ }
        }
      }
    }
    // 확인하는 동안 새로 배포된 사이트를 덮어쓰지 않도록 다시 읽어서 합친다.
    const byName = new Map(checked.filter(Boolean).map((site) => [site.name, site]));
    const gone = new Set(sites.filter((_, index) => !checked[index]).map((site) => site.name));
    saveLocalSites(localSites().filter((site) => !gone.has(site.name)).map((site) => byName.get(site.name) || site));
    if (target && !loadSites().some((site) => site.name === target.name)) {
      target = null;
      if (dropzone.dataset.state === 'idle') showIdle();
    }
    renderSites();
  }

  // -------------------------------------------------------------- 이벤트

  const hasFiles = (event) => [...(event.dataTransfer?.types || [])].includes('Files');
  let dragDepth = 0;

  window.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth++;
    document.body.classList.add('dragging');
  });
  window.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = job ? 'none' : 'copy';
  });
  window.addEventListener('dragleave', (event) => {
    if (!hasFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) document.body.classList.remove('dragging');
  });
  window.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    if (job) return;
    showTab('sites'); // 어느 탭에서 놓아도 사이트로 올린다
    const pending = filesFromDrop(event.dataTransfer);
    deploy(() => pending);
  });

  $('pick-folder').addEventListener('click', () => inputFolder.click());
  $('pick-file').addEventListener('click', () => inputFile.click());
  for (const input of [inputFolder, inputFile]) {
    input.addEventListener('change', () => {
      const files = filesFromInput(input);
      input.value = '';
      if (files.length > 0) deploy(async () => files);
    });
  }

  $('cancel').addEventListener('click', () => {
    if (!job) return;
    job.cancelled = true;
    for (const xhr of [...job.xhrs]) xhr.abort();
  });
  $('target-cancel').addEventListener('click', () => {
    target = null;
    showIdle();
  });
  $('logout').addEventListener('click', async () => {
    try {
      await api('POST', '/auth/logout');
    } catch {
      return;
    }
    // 페이지 토큰은 세션에 묶여 있으므로 새로 받아 온다.
    reloadHome(location.hash);
  });
  $('done-again').addEventListener('click', showIdle);
  $('error-back').addEventListener('click', showIdle);
  $('done-copy').addEventListener('click', async (event) => {
    await copyText(event.currentTarget.dataset.url);
    flashCopied(event.currentTarget);
  });

  // 같은 출처에서 업로드 화면을 다시 열면 서버가 페이지 토큰을 싣지 않는다(사이트 스크립트가
  // 연 창과 구별할 수 없으므로). 로그인되어 있으면 먼저 handoff 쿠키를 받아 두고 다시 연다.
  // tab을 주면('#links') 그 탭으로 연다.
  async function reopenHome(tab = '') {
    let handoff = '';
    if (BOOT.pageToken) handoff = (await api('POST', '/api/page-handoff').catch(() => ({}))).handoff || '';
    if (handoff) location.replace(`/?h=${encodeURIComponent(handoff)}${tab}`);
    else reloadHome(tab);
  }

  /** 주소의 # 뒤만 다르면 location.replace로는 다시 불러오지 않으므로, 주소를 바꿔 두고 새로고침한다. */
  function reloadHome(tab) {
    history.replaceState(null, '', `/${tab}`);
    location.reload();
  }

  // 언어를 바꾸면 선택을 쿠키에 남기고, 서버가 그 언어로 다시 그려 주도록 새로 연다.
  $('lang-select').addEventListener('change', (event) => {
    document.cookie = `finder_lang=${event.target.value}; Path=/; Max-Age=31536000; SameSite=Lax`;
    reopenHome(location.hash);
  });
  document.querySelector('.brand').addEventListener('click', (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    reopenHome();
  });

  // ---------------------------------------------------------------- 시작

  // 다시 열 때 쓴 일회용 값은 주소에서 지운다.
  if (new URLSearchParams(location.search).has('h')) history.replaceState(null, '', location.pathname + location.hash);
  showTabFromAddress();

  const loginError = new URLSearchParams(location.search).get('login_error');
  if (loginError) {
    history.replaceState(null, '', location.pathname);
    const key = `login.${loginError}`;
    showError(t(key in BOOT.messages ? key : 'login.failed'), t('error.loginFailedTitle'));
  }

  renderSites();
  setInterval(renderSites, 60 * 1000);
  setInterval(refreshSites, 5 * 60 * 1000);

  Promise.all([
    api('GET', '/api/config'),
    api('GET', '/api/me').catch(() => ({ user: null })),
  ]).then(([loaded, me]) => {
    config = { ...loaded, loaded: true };
    login = { available: Boolean(loaded.googleLogin), required: Boolean(loaded.loginRequired) };
    user = me.user;
    config.accessOptions = Array.isArray(loaded.accessOptions) ? loaded.accessOptions : ['public'];
    renderAccessPick();
    renderAccount();
    refreshLinks();
    if (dropzone.dataset.state === 'idle') showIdle();
    else renderLimits();
  }).catch(() => {}).then(refreshSites);
})();
