// Shorts puts an absolute app over a zero-height body. Its preloaded comments
// open through a visibility attribute, then scroll inside their own container.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createServer} from 'node:http';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {startFirefox} from './lib/firefox.mjs';
const root=fileURLToPath(new URL('..',import.meta.url)),output=path.join(root,'.npm-cache/youtube-comments-firefox');
const comment=(id,text)=>`<ytd-comment-thread-renderer id="${id}"><ytd-comment-view-model><div id="body"><div id="main"><ytd-expander collapsed><div id="content"><yt-attributed-string id="content-text"><span>${text}</span></yt-attributed-string></div></ytd-expander></div></div></ytd-comment-view-model></ytd-comment-thread-renderer>`;
const html=`<!doctype html><meta charset="utf-8"><title>Shorts comments regression</title><style>
html,body{margin:0;font:16px/1.5 Arial}body{overflow-y:hidden}ytd-app{position:absolute;inset:0;display:block;background:#141218;color:#eee}
h1{position:absolute;top:50px;left:35px;width:360px;font-size:22px}ytd-engagement-panel-section-list-renderer{position:absolute;right:70px;top:70px;width:410px;background:#24202a;padding:16px}ytd-engagement-panel-section-list-renderer[visibility="ENGAGEMENT_PANEL_VISIBILITY_HIDDEN"]{display:none}
#comments-scroll{height:280px;overflow:auto}ytd-comment-thread-renderer{display:block;margin:12px 0 28px}ytd-comment-view-model,ytd-expander{display:block}ytd-expander #content{overflow:hidden;display:flow-root}#body,#main{display:flex;flex-direction:column}#content-text{white-space:pre-wrap}#more{height:370px}#unrelated-clip{height:0;overflow:hidden}
</style><ytd-app><h1>English short video title for testing.</h1><ytd-engagement-panel-section-list-renderer visibility="ENGAGEMENT_PANEL_VISIBILITY_HIDDEN"><div id="comments-scroll">${comment('first','Wonderful video!')}${comment('rich','Please <b>keep</b> making these videos.')}<div id="more"></div>${comment('later','This comment appears after scrolling the comments panel.')}</div></ytd-engagement-panel-section-list-renderer><div id="unrelated-clip"><p>This hidden content must never be translated.</p></div></ytd-app>`;
let requests=0;
const server=createServer(async(q,r)=>{
 if(q.method==='POST'){let body='';for await(const c of q)body+=c;requests++;const texts=JSON.parse(body).texts;r.writeHead(200,{'content-type':'application/json','access-control-allow-origin':'*'}).end(JSON.stringify({translations:texts.map(t=>t.includes('⟪WUPAGESEGMENT')?t.replace(/(⟪WUPAGESEGMENT\d+⟫\n)/g,'$1譯文：'):'譯文：'+t)}));}
 else r.writeHead(200,{'content-type':'text/html;charset=utf-8'}).end(html);
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
let firefox;const report={passed:false,checks:[],realAIRequests:0};const check=n=>{report.checks.push(n);console.log('PASS:',n)};
async function waitFor(script,predicate=Boolean){let v;for(let i=0;i<140;i++){v=await firefox.execute(script);if(predicate(v))return v;await delay(100)}throw new Error(`Comments did not settle: ${JSON.stringify(v)}`)}
try{
 firefox=await startFirefox(output,path.join(root,'dist-firefox-chatgpt'),{'network.dns.localDomains':'www.youtube.com','network.dns.disableIPv6':true,'network.stricttransportsecurity.preloadlist':false,'network.proxy.type':0,'dom.security.https_only_mode':false});
 report.browser=firefox.session.capabilities.browserVersion;
 await firefox.command('WebDriver:Navigate',{url:firefox.base+'options.html'});
 const control=(await firefox.command('WebDriver:GetWindowHandle')).value;
 const api=async(script,input=null)=>{await firefox.command('WebDriver:SwitchToWindow',{handle:control});const raw=await firefox.executeAsync(`const done=arguments[arguments.length-1];const chrome=window.wrappedJSObject.chrome,input=JSON.parse(arguments[0]);(async()=>{${script}})().then(v=>done(JSON.stringify({value:v})),e=>done(JSON.stringify({error:String(e)})));`,[JSON.stringify(input)]);const r=JSON.parse(raw);if(r.error)throw Error(r.error);return r.value};
 await api(`const s=(await chrome.runtime.sendMessage({type:'GET_SETTINGS'})).data;s.activeProviderId='http-template';Object.assign(s.providers.find(p=>p.id==='http-template'),{url:input,bodyTemplate:'{"texts":{{json texts}}}',responsePath:'translations'});await chrome.runtime.sendMessage({type:'SAVE_SETTINGS',settings:s});`, `http://127.0.0.1:${server.address().port}`);
 const tab=await firefox.command('WebDriver:NewWindow',{type:'tab'}),page=(tab.value??tab).handle;
 const select=()=>firefox.command('WebDriver:SwitchToWindow',{handle:page});await select();
 await firefox.command('WebDriver:Navigate',{url:`http://www.youtube.com:${server.address().port}/shorts/fixture`});
 await waitFor(`return !!document.getElementById('wupage-floating-ball')`);
 assert.equal(await firefox.execute(`return document.body.getBoundingClientRect().height`),0);
 await firefox.execute(`document.getElementById('wupage-floating-ball').click()`);
 await waitFor(`return document.querySelector('h1 .wupage-translation:not(.wupage-translation-pending)')?.textContent.startsWith('譯文：')`);
 assert.equal(await firefox.execute(`return document.querySelectorAll('ytd-comment-view-model .wupage-translation,#unrelated-clip .wupage-translation').length`),0);
 check('translation starts on a zero-height Shorts body while genuinely hidden content stays untouched');
 await firefox.execute(`document.querySelector('ytd-engagement-panel-section-list-renderer').setAttribute('visibility','ENGAGEMENT_PANEL_VISIBILITY_EXPANDED')`);
 await waitFor(`return ['first','rich'].every(id=>document.querySelector('#'+id+' .wupage-translation:not(.wupage-translation-pending)')?.textContent.startsWith('譯文：'))`);
 check('opening preloaded comments using only the visibility attribute translates both complete comments');
 const layout=await firefox.execute(`return ['first','rich'].map(id=>{const n=document.querySelector('#'+id+' #content-text'),o=n.querySelector('.wupage-translation'),c=n.parentElement;return {count:n.querySelectorAll('.wupage-translation').length,mode:o.dataset.wupageMode,bottom:o.getBoundingClientRect().bottom,clipBottom:c.getBoundingClientRect().bottom,bold:n.querySelector('b')?.textContent}})`);
 for(const row of layout){assert.equal(row.count,1);assert.equal(row.mode,'block');assert.ok(row.bottom<=row.clipBottom+1,JSON.stringify(row))}assert.equal(layout[1].bold,'keep');
 check('each comment shows one bilingual block without clipping or changing rich source text');
 await firefox.execute(`document.getElementById('comments-scroll').scrollTop=9999`);
 await waitFor(`return document.querySelector('#later .wupage-translation:not(.wupage-translation-pending)')?.textContent.startsWith('譯文：')`);
 check('scrolling the inner comments panel translates previously clipped comments');
 await firefox.execute(`document.getElementById('comments-scroll').insertAdjacentHTML('beforeend',arguments[0]);document.getElementById('comments-scroll').scrollTop=9999`,[comment('added','A newly loaded reply must also be translated.')]);
 await waitFor(`return document.querySelector('#added .wupage-translation:not(.wupage-translation-pending)')?.textContent.startsWith('譯文：')`);
 check('newly loaded replies join the active translation session');
 const before=requests;await firefox.execute(`document.getElementById('wupage-floating-ball').click()`);await waitFor(`return document.querySelectorAll('.wupage-translation').length===0`);
 await firefox.execute(`document.querySelector('ytd-engagement-panel-section-list-renderer').setAttribute('visibility','ENGAGEMENT_PANEL_VISIBILITY_HIDDEN')`);
 await firefox.execute(`document.querySelector('ytd-engagement-panel-section-list-renderer').setAttribute('visibility','ENGAGEMENT_PANEL_VISIBILITY_EXPANDED')`);await delay(650);
 assert.equal(requests,before);assert.equal(await firefox.execute(`return document.querySelectorAll('.wupage-translation').length`),0);
 check('show-original stops translation even if the comments panel is reopened');
 report.mockRequests=requests;report.passed=true;
}catch(e){report.error=String(e);throw e}
finally{if(firefox)await firefox.close();await new Promise(r=>server.close(r));await fs.mkdir(output,{recursive:true});await fs.writeFile(path.join(output,'report.json'),JSON.stringify(report,null,2));}
