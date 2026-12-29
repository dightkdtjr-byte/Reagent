'use strict';
// 프로그램 업데이트 점검: 앱을 임시 폴더에 복사해 옛 버전(0.0.1)인 것처럼 만든 뒤 실제로 띄워서
// 알림 창 → [지금 업데이트] → 내려받기 → 파일 교체 → 다시 켜기까지 해 본다. GitHub 저장소(main)에서 실제로 받는다.
// 사용: node scripts/win-update-test.js <electron 실행파일> <앱 폴더> <출력 폴더>
const {_electron: electron} = require('playwright');
const fs = require('fs'), path = require('path');
const {compareVersions} = require('../app-update');
(async () => {
  const [exe, srcDir, outDir] = process.argv.slice(2);
  const out = path.resolve(outDir); fs.rmSync(out, {recursive: true, force: true}); fs.mkdirSync(out, {recursive: true});
  const appDir = path.join(out, 'app'), home = path.join(out, 'home');
  const skip = new Set(['.git', '.github', 'dist', 'out', 'node_modules', 'scripts', 'build']);
  fs.cpSync(path.resolve(srcDir), appDir, {recursive: true, filter: s => { const rel = path.relative(path.resolve(srcDir), s); return !rel || !skip.has(rel.split(path.sep)[0]); }});
  fs.cpSync(path.join(srcDir, 'node_modules', 'pdfjs-dist'), path.join(appDir, 'node_modules', 'pdfjs-dist'), {recursive: true});
  // 옛 버전으로 꾸민다: 버전을 낮추고, 화면 파일과 그림 하나를 일부러 다르게 만들어 교체되는지 본다.
  const pkgFile = path.join(appDir, 'package.json'), htmlFile = path.join(appDir, 'reagent-inventory.html');
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8')); const sourceVersion = pkg.version;
  pkg.version = '0.0.1'; fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2));
  fs.writeFileSync(htmlFile, fs.readFileSync(htmlFile, 'utf8').split(sourceVersion).join('0.0.1'));
  fs.appendFileSync(path.join(appDir, 'ghs-data.js'), '\n// old copy\n');

  const ud = path.join(home, 'AppData', 'Roaming', 'reagent-inventory', 'data'); fs.mkdirSync(ud, {recursive: true});
  const inventory = JSON.stringify({schemaVersion: 3, nextId: 2, nextIdStd: 1, reagents: [{id: 'RG0001', name: '황산', casNo: '7664-93-9', unit: '병', category: 'reagent', stock: 2, minStock: 1, batches: [{batchId: 'B001', receivedDate: '2026-10-02', expiryDate: '2027-03-31', initialQty: 2, stock: 2}]}], logs: [], settings: {autoFetchMsds: false}});
  fs.writeFileSync(path.join(ud, 'inventory.json'), inventory);
  const extra = process.env.LOCAL_TEST ? ['--no-sandbox', '--ignore-certificate-errors'] : [];
  const env = {...process.env, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), XDG_CONFIG_HOME: path.join(home, 'AppData', 'Roaming'), USERPROFILE: home, HOME: home};
  delete env.REAGENT_NO_UPDATE_CHECK;
  const steps = [], errors = [];
  const launch = async () => {
    const app = await electron.launch({executablePath: exe, args: [appDir, ...extra], env});
    const win = await app.firstWindow();
    win.on('pageerror', e => errors.push('pageerror: ' + e.message));
    win.on('console', m => { if (m.type() === 'error' && !/camera|getUserMedia|NotFound|NotAllowed|Permission|Requested device|Could not start video/i.test(m.text())) errors.push('console: ' + m.text().slice(0, 200)); });
    await win.setViewportSize({width: 1440, height: 900});
    return {app, win};
  };
  const step = async (name, fn) => { const t = Date.now(); try { const r = await fn(); steps.push({name, ok: true, ms: Date.now() - t, note: r === undefined ? '' : String(r).slice(0, 200)}); return true; } catch (e) { steps.push({name, ok: false, ms: Date.now() - t, error: String(e.message || e).split('\n')[0].slice(0, 300)}); return false; } };
  const text = (win, sel) => win.locator(sel).innerText();

  let {app, win} = await launch();
  let restarted = 0, latest = '';
  // 다시 시작은 시험에서 직접 한다 (자동으로 새 창이 뜨면 시험이 끝나지 않는다).
  await app.evaluate(({app}) => { globalThis.__restart = 0; app.relaunch = () => { globalThis.__restart++; }; app.exit = () => {}; });
  const ok1 = await step('켤 때 새 버전 알림 창이 뜬다', async () => {
    await win.waitForSelector('#update-backdrop', {state: 'visible', timeout: 30000});
    const v = await text(win, '#update-versions'); if (!/0\.0\.1/.test(v)) throw new Error('버전 표시가 다름: ' + v);
    latest = (/새 버전\s*([\d.]+)/.exec(v) || [])[1] || '';
    const go = await text(win, '#update-go'); if (go !== '지금 업데이트') throw new Error('버튼이 다름: ' + go + ' / ' + await text(win, '#update-text'));
    await win.screenshot({path: path.join(out, '1_알림.png')});
    return v.replace(/\s+/g, ' ');
  });
  if (ok1) {
    await step('[지금 업데이트]로 받아서 바꾼다', async () => {
      await win.click('#update-go');
      await win.waitForFunction(() => /마쳤습니다|못했습니다/.test(document.getElementById('update-title').textContent), null, {timeout: 200000});
      await win.screenshot({path: path.join(out, '2_결과.png')});
      const title = await text(win, '#update-title'), body = await text(win, '#update-text');
      if (!/마쳤습니다/.test(title)) throw new Error(title + ': ' + body);
      return body;
    });
    await step('다시 시작을 요청한다', async () => {
      await win.waitForTimeout(2500);
      restarted = await app.evaluate(() => globalThis.__restart);
      if (restarted < 1) throw new Error('다시 시작 요청이 없음');
      return restarted + '회';
    });
  }
  await app.close().catch(() => {});
  await step('파일이 새 버전으로 바뀌었다', async () => {
    const now = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).version;
    // 알림 창에 나온 버전은 서버 캐시 때문에 몇 분 늦을 수 있다. 실제로 적용된 버전이 그 이상이면 된다.
    if (now === '0.0.1' || !latest || compareVersions(now, latest) < 0) throw new Error('package.json 버전: ' + now + ' (알림 ' + latest + ')');
    latest = now;
    if (!fs.readFileSync(htmlFile, 'utf8').includes(now)) throw new Error('화면 파일에 새 버전이 없음');
    if (fs.readFileSync(path.join(appDir, 'ghs-data.js'), 'utf8').includes('// old copy')) throw new Error('ghs-data.js가 바뀌지 않음');
    const left = []; (function walk(d) { for (const f of fs.readdirSync(d, {withFileTypes: true})) { if (f.name === 'node_modules') continue; const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (/\.upd-new$|\.update-write-test/.test(f.name)) left.push(f.name); } })(appDir);
    if (left.length) throw new Error('임시 파일이 남음: ' + left.join(', '));
    for (const dir of ['.github', 'scripts', 'build']) if (fs.existsSync(path.join(appDir, dir))) throw new Error(dir + ' 폴더가 들어옴');
    return now;
  });
  await step('이전 파일을 따로 남겼다', async () => {
    const dir = path.join(home, 'AppData', 'Roaming', 'reagent-inventory', 'update-backup');
    const info = JSON.parse(fs.readFileSync(path.join(dir, 'update-info.json'), 'utf8'));
    if (info.from !== '0.0.1' || info.to !== latest) throw new Error(JSON.stringify(info).slice(0, 150));
    if (JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version !== '0.0.1') throw new Error('보관한 package.json이 이전 것이 아님');
    return info.files.length + '개 파일';
  });
  await step('재고 자료는 그대로다', async () => {
    const r = JSON.parse(fs.readFileSync(path.join(ud, 'inventory.json'), 'utf8')).reagents;
    if (r.length !== 1 || r[0].id !== 'RG0001' || r[0].name !== '황산' || Number(r[0].stock) !== 2) throw new Error('재고 내용이 바뀜: ' + JSON.stringify(r).slice(0, 150));
    return r[0].id + ' ' + r[0].name + ' ' + r[0].stock;
  });
  await step('다시 켜면 새 버전으로 뜨고 알림이 없다', async () => {
    ({app, win} = await launch());
    await win.waitForTimeout(6000);
    const shown = await win.evaluate(() => { const b = document.getElementById('update-backdrop'); return !!b && b.style.display !== 'none'; });
    await win.click('#side-settings-btn');
    await win.waitForTimeout(600);
    await win.screenshot({path: path.join(out, '3_다시켠뒤.png')});
    const ver = await win.evaluate(() => document.querySelector('.settings-version')?.textContent || '');
    await app.close().catch(() => {});
    if (shown) throw new Error('새 버전인데 알림이 다시 뜸');
    if (!ver.includes(latest)) throw new Error('화면의 버전: ' + ver);
    return ver.trim().slice(0, 40);
  });
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({steps, errors}, null, 2));
  for (const s of steps) console.log((s.ok ? 'ok   ' : 'FAIL ') + s.name + (s.ok ? (s.note ? ' — ' + s.note : '') : ' — ' + s.error));
  if (errors.length) console.log('errors:', errors);
  process.exit(steps.every(s => s.ok) && !errors.length ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
