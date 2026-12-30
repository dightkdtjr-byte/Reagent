'use strict';
// 업데이트 모듈 단위 시험: 가짜 서버로 정상 적용, 깨진 파일 거부, 옛 버전 거부, 교체 실패 시 되돌리기를 본다.
// 사용: node scripts/update-unit-test.js
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert'), {EventEmitter} = require('events');
const {createUpdater, createKeyStore, compareVersions, validKey} = require('../app-update');
const {writeZip} = require('../zip-bundle');

function fakeNet(routes, seen) {
  return {request({url}) {
    const req = new EventEmitter(); const headers = {}; req.setHeader = (k, v) => { headers[k.toLowerCase()] = v; }; req.abort = () => {}; req.followRedirect = () => { throw new Error('따라가면 안 됨'); };
    req.end = () => setImmediate(() => {
      if (seen) seen.push({url, headers});
      let hit = routes[new URL(url).hostname];
      if (typeof hit === 'function') hit = hit(url, headers);
      if (!hit) return req.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));
      if (hit.redirect) return req.emit('redirect', 302, 'GET', hit.redirect);
      const res = new EventEmitter(); res.statusCode = hit.status || 200; res.headers = hit.headers || {};
      req.emit('response', res); if (res.statusCode !== 200) return;
      const body = hit.body(); for (let i = 0; i < body.length; i += 4096) res.emit('data', body.subarray(i, i + 4096)); res.emit('end');
    });
    return req;
  }};
}
const pkg = v => JSON.stringify({name: 'reagent-inventory', version: v, dependencies: {'pdfjs-dist': '^3.11.174'}, devDependencies: {electron: '^31.0.0'}});
function setup(remoteFiles, localVersion = '4.2.6') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upd-unit-'));
  const appDir = path.join(root, 'app'), backupDir = path.join(root, 'backup'); fs.mkdirSync(path.join(appDir, 'assets'), {recursive: true});
  const local = {'package.json': pkg(localVersion), 'main.js': '// old main', 'preload.js': '// old preload', 'reagent-inventory.html': 'v' + localVersion, 'assets/a.txt': 'same', 'keep.js': '// not in remote'};
  for (const [k, v] of Object.entries(local)) fs.writeFileSync(path.join(appDir, k), v);
  const zipFile = path.join(root, 'remote.zip');
  writeZip(zipFile, Object.entries(remoteFiles).map(([k, v]) => ({name: 'Reagent-main/' + k, data: Buffer.from(v)})));
  const remotePkg = remoteFiles['package.json'];
  const net = fakeNet({'raw.githubusercontent.com': {body: () => Buffer.from(remotePkg)}, 'codeload.github.com': {body: () => fs.readFileSync(zipFile)}});
  const read = f => fs.readFileSync(path.join(appDir, f), 'utf8');
  return {root, appDir, backupDir, local, read, updater: createUpdater({net, appDir, backupDir, env: {}})};
}
const remote = (v, extra = {}) => ({'package.json': pkg(v), 'main.js': '// new main', 'preload.js': '// new preload', 'reagent-inventory.html': 'v' + v, 'assets/a.txt': 'same', 'assets/new.txt': 'added', '.github/workflows/x.yml': 'x', 'scripts/t.js': 'x', 'package-lock.json': '{}', ...extra});
const unchanged = t => { for (const [k, v] of Object.entries(t.local)) assert.strictEqual(t.read(k), v, k + ' 이(가) 바뀜'); assert.ok(!fs.readdirSync(t.appDir).some(f => /\.upd-new$/.test(f)), '임시 파일이 남음'); };
const rejects = async (p, re) => { try { await p; } catch (e) { assert.match(String(e.message), re); return; } assert.fail('오류가 나야 하는데 나지 않음'); };

(async () => {
  assert.strictEqual(compareVersions('4.2.10', '4.2.9'), 1); assert.strictEqual(compareVersions('4.3.0', '4.2.9'), 1); assert.strictEqual(compareVersions('4.2.6', '4.2.6'), 0);

  let t = setup(remote('4.2.7'));
  let c = await t.updater.check(); assert.deepStrictEqual([c.available, c.mode, c.current, c.latest], [true, 'overlay', '4.2.6', '4.2.7']);
  let r = await t.updater.apply(); assert.deepStrictEqual([r.ok, r.version, r.changed], [true, '4.2.7', 5]);
  assert.strictEqual(t.read('main.js'), '// new main'); assert.strictEqual(JSON.parse(t.read('package.json')).version, '4.2.7'); assert.strictEqual(t.read('assets/new.txt'), 'added'); assert.strictEqual(t.read('keep.js'), '// not in remote');
  for (const f of ['.github', 'scripts', 'package-lock.json']) assert.ok(!fs.existsSync(path.join(t.appDir, f)), f + ' 이(가) 들어옴');
  assert.strictEqual(fs.readFileSync(path.join(t.backupDir, 'main.js'), 'utf8'), '// old main'); assert.ok(!fs.existsSync(path.join(t.backupDir, 'assets', 'a.txt')), '바뀌지 않은 파일까지 보관함');
  assert.strictEqual(t.updater.isApplied(), true); assert.strictEqual((await t.updater.check()).available, false);
  console.log('ok   정상 적용 (바뀐 파일만 교체, 이전 파일 보관, 빌드용 파일 제외)');

  t = setup(remote('4.2.6')); c = await t.updater.check(); assert.strictEqual(c.available, false); await rejects(t.updater.apply(), /새롭지 않습니다/); unchanged(t);
  t = setup(remote('4.2.5')); assert.strictEqual((await t.updater.check()).available, false);
  console.log('ok   같은 버전·옛 버전은 적용하지 않음');

  t = setup(remote('4.2.7', {'main.js': 'function ((('})); await rejects(t.updater.apply(), /문법 오류/); unchanged(t);
  t = setup(remote('4.2.7', {'reagent-inventory.html': 'v0'})); await rejects(t.updater.apply(), /버전이 맞지 않아/); unchanged(t);
  console.log('ok   깨진 파일이 있으면 아무것도 바꾸지 않음');

  t = setup(remote('4.2.7', {'package.json': JSON.stringify({version: '4.2.7', dependencies: {'pdfjs-dist': '^4.0.0'}, devDependencies: {electron: '^31.0.0'}})}));
  c = await t.updater.check(); assert.deepStrictEqual([c.available, c.mode], [true, 'installer']); await rejects(t.updater.apply(), /다시 설치/); unchanged(t);
  console.log('ok   구성 요소가 바뀐 버전은 설치 파일로 안내');

  // 교체 도중 실패: 새 파일 자리(zz.js)에 비어 있지 않은 폴더가 있어 이름 바꾸기가 실패한다. 먼저 바뀐 파일들이 되돌아와야 한다.
  t = setup(remote('4.2.7', {'zz.js': '// new'})); fs.mkdirSync(path.join(t.appDir, 'zz.js')); fs.writeFileSync(path.join(t.appDir, 'zz.js', 'inner'), 'x');
  let failed = false; try { await t.updater.apply(); } catch { failed = true; } assert.ok(failed, '교체 실패가 오류로 나오지 않음');
  unchanged(t); assert.ok(!fs.existsSync(path.join(t.appDir, 'assets', 'new.txt')), '새로 생긴 파일이 되돌려지지 않음'); assert.strictEqual(t.updater.isApplied(), false);
  console.log('ok   교체 도중 실패하면 원래대로 되돌림');

  const off = createUpdater({net: fakeNet({}), appDir: t.appDir, backupDir: t.backupDir, env: {}}); await rejects(off.check(), /인터넷에 연결할 수 없거나 GitHub 접속이 막혀 있습니다 \(ERR_INTERNET_DISCONNECTED\)/);
  t = setup(remote('4.2.7')); const portable = createUpdater({net: fakeNet({'raw.githubusercontent.com': {body: () => Buffer.from(pkg('4.2.7'))}}), appDir: t.appDir, backupDir: t.backupDir, env: {PORTABLE_EXECUTABLE_DIR: 'C:\\x'}});
  c = await portable.check(); assert.deepStrictEqual([c.available, c.mode], [true, 'installer']); assert.match(c.reason, /포터블/);
  console.log('ok   인터넷 없음·포터블 실행 처리');
  // 비공개 저장소: 업데이트 키로 GitHub API를 거쳐 받는다. 키는 api.github.com 에만 붙고, 옮겨 간 주소(codeload)에는 붙지 않아야 한다.
  const KEY = 'github_pat_' + 'A1b2C3d4E5'.repeat(4);
  assert.ok(validKey(KEY)); assert.ok(!validKey('hello')); assert.ok(!validKey(KEY + ' x')); assert.ok(!validKey(''));
  t = setup(remote('4.2.7')); const zipFile = path.join(t.root, 'remote.zip'); const seen = [];
  const privateNet = key => fakeNet({
    'raw.githubusercontent.com': {status: 404}, // 비공개 저장소는 공개 주소에서 404
    'api.github.com': (url, h) => h.authorization !== 'Bearer ' + key ? {status: h.authorization ? 401 : 404}
      : /\/contents\/package\.json\?ref=main$/.test(url) ? {body: () => Buffer.from(pkg('4.2.7'))}
      : /\/zipball\/main$/.test(url) ? {redirect: 'https://codeload.github.com/x/y/legacy.zip/refs/heads/main?token=TEMP'} : {status: 404},
    'codeload.github.com': {body: () => fs.readFileSync(zipFile)},
  }, seen);
  const noKey = createUpdater({net: privateNet(KEY), appDir: t.appDir, backupDir: t.backupDir, env: {}});
  await rejects(noKey.check(), /저장소가 비공개입니다/);
  const badKey = createUpdater({net: privateNet(KEY), appDir: t.appDir, backupDir: t.backupDir, env: {}, getKey: () => 'github_pat_' + 'Z'.repeat(40)});
  await rejects(badKey.check(), /업데이트 키가 맞지 않거나/); unchanged(t);
  seen.length = 0;
  const withKey = createUpdater({net: privateNet(KEY), appDir: t.appDir, backupDir: t.backupDir, env: {}, getKey: () => KEY});
  c = await withKey.check(); assert.deepStrictEqual([c.available, c.latest], [true, '4.2.7']);
  r = await withKey.apply(); assert.deepStrictEqual([r.ok, r.version], [true, '4.2.7']); assert.strictEqual(t.read('main.js'), '// new main');
  assert.ok(seen.length >= 3); for (const q of seen) { const host = new URL(q.url).hostname; assert.strictEqual(!!q.headers.authorization, host === 'api.github.com', host + ' 에 키가 잘못 붙거나 빠짐'); }
  assert.ok(seen.some(q => new URL(q.url).hostname === 'codeload.github.com'));
  console.log('ok   비공개 저장소: 키로 받기, 키 없음·틀린 키 안내, 키는 API 주소에만 전송');

  // 키 보관: 암호화가 되면 파일에 키가 그대로 남지 않는다. 화면에서 온 이상한 값은 저장하지 않는다.
  const fakeSafe = {isEncryptionAvailable: () => true, encryptString: v => Buffer.from(v.split('').reverse().join(''), 'utf8'), decryptString: b => b.toString('utf8').split('').reverse().join('')};
  const kf = path.join(t.root, 'k', 'update-key.bin'); let ks = createKeyStore({file: kf, safeStorage: fakeSafe});
  assert.strictEqual(ks.read(), ''); ks.write(KEY); assert.ok(!fs.readFileSync(kf).toString('latin1').includes(KEY), '키가 파일에 그대로 남음');
  ks = createKeyStore({file: kf, safeStorage: fakeSafe}); assert.strictEqual(ks.read(), KEY);
  assert.throws(() => ks.write('not a key')); assert.strictEqual(ks.read(), KEY); ks.clear(); assert.strictEqual(ks.read(), ''); assert.ok(!fs.existsSync(kf));
  ks = createKeyStore({file: kf, safeStorage: {isEncryptionAvailable: () => false}}); ks.write(KEY); assert.strictEqual(createKeyStore({file: kf, safeStorage: null}).read(), KEY);
  console.log('ok   키 보관 (암호화, 다시 읽기, 지우기)');
  console.log('update unit: all ok');
})().catch(e => { console.error('FAIL', e); process.exit(1); });
