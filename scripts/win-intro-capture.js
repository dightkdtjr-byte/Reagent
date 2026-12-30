'use strict';
// 시작 화면을 실제 속도로 연속 촬영해 둔다 (끊김이나 뒤 화면 비침을 사람이 확인하기 위한 자료).
// 끝난 뒤 시작 화면이 걷히고 홈이 보이는 상태인지도 검사한다.
// 사용: node scripts/win-intro-capture.js <electron 실행파일> <앱 폴더> <출력 폴더> [light|dark]
const {_electron: electron} = require('playwright');
const path=require('path'), fs=require('fs');
(async()=>{
  const [exe, appDir, out, theme] = process.argv.slice(2);
  fs.rmSync(out,{recursive:true,force:true}); fs.mkdirSync(out,{recursive:true});
  const home=path.join(out,'home'); const ud=path.join(home,'AppData','Roaming','reagent-inventory','data'); fs.mkdirSync(ud,{recursive:true});
  fs.writeFileSync(path.join(ud,'inventory.json'),JSON.stringify({schemaVersion:3,nextId:1,nextIdStd:1,reagents:[],logs:[],settings:{autoFetchMsds:false,theme:theme||'light'}}));
  const env={...process.env, APPDATA:path.join(home,'AppData','Roaming'), LOCALAPPDATA:path.join(home,'AppData','Local'), USERPROFILE:home, XDG_CONFIG_HOME:path.join(home,'AppData','Roaming'), HOME:home, REAGENT_NO_UPDATE_CHECK:'1'};
  const extra=process.platform==='win32'?[]:['--no-sandbox'];
  const errors=[];
  const app=await electron.launch({executablePath:exe,args:[appDir,...extra],env});
  const win=await app.firstWindow(); win.on('pageerror',e=>errors.push(e.message));
  const t0=Date.now(); const marks=[]; let i=0;
  while(Date.now()-t0<6800){ const f=path.join(out,`f_${String(i).padStart(3,'0')}.jpg`); await win.screenshot({path:f,type:'jpeg',quality:70}).catch(()=>{}); marks.push(Date.now()-t0); i++; }
  const st=await win.evaluate(()=>({splash:!!document.getElementById('intro-splash'),cls:document.documentElement.className,wmVis:getComputedStyle(document.querySelector('#landing-screen .home-title h1 .wm')).visibility,landVis:getComputedStyle(document.getElementById('landing-screen')).visibility}));
  fs.writeFileSync(path.join(out,'marks.json'),JSON.stringify({marks,st,errors}));
  console.log('frames',i,'state',JSON.stringify(st),'errors',JSON.stringify(errors));
  await app.close();
  if(st.splash||st.cls||st.wmVis!=='visible'||st.landVis!=='visible'||errors.length) process.exit(1);
})().catch(e=>{console.error(e);process.exit(1);});
