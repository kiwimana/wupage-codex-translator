// Real Firefox media playback with a local, manually gated text provider.
// Each response is released by the test so readiness never depends on timing.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createServer} from 'node:http';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {startFirefox} from './lib/firefox.mjs';
const accounts=process.argv.includes('--accounts');
const root=fileURLToPath(new URL('..',import.meta.url)),output=path.join(root,accounts?'.npm-cache/video-preload-firefox-accounts':'.npm-cache/video-preload-firefox');
const pending=[];let requests=0;
const html=`<!doctype html><meta charset="utf-8"><title>Subtitle preload test</title><style>body{margin:24px;background:#151219;color:white}#player{position:relative;width:900px;height:506px}video{width:100%;height:100%;background:#262130}</style><div id="player"><video muted playsinline></video></div><script>
const video=document.querySelector('video'),canvas=document.createElement('canvas');canvas.width=900;canvas.height=506;const context=canvas.getContext('2d');setInterval(()=>{context.fillStyle='#262130';context.fillRect(0,0,900,506)},100);video.srcObject=canvas.captureStream(10);
const track=video.addTextTrack('captions','English','en');for(let i=0;i<80;i++)track.addCue(new VTTCue(i*5,i*5+4,'Caption '+i));track.mode='showing';window.pauseEvents=0;video.addEventListener('pause',()=>window.pauseEvents++);video.play().then(()=>window.fixtureReady=true);
</script>`;
const server=createServer(async(q,r)=>{if(q.method==='POST'){let body='';for await(const c of q)body+=c;requests++;pending.push({texts:JSON.parse(body).texts,response:r,path:q.url});}else r.writeHead(200,{'content-type':'text/html;charset=utf-8'}).end(html)});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin=`http://127.0.0.1:${server.address().port}`;
let firefox;const report={passed:false,checks:[],realAIRequests:0};const check=n=>{report.checks.push(n);console.log('PASS:',n)};
async function waitFor(read,predicate=Boolean,timeout=10000){let value;const deadline=Date.now()+timeout;do{value=await read();if(predicate(value))return value;await delay(50)}while(Date.now()<deadline);throw Error(`Preload did not settle: ${JSON.stringify(value)}`)}
function complete(){const job=pending.shift();assert.ok(job);assert.ok(job.texts.length<=24);assert.ok(job.texts.join('').length<=6000);job.response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({translations:job.texts.map(t=>'譯文：'+t)}))}
try{
 let extension=path.join(root,'dist-firefox');
 if(accounts){
  await fs.mkdir(output,{recursive:true});extension=await fs.mkdtemp(path.join(output,'safe-extension-'));await fs.cp(path.join(root,'dist-firefox-chatgpt'),extension,{recursive:true});
  let blocked=0;const disableNative=async directory=>{for(const entry of await fs.readdir(directory,{withFileTypes:true})){const file=path.join(directory,entry.name);if(entry.isDirectory())await disableNative(file);else if(entry.name.endsWith('.js')){const text=await fs.readFile(file,'utf8');if(text.includes('org.wupage.codex_bridge')){await fs.writeFile(file,text.replaceAll('org.wupage.codex_bridge','org.wupage.fixture_do_not_connect'));blocked++}}}};
  await disableNative(extension);assert.ok(blocked>0);report.nativeBridgeBlocked=true;
 }
 firefox=await startFirefox(output,extension,{'media.autoplay.default':0});report.browser=firefox.session.capabilities.browserVersion;report.accountBuild=accounts;
 await firefox.command('WebDriver:Navigate',{url:firefox.base+'options.html'});const control=(await firefox.command('WebDriver:GetWindowHandle')).value;
 const api=async(script)=>{await firefox.command('WebDriver:SwitchToWindow',{handle:control});const raw=await firefox.executeAsync(`const done=arguments[arguments.length-1],chrome=window.wrappedJSObject.chrome;(async()=>{${script}})().then(v=>done(JSON.stringify({value:v})),e=>done(JSON.stringify({error:String(e)})));`);const r=JSON.parse(raw);if(r.error)throw Error(r.error);return r.value};
 await api(`const s=(await chrome.runtime.sendMessage({type:'GET_SETTINGS'})).data;s.activeProviderId='http-template';s.videoTranslation={enabled:true,showOriginal:true,fontSize:22,background:'soft',preferredSource:'auto',enabledSites:[],preloadMode:'half'};Object.assign(s.providers.find(p=>p.id==='http-template'),{url:'${origin}',bodyTemplate:'{"texts":{{json texts}}}',responsePath:'translations'});await chrome.runtime.sendMessage({type:'SAVE_SETTINGS',settings:s});`);
 const tab=await firefox.command('WebDriver:NewWindow',{type:'tab'}),page=(tab.value??tab).handle;const select=()=>firefox.command('WebDriver:SwitchToWindow',{handle:page});await select();
 await firefox.command('WebDriver:Navigate',{url:origin});await waitFor(()=>firefox.execute(`return window.wrappedJSObject.fixtureReady&&!!document.querySelector('[data-wupage-video]')`));assert.equal(requests,0);
 const paused=()=>firefox.execute(`return document.querySelector('video').paused`),toggle=()=>firefox.execute(`document.querySelector('[data-wupage-video]').shadowRoot.querySelector('.session').click()`);
 await toggle();await waitFor(()=>pending.length);assert.equal(await paused(),true);
 complete();await waitFor(()=>pending.length);assert.equal(await paused(),true);
 complete();await waitFor(()=>pending.length);await waitFor(paused,v=>!v);assert.equal(requests,3);
 assert.equal(await firefox.execute(`return document.querySelector('[data-wupage-video]').shadowRoot.querySelector('progress').value`),48);
 check('half mode holds real playback until the initial half is ready, then resumes while batch three is still pending');
 await firefox.execute(`const root=document.querySelector('[data-wupage-video]').shadowRoot;root.querySelector('.toggle').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));`);
 const screenshot=await firefox.command('WebDriver:TakeScreenshot',{full:false});await fs.writeFile(path.join(output,'half-prepared.png'),Buffer.from(screenshot.value,'base64'));
 complete();await waitFor(()=>pending.length);complete();await waitFor(()=>firefox.execute(`return document.querySelector('[data-wupage-video]').shadowRoot.querySelector('progress').value===80`));
 assert.equal(await firefox.execute(`return window.wrappedJSObject.pauseEvents`),1);assert.equal(requests,4);
 check('all 80 captions finish without further playback events or repeated pauses');
 await toggle();await api(`const s=(await chrome.runtime.sendMessage({type:'GET_SETTINGS'})).data;s.videoTranslation.preloadMode='full';await chrome.runtime.sendMessage({type:'SAVE_SETTINGS',settings:s});`);await select();await toggle();
 for(let i=0;i<4;i++){await waitFor(()=>pending.length);assert.equal(await paused(),true);complete();}
 await waitFor(paused,v=>!v);assert.equal(requests,8);
 check('full mode keeps real playback paused through every batch and resumes only when the entire timeline is ready');
 await toggle();
 for(const mode of ['stream','deferred']){
  await api(`const s=(await chrome.runtime.sendMessage({type:'GET_SETTINGS'})).data;s.videoTranslation.preloadMode='${mode}';await chrome.runtime.sendMessage({type:'SAVE_SETTINGS',settings:s});`);await select();
  const pauses=await firefox.execute(`return window.wrappedJSObject.pauseEvents`);
  await toggle();await waitFor(()=>pending.length);assert.equal(await paused(),false);
  for(let i=0;i<4;i++){
   if(i>0)await waitFor(()=>pending.length);
   assert.equal(await paused(),false);
   if(mode==='deferred')assert.equal(await firefox.execute(`return document.querySelector('[data-wupage-video]').shadowRoot.querySelector('.captions').hidden`),true);
   complete();
   if(i<3){await waitFor(()=>pending.length);if(mode==='stream'&&i===0)await waitFor(()=>firefox.execute(`return document.querySelector('[data-wupage-video]').shadowRoot.querySelector('.translation span').textContent.startsWith('譯文：')`));}
  }
  await waitFor(()=>firefox.execute(`return document.querySelector('[data-wupage-video]').shadowRoot.querySelector('progress').value===80`));
  await waitFor(()=>firefox.execute(`return !document.querySelector('[data-wupage-video]').shadowRoot.querySelector('.captions').hidden`));
  const shown=await firefox.execute(`const r=document.querySelector('[data-wupage-video]').shadowRoot;return {time:document.querySelector('video').currentTime,source:r.querySelector('.source span').textContent,translation:r.querySelector('.translation span').textContent,busy:r.querySelector('.toggle').getAttribute('aria-busy')};`);
  assert.equal(shown.source,'Caption '+Math.floor(shown.time/5));assert.equal(shown.translation,'譯文：'+shown.source);assert.equal(shown.busy,'false');
  assert.equal(await firefox.execute(`return window.wrappedJSObject.pauseEvents`),pauses);
  check(mode==='stream'?'stream mode never pauses and displays matching translations as they arrive':'deferred mode never pauses, hides partial translations, then applies complete captions at the current playback position');
  await toggle();
 }
 await api(`const s=(await chrome.runtime.sendMessage({type:'GET_SETTINGS'})).data;s.videoTranslation.preloadMode='half';await chrome.runtime.sendMessage({type:'SAVE_SETTINGS',settings:s});`);await select();
 await toggle();await waitFor(()=>pending.length);const timeoutPrefix=new Set(pending[0].texts);complete();await waitFor(()=>pending.length);
 const timedOut=pending.shift();
 await waitFor(()=>firefox.execute(`return document.querySelector('[data-wupage-video]').shadowRoot.querySelector('.preparation-label').textContent.includes('自動續譯')`),Boolean,25000);timedOut.response.destroy();
 assert.equal(await firefox.execute(`return document.querySelector('[data-wupage-video]').shadowRoot.querySelector('progress').value`),24);
 await waitFor(()=>pending.length);assert.ok(pending[0].texts.length<=12);
 while(await firefox.execute(`return document.querySelector('[data-wupage-video]').shadowRoot.querySelector('progress').value<80`)){
  await waitFor(()=>pending.length);assert.ok(pending[0].texts.every(t=>!timeoutPrefix.has(t)));const done=await firefox.execute(`return document.querySelector('[data-wupage-video]').shadowRoot.querySelector('progress').value`);complete();
  await waitFor(()=>firefox.execute(`return document.querySelector('[data-wupage-video]').shadowRoot.querySelector('progress').value>${done}`));
 }
 check('a real background timeout automatically resumes with smaller batches and keeps every completed caption');await toggle();
 await toggle();await waitFor(()=>pending.length);const manualPrefix=new Set(pending[0].texts);complete();await waitFor(()=>pending.length);
 pending.shift().response.writeHead(500).end('Fixture failure');
 await waitFor(()=>firefox.execute(`const r=document.querySelector('[data-wupage-video]').shadowRoot;return !r.querySelector('.continue-subtitles').hidden&&r.querySelector('.preparation-label').textContent.includes('已中斷')`));
 await firefox.execute(`document.querySelector('[data-wupage-video]').shadowRoot.querySelector('.continue-subtitles').click()`);
 while(await firefox.execute(`return document.querySelector('[data-wupage-video]').shadowRoot.querySelector('progress').value<80`)){
  await waitFor(()=>pending.length);assert.ok(pending[0].texts.every(t=>!manualPrefix.has(t)));const done=await firefox.execute(`return document.querySelector('[data-wupage-video]').shadowRoot.querySelector('progress').value`);complete();
  await waitFor(()=>firefox.execute(`return document.querySelector('[data-wupage-video]').shadowRoot.querySelector('progress').value>${done}`));
 }
 check('the visible continue button resumes a failed video without re-translating its completed prefix');await toggle();
 await api(`const s=(await chrome.runtime.sendMessage({type:'GET_SETTINGS'})).data;const primary=s.providers.find(p=>p.id==='http-template');s.providers.push({...primary,id:'fixture-secondary',label:'Fixture Secondary',url:'${origin}/secondary'});s.activeProviderId='fixture-secondary';s.videoTranslation.preloadMode='stream';await chrome.runtime.sendMessage({type:'SAVE_SETTINGS',settings:s});`);await select();await toggle();await waitFor(()=>pending.length);
 assert.equal(pending[0].path,'/secondary');const obsolete=pending.shift();
 await api(`const s=(await chrome.runtime.sendMessage({type:'GET_SETTINGS'})).data;s.activeProviderId='http-template';await chrome.runtime.sendMessage({type:'SAVE_SETTINGS',settings:s});`);await select();await waitFor(()=>pending.length);assert.equal(pending[0].path,'/');obsolete.response.destroy();
 while(await firefox.execute(`return document.querySelector('[data-wupage-video]').shadowRoot.querySelector('progress').value<80`)){
  await waitFor(()=>pending.length);assert.equal(pending[0].path,'/');const done=await firefox.execute(`return document.querySelector('[data-wupage-video]').shadowRoot.querySelector('progress').value`);complete();
  await waitFor(()=>firefox.execute(`return document.querySelector('[data-wupage-video]').shadowRoot.querySelector('progress').value>${done}`));
 }
 check('the selected non-account provider handles subtitles, and changing the shared service cancels the old provider');await toggle();
 const debug=await api(`return (await chrome.runtime.sendMessage({type:'GET_TRANSLATION_DEBUG'})).data.tasks.map(t=>t.providerId);`);assert.ok(debug.every(id=>id==='http-template'||id==='fixture-secondary'));
 await select();const before=requests;await delay(300);assert.equal(requests,before);
 check('stopping prevents any further preload request');report.requests=requests;report.passed=true;
}catch(e){report.error=String(e);if(firefox){try{report.diagnostic=await firefox.execute(`const v=document.querySelector('video'),h=document.querySelector('[data-wupage-video]'),r=h?.shadowRoot;return {time:v?.currentTime,paused:v?.paused,tracks:[...v.textTracks].map(t=>({mode:t.mode,cues:t.cues?.length})),enabled:h?.hasAttribute('data-enabled'),status:r?.querySelector('.status')?.textContent,preload:r?.querySelector('.preload')?.value};`);console.log(JSON.stringify(report.diagnostic))}catch{}}throw e}
finally{if(firefox)await firefox.close();for(const job of pending)job.response.destroy();server.closeAllConnections();await new Promise(r=>server.close(r));await fs.mkdir(output,{recursive:true});await fs.writeFile(path.join(output,'report.json'),JSON.stringify(report,null,2));}
