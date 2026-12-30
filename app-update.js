'use strict';
// 프로그램 업데이트.
// 켤 때 GitHub 저장소(main)의 package.json에서 버전을 읽어, 새 버전이 있으면 화면에 알린다.
// 사용자가 [지금 업데이트]를 누르면 저장소 zip을 받아 앱 폴더(resources/app)의 바뀐 파일만 덮어쓰고 다시 시작한다.
// 재고 자료(사용자 데이터 폴더)는 건드리지 않는다.
// 주소는 아래 GitHub 주소들로 고정이고, 화면(renderer)에서 주소를 넘겨받지 않는다. TLS 검증은 끄지 않는다.
// 저장소가 비공개일 때는 이 PC에 저장한 '업데이트 키'(읽기 전용 GitHub 토큰)로 GitHub API를 거쳐 받는다.
// 키는 api.github.com 으로만 보내고, 다른 주소로 옮겨 갈 때는 붙이지 않는다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const {readZip} = require('./zip-bundle');

const OWNER = 'dightkdtjr-byte', REPO = 'Reagent', BRANCH = 'main';
const PKG_URL = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/package.json`;
const ZIP_URL = `https://codeload.github.com/${OWNER}/${REPO}/zip/refs/heads/${BRANCH}`;
const RELEASES_URL = `https://github.com/${OWNER}/${REPO}/releases`;
const API_HOST = 'api.github.com';
const API_PKG_URL = `https://${API_HOST}/repos/${OWNER}/${REPO}/contents/package.json?ref=${BRANCH}`;
const API_ZIP_URL = `https://${API_HOST}/repos/${OWNER}/${REPO}/zipball/${BRANCH}`;
const HOSTS = new Set(['raw.githubusercontent.com', 'codeload.github.com', API_HOST]);
// GitHub 토큰 모양만 받는다 (fine-grained: github_pat_..., classic: ghp_... 등).
const KEY_PATTERN = /^(github_pat_[A-Za-z0-9_]{20,240}|gh[a-z]_[A-Za-z0-9]{20,240})$/;
const validKey = k => typeof k === 'string' && KEY_PATTERN.test(k);
// 앱 폴더에 넣지 않는 것 (빌드·시험용 파일). 설치본에도 들어 있지 않다.
const SKIP = [/^\.github\//, /^scripts\//, /^build\//, /^dist\//, /^node_modules\//, /^\.gitignore$/, /^electron-builder\.yml$/, /^package-lock\.json$/];
const REQUIRED = ['package.json', 'main.js', 'preload.js', 'reagent-inventory.html'];
const MAX_ZIP = 80 * 1024 * 1024;

function parseVersion(v) {
  const m = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) throw new Error('버전 형식이 올바르지 않습니다.');
  for (let i = 0; i < 3; i++) { if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1; }
  return 0;
}
const sortedJson = o => JSON.stringify(Object.keys(o || {}).sort().map(k => [k, String(o[k])]));

// zip 항목을 앱 폴더 기준 상대 경로 목록으로 바꾼다. GitHub zip은 모든 파일이 '저장소-브랜치/' 아래에 있다.
function planFromEntries(entries) {
  if (!Array.isArray(entries) || !entries.length) throw new Error('받은 파일이 비어 있습니다.');
  const root = String(entries[0].name).split('/')[0];
  const files = new Map();
  for (const e of entries) {
    const parts = String(e.name).split('/');
    if (parts.length < 2 || parts[0] !== root) throw new Error('받은 파일의 구조가 예상과 다릅니다.');
    const rel = parts.slice(1).join('/');
    if (!rel || rel.includes('..') || path.isAbsolute(rel) || /[\\:*?"<>|]/.test(rel)) throw new Error('받은 파일의 경로가 올바르지 않습니다: ' + rel);
    if (SKIP.some(re => re.test(rel))) continue;
    files.set(rel, e.data);
  }
  for (const need of REQUIRED) if (!files.has(need)) throw new Error('받은 파일에 ' + need + ' 이(가) 없습니다.');
  return files;
}
// 적용하기 전에 깨진 파일이 없는지 본다: 스크립트는 문법 검사, JSON은 읽기 검사, 화면 파일은 버전 표시 확인.
function validatePlan(files, pkg) {
  for (const [rel, data] of files) {
    if (/^[^/]+\.js$/.test(rel)) {
      try { new vm.Script(data.toString('utf8'), {filename: rel}); } catch (e) { throw new Error(rel + ' 파일에 문법 오류가 있어 적용하지 않았습니다.'); }
    } else if (/^[^/]+\.json$/.test(rel)) {
      try { JSON.parse(data.toString('utf8')); } catch { throw new Error(rel + ' 파일을 읽을 수 없어 적용하지 않았습니다.'); }
    }
  }
  if (!files.get('reagent-inventory.html').toString('utf8').includes(pkg.version)) throw new Error('화면 파일의 버전이 맞지 않아 적용하지 않았습니다.');
}

// 네트워크 오류를 사용자가 알아볼 말로 바꾼다. 원래 오류 이름은 괄호 안에 남긴다.
function networkMessage(e) {
  const raw = String(e?.message || e || ''), code = (/ERR_[A-Z_]+/.exec(raw) || [''])[0];
  const text = /ERR_CERT|ERR_SSL/.test(code) ? '이 네트워크에서는 서버의 보안 인증서를 확인할 수 없습니다'
    : /ERR_PROXY|ERR_TUNNEL/.test(code) ? '프록시를 거쳐 연결하지 못했습니다'
    : '인터넷에 연결할 수 없거나 GitHub 접속이 막혀 있습니다';
  return text + (code ? ` (${code})` : raw ? ` (${raw.slice(0, 80)})` : '') + '.';
}

function createUpdater({net, appDir, backupDir, env = process.env, getKey = () => ''}) {
  let busy = false, applied = false;
  const currentKey = () => { try { const k = getKey(); return validKey(k) ? k : ''; } catch { return ''; } };
  // 서버가 거절했을 때의 안내. 키가 있는지에 따라 뜻이 달라진다.
  function statusMessage(code, auth) {
    if (code === 401) return '업데이트 키가 맞지 않거나 기한이 지났습니다. 설정에서 키를 다시 넣어 주세요.';
    if (code === 403) return auth ? '업데이트 키에 이 저장소를 읽을 권한이 없거나, 잠시 요청이 너무 많았습니다.' : 'GitHub가 요청을 거절했습니다 (잠시 뒤 다시 시도해 주세요).';
    if (code === 404) return auth ? '업데이트 키로 저장소를 볼 수 없습니다. 키를 만들 때 이 저장소와 Contents 읽기 권한을 골랐는지 확인해 주세요.' : '저장소가 비공개입니다. 설정에서 업데이트 키를 넣어 주세요.';
    return '서버 응답 ' + code;
  }
  const localPkg = () => JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));

  function fetchBytes(url, {maxBytes, timeout, onProgress, auth = '', accept = '', depth = 0} = {}) {
    return new Promise((resolve, reject) => {
      let req, timer, done = false;
      const finish = (err, val) => { if (done) return; done = true; clearTimeout(timer); if (err) { try { req?.abort(); } catch {} reject(err); } else resolve(val); };
      const allowed = raw => { const u = new URL(raw); if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || !HOSTS.has(u.hostname)) throw new Error('허용되지 않은 주소입니다.'); return u; };
      try {
        const n = typeof net === 'function' ? net() : net;
        req = n.request({method: 'GET', url: allowed(url).href, redirect: 'manual', credentials: 'omit', useSessionCookies: false, cache: 'no-store'});
        req.setHeader('User-Agent', 'ReagentInventory-Updater');
        req.setHeader('Cache-Control', 'no-cache');
        if (accept) req.setHeader('Accept', accept);
        // 키는 GitHub API 주소로만 보낸다.
        const sendAuth = !!auth && new URL(url).hostname === API_HOST;
        if (sendAuth) { req.setHeader('Authorization', 'Bearer ' + auth); req.setHeader('X-GitHub-Api-Version', '2022-11-28'); }
        timer = setTimeout(() => finish(new Error('서버 응답이 없습니다 (시간 초과).')), timeout);
        req.on('error', e => finish(new Error(networkMessage(e))));
        req.on('login', (info, cb) => { finish(new Error('인증이 필요한 네트워크입니다.')); try { cb(); } catch {} });
        // 주소가 옮겨 가면 그대로 따라가지 않고, 옮겨 간 주소로 새로 요청한다 (키를 다른 주소로 넘기지 않기 위함).
        req.on('redirect', (status, method, target) => {
          if (done) return;
          try {
            if (depth >= 3) throw new Error('주소 이동이 너무 많습니다.');
            const next = allowed(new URL(target, url).href);
            done = true; clearTimeout(timer); try { req.abort(); } catch {}
            fetchBytes(next.href, {maxBytes, timeout, onProgress, auth, accept: next.hostname === API_HOST ? accept : '', depth: depth + 1}).then(resolve, reject);
          } catch (e) { finish(e); }
        });
        req.on('response', res => {
          if (Number(res.statusCode) !== 200) return finish(new Error(statusMessage(Number(res.statusCode), sendAuth)));
          // 압축해서 보내는 응답은 content-length가 압축된 크기라서, 받은 크기와 견줄 수 없다 (그때는 total을 0으로 둔다).
          // 내용이 온전한지는 받은 뒤에 따로 본다: 버전 정보는 JSON 읽기, zip은 항목마다 CRC 검사.
          const head = k => { const v = res.headers?.[k]; return String((Array.isArray(v) ? v[0] : v) || ''); };
          const encoded = !!head('content-encoding') && head('content-encoding') !== 'identity';
          const total = encoded ? 0 : (Number(head('content-length')) || 0);
          if (total > maxBytes) return finish(new Error('받을 파일이 너무 큽니다.'));
          const chunks = []; let got = 0, ended = false;
          res.on('data', d => { got += d.length; if (got > maxBytes) return finish(new Error('받을 파일이 너무 큽니다.')); chunks.push(d); if (onProgress) { try { onProgress(got, total); } catch {} } });
          res.on('end', () => { ended = true; if (total && got !== total) return finish(new Error('파일을 끝까지 받지 못했습니다.')); finish(null, Buffer.concat(chunks)); });
          res.on('error', e => finish(e));
          res.on('aborted', () => { if (!ended) finish(new Error('받는 중에 연결이 끊겼습니다.')); });
        });
        req.end();
      } catch (e) { finish(e); }
    });
  }

  // 덮어쓰기로 갱신할 수 없는 경우의 이유. 빈 문자열이면 갱신할 수 있다.
  function blockReason(local, remote) {
    if (env.PORTABLE_EXECUTABLE_DIR) return '포터블 실행 파일은 프로그램 안에서 갱신할 수 없습니다. 새 포터블 파일을 내려받아 주세요.';
    if (/\.asar$/i.test(appDir)) return '이 설치본은 프로그램 안에서 갱신할 수 없습니다. 설치 파일로 다시 설치해 주세요.';
    if (fs.existsSync(path.join(appDir, '.git'))) return '개발용 폴더에서는 갱신하지 않습니다.';
    if (sortedJson(local.dependencies) !== sortedJson(remote.dependencies) || String(local.devDependencies?.electron || '') !== String(remote.devDependencies?.electron || ''))
      return '이번 버전은 프로그램 구성 요소가 바뀌어, 설치 파일로 다시 설치해야 합니다.';
    try { const probe = path.join(appDir, '.update-write-test-' + process.pid); fs.writeFileSync(probe, 'x'); fs.unlinkSync(probe); }
    catch { return '프로그램 폴더에 쓸 수 없습니다 (모든 사용자용으로 설치한 경우). 설치 파일로 다시 설치해 주세요.'; }
    return '';
  }

  async function check() {
    const local = localPkg();
    const key = currentKey();
    const raw = key ? await fetchBytes(API_PKG_URL, {maxBytes: 256 * 1024, timeout: 10000, auth: key, accept: 'application/vnd.github.raw+json'})
                    : await fetchBytes(PKG_URL, {maxBytes: 256 * 1024, timeout: 10000});
    const remote = JSON.parse(raw.toString('utf8'));
    if (!parseVersion(remote.version)) throw new Error('서버의 버전 정보를 읽을 수 없습니다.');
    const available = compareVersions(remote.version, local.version) > 0;
    const reason = available ? blockReason(local, remote) : '';
    return {ok: true, current: local.version, latest: remote.version, available, mode: reason ? 'installer' : 'overlay', reason};
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function replaceFile(staged, target) {
    let last;
    for (let i = 0; i < 6; i++) {
      try { fs.renameSync(staged, target); return; } catch (e) { last = e; if (!['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) break; await sleep(200 * (i + 1)); }
    }
    throw last;
  }

  async function apply(onProgress) {
    if (busy) throw new Error('이미 업데이트하는 중입니다.');
    busy = true;
    const staged = [], replaced = [];
    let tmpZip = '';
    try {
      const local = localPkg();
      const key = currentKey();
      const zip = key ? await fetchBytes(API_ZIP_URL, {maxBytes: MAX_ZIP, timeout: 180000, onProgress, auth: key, accept: 'application/vnd.github+json'})
                      : await fetchBytes(ZIP_URL, {maxBytes: MAX_ZIP, timeout: 180000, onProgress});
      tmpZip = path.join(os.tmpdir(), `reagent-update-${process.pid}-${Date.now()}.zip`);
      fs.writeFileSync(tmpZip, zip);
      const files = planFromEntries(readZip(tmpZip));
      const pkg = JSON.parse(files.get('package.json').toString('utf8'));
      if (!parseVersion(pkg.version) || compareVersions(pkg.version, local.version) <= 0) throw new Error('받은 파일이 지금 버전보다 새롭지 않습니다.');
      const reason = blockReason(local, pkg); if (reason) throw new Error(reason);
      validatePlan(files, pkg);

      // 바뀐 파일만 고른다. package.json은 맨 마지막에 바꿔, 중간에 멈춰도 다음에 다시 시도되게 한다.
      const root = path.resolve(appDir);
      const changed = [];
      for (const [rel, data] of files) {
        const target = path.resolve(root, rel);
        if (target !== root && !target.startsWith(root + path.sep)) throw new Error('받은 파일의 경로가 올바르지 않습니다: ' + rel);
        let same = false;
        try { const cur = fs.readFileSync(target); same = cur.length === data.length && cur.equals(data); } catch {}
        if (!same) changed.push({rel, data, target});
      }
      changed.sort((a, b) => (a.rel === 'package.json') - (b.rel === 'package.json'));

      // 되돌릴 수 있게 지금 파일을 따로 남긴다 (직전 한 번 분량만 보관).
      fs.rmSync(backupDir, {recursive: true, force: true});
      fs.mkdirSync(backupDir, {recursive: true});
      for (const c of changed) {
        if (!fs.existsSync(c.target)) continue;
        const keep = path.join(backupDir, c.rel); fs.mkdirSync(path.dirname(keep), {recursive: true}); fs.copyFileSync(c.target, keep);
      }
      fs.writeFileSync(path.join(backupDir, 'update-info.json'), JSON.stringify({from: local.version, to: pkg.version, at: new Date().toISOString(), files: changed.map(c => c.rel)}, null, 2));

      // 새 파일을 모두 옆에 써 둔 다음에 한꺼번에 이름을 바꾼다.
      for (const c of changed) {
        fs.mkdirSync(path.dirname(c.target), {recursive: true});
        const s = c.target + '.upd-new'; fs.writeFileSync(s, c.data); staged.push(s);
      }
      for (const c of changed) { await replaceFile(c.target + '.upd-new', c.target); replaced.push(c); }
      applied = true;
      return {ok: true, version: pkg.version, from: local.version, changed: changed.length};
    } catch (e) {
      // 일부만 바뀐 채로 남지 않게 되돌린다.
      for (const c of replaced) { try { const keep = path.join(backupDir, c.rel); if (fs.existsSync(keep)) fs.copyFileSync(keep, c.target); else fs.unlinkSync(c.target); } catch {} }
      throw e;
    } finally {
      for (const s of staged) { try { if (fs.existsSync(s)) fs.unlinkSync(s); } catch {} }
      if (tmpZip) { try { fs.unlinkSync(tmpZip); } catch {} }
      busy = false;
    }
  }
  return {check, apply, isApplied: () => applied};
}

// 업데이트 키 보관: 사용자 데이터 폴더의 파일 하나. Windows에서는 운영체제 암호화(DPAPI)로 잠가 이 계정에서만 풀 수 있다.
// 암호화를 쓸 수 없는 환경에서는 그대로 저장한다 (저장소 읽기만 되는 키이다).
function createKeyStore({file, safeStorage}) {
  const canEncrypt = () => { try { return !!safeStorage?.isEncryptionAvailable?.(); } catch { return false; } };
  let cache = null;
  function read() {
    if (cache !== null) return cache;
    try {
      const buf = fs.readFileSync(file);
      const text = buf.subarray(0, 4).toString('latin1') === 'ENC:' ? safeStorage.decryptString(buf.subarray(4)) : buf.toString('utf8').replace(/^RAW:/, '');
      cache = validKey(text.trim()) ? text.trim() : '';
    } catch { cache = ''; }
    return cache;
  }
  function write(key) {
    if (!validKey(key)) throw new Error('키 모양이 올바르지 않습니다. GitHub에서 만든 키(github_pat_ 로 시작)를 그대로 붙여 넣어 주세요.');
    const body = canEncrypt() ? Buffer.concat([Buffer.from('ENC:', 'latin1'), safeStorage.encryptString(key)]) : Buffer.from('RAW:' + key, 'utf8');
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, body, {mode: 0o600});
    cache = key;
  }
  function clear() { try { fs.unlinkSync(file); } catch {} cache = ''; }
  return {read, write, clear};
}

function registerUpdateHandlers({ipcMain, app, shell, net, appDir, backupDir, keyFile, safeStorage}) {
  const keys = createKeyStore({file: keyFile, safeStorage});
  const updater = createUpdater({net, appDir, backupDir, getKey: keys.read});
  const message = e => String(e?.message || e || '알 수 없는 오류');
  // 켤 때 하는 자동 확인은 REAGENT_NO_UPDATE_CHECK=1 이면 건너뛴다 (자동 시험, 인터넷을 막아 둔 곳). [지금 확인]은 그대로 동작한다.
  ipcMain.handle('app-update:check', async (_event, auto) => {
    if (auto && process.env.REAGENT_NO_UPDATE_CHECK === '1') return {ok: true, skipped: true, available: false};
    try { return await updater.check(); } catch (e) { return {ok: false, error: message(e)}; }
  });
  ipcMain.handle('app-update:apply', async event => {
    try {
      let lastSent = 0;
      return await updater.apply((got, total) => {
        const now = Date.now(); if (now - lastSent < 150) return; lastSent = now;
        try { if (!event.sender.isDestroyed()) event.sender.send('app-update:progress', {got, total}); } catch {}
      });
    } catch (e) { return {ok: false, error: message(e)}; }
  });
  ipcMain.handle('app-update:restart', () => { if (!updater.isApplied()) return {ok: false}; app.relaunch(); app.exit(0); return {ok: true}; });
  // 키 자체는 화면으로 돌려주지 않는다. 저장됐는지만 알려 준다.
  ipcMain.handle('app-update:key-status', () => ({ok: true, saved: !!keys.read()}));
  ipcMain.handle('app-update:set-key', (_event, key) => { try { keys.write(String(key || '').trim()); return {ok: true, saved: true}; } catch (e) { return {ok: false, error: message(e)}; } });
  ipcMain.handle('app-update:clear-key', () => { keys.clear(); return {ok: true, saved: false}; });
  ipcMain.handle('app-update:open-releases', async () => { await shell.openExternal(RELEASES_URL); return {ok: true}; });
  return updater;
}

module.exports = {registerUpdateHandlers, createUpdater, createKeyStore, compareVersions, parseVersion, planFromEntries, validatePlan, validKey};
