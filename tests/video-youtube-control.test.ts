// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PlayerSubtitleController } from "../src/content/video-player";
import { initVideoSubtitles, VideoSubtitleManager } from "../src/content/video-subtitles";
import { sendRuntimeRequest } from "../src/content/runtime";
import { DEFAULT_SETTINGS, SETTINGS_KEY } from "../src/shared/defaults";
import { VIDEO_PLATFORMS } from "../src/video/platforms";
import type { ExtensionSettings } from "../src/shared/types";
import { YouTubeAiControl } from "../src/content/youtube-ai-control";
vi.mock("../src/shared/chatgpt-build", () => ({ CHATGPT_BUILD: true }));
vi.mock("../src/content/runtime", () => ({ sendRuntimeRequest: vi.fn() }));
vi.mock("../src/video/bridge-client", () => ({ pageSubtitleCatalogue: vi.fn(async()=>undefined), loadPageSubtitles: vi.fn() }));
let player: PlayerSubtitleController;
let settings: ExtensionSettings;
let video: HTMLVideoElement;
let english: TextTrack;
let french: TextTrack;
type SettingsListener=(changes:Record<string,chrome.storage.StorageChange>,area:string)=>void;
const changed=new Set<SettingsListener>();
const flush=async()=>{for(let i=0;i<50;i++)await Promise.resolve();};
const button=()=>document.querySelector<HTMLButtonElement>('.ytp-right-controls .wupage-ai-cc-button')!;
const sessionClick=()=>{button().click();document.querySelector('[data-wupage-video]')!.shadowRoot!.querySelector<HTMLButtonElement>('.session')!.click();};
beforeEach(async()=>{
  vi.useFakeTimers();settings={...structuredClone(DEFAULT_SETTINGS),targetLang:'ja'};
  vi.stubGlobal('location',new URL('https://www.youtube.com/watch?v=fixture'));
  vi.stubGlobal('chrome',{storage:{onChanged:{addListener:(fn:SettingsListener)=>changed.add(fn),removeListener:(fn:SettingsListener)=>changed.delete(fn)}}});
  document.body.innerHTML='<div id="movie_player" style="position:relative"><video></video><div class="ytp-right-controls"><button class="ytp-subtitles-button" aria-pressed="true">CC</button><button class="ytp-settings-button">Settings</button><button class="ytp-fullscreen-button">Fullscreen</button></div></div>';
  video=document.querySelector('video')!;
  english={kind:'captions',label:'English',language:'en',mode:'showing',cues:[{startTime:0,endTime:60,text:'Welcome to this video.'}]} as unknown as TextTrack;
  french={kind:'captions',label:'French',language:'fr',mode:'disabled',cues:[{startTime:0,endTime:60,text:'Bienvenue dans cette vidéo.'}]} as unknown as TextTrack;
  Object.defineProperty(video,'textTracks',{configurable:true,value:[english,french]});
  vi.spyOn(video,'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,900,506));
  vi.spyOn(video.parentElement!,'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,900,506));
  vi.mocked(sendRuntimeRequest).mockImplementation(async request=>{
    if(request.type==='GET_SETTINGS')return structuredClone(settings);
    if(request.type==='SAVE_SETTINGS'){settings=structuredClone(request.settings);return null;}
    if(request.type==='TRANSLATE_VIDEO_SUBTITLES')return {translations:request.texts.map(()=>request.targetLang==='de'?'Deutsche Untertitel':'日本語の字幕'),cached:0};
    return null;
  });
  player=new PlayerSubtitleController(video,video.parentElement!,VIDEO_PLATFORMS[0]);await flush();
});
afterEach(()=>{
  player.dispose();window.dispatchEvent(new Event('pagehide'));changed.clear();vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllGlobals();vi.mocked(sendRuntimeRequest).mockReset();document.body.replaceChildren();
});
it('shows one idle button before the gear and starts no translation on discovery',()=>{
  expect(document.querySelectorAll('.wupage-ai-cc-button')).toHaveLength(1);
  expect(button().nextElementSibling?.className).toBe('ytp-settings-button');
  expect(button().getAttribute('aria-pressed')).toBe('false');
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toBe(false);
});
it.each(['microsoft-web-translate','google-web-translate','chatgpt-desktop','gemini-desktop','claude-desktop'])('uses the selected %s service for subtitles without substituting another provider',async id=>{
  settings.activeProviderId=id;sessionClick();await flush();
  const requests=vi.mocked(sendRuntimeRequest).mock.calls.map(([r])=>r).filter(r=>r.type==='TRANSLATE_VIDEO_SUBTITLES');
  expect(requests.length).toBeGreaterThan(0);expect(requests.every(r=>r.providerId===id)).toBe(true);
  const select=player.view.root.querySelector<HTMLSelectElement>('.provider')!;
  expect(select.value).toBe(id);expect(select.selectedOptions[0].disabled).toBe(false);
  expect(player.view.root.querySelector('.service-summary')?.textContent).toContain(settings.providers.find(p=>p.id===id)!.label.split('（')[0]);
});
it('saves the subtitle service back to the shared selection while idle without starting translation',async()=>{
  const select=player.view.root.querySelector<HTMLSelectElement>('.provider')!;
  expect([...select.options].find(p=>p.value==='microsoft-web-translate')!.disabled).toBe(false);
  select.value='microsoft-web-translate';select.dispatchEvent(new Event('change'));await flush();
  expect(settings.activeProviderId).toBe('microsoft-web-translate');expect(player.enabled).toBe(false);
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toBe(false);
});
it('switches an active video to the newly selected service and discards late results from the old service',async()=>{
  let finish!:(value:unknown)=>void;const original=vi.mocked(sendRuntimeRequest).getMockImplementation()!;
  vi.mocked(sendRuntimeRequest).mockImplementation(r=>r.type==='TRANSLATE_VIDEO_SUBTITLES'
    ?r.providerId==='microsoft-web-translate'?new Promise(resolve=>{finish=resolve}):Promise.resolve({translations:r.texts.map(()=>'Google 譯文'),cached:0})
    :original(r));
  settings.activeProviderId='microsoft-web-translate';sessionClick();await flush();
  settings={...settings,activeProviderId:'google-web-translate'};changed.forEach(fn=>fn({[SETTINGS_KEY]:{newValue:settings}},'local'));await flush();
  expect(player.view.root.querySelector('.translation span')?.textContent).toBe('Google 譯文');
  finish({translations:['舊服務譯文'],cached:0});await flush();
  expect(player.view.root.querySelector('.translation span')?.textContent).toBe('Google 譯文');
  const ids=vi.mocked(sendRuntimeRequest).mock.calls.flatMap(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES'?[r.providerId]:[]);
  expect(ids).toEqual(['microsoft-web-translate','google-web-translate']);
});
it.each(['missing','disabled'])('reports a %s service without silently falling back to ChatGPT',async state=>{
  settings.videoTranslation={...settings.videoTranslation!,enabled:true};settings.activeProviderId=state==='missing'?'missing-provider':'microsoft-web-translate';
  if(state==='disabled')settings.providers.find(p=>p.id===settings.activeProviderId)!.enabled=false;
  await player.start();await flush();expect(player.subtitlePhase).toBe('error');
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toBe(false);
});
it('a second native-button click closes the menu even after a real pointerdown',async()=>{
  button().click();expect(player.view.panelOpen).toBe(true);
  button().dispatchEvent(new Event('pointerdown',{bubbles:true,composed:true}));
  expect(player.view.panelOpen).toBe(true);
  button().click();expect(player.view.panelOpen).toBe(false);
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toBe(false);
});
it('the fallback AI control opens the same menu and supports right-click without translating',async()=>{
  document.querySelector('.ytp-right-controls')!.remove();await flush();
  const fallback=player.view.root.querySelector<HTMLButtonElement>('.toggle')!;
  fallback.click();expect(player.view.panelOpen).toBe(true);expect(player.enabled).toBe(false);
  fallback.click();expect(player.view.panelOpen).toBe(false);
  const event=new MouseEvent('contextmenu',{bubbles:true,cancelable:true});fallback.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);expect(player.view.panelOpen).toBe(true);
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toBe(false);
});
it('Shorts keeps its own entry even if YouTube leaves a hidden long-video controls bar attached',async()=>{
  vi.stubGlobal('location',new URL('https://www.youtube.com/shorts/fixture'));player.position();await flush();
  expect(document.querySelectorAll('.wupage-ai-cc-button')).toHaveLength(0);expect(player.view.host.hasAttribute('data-native-controls')).toBe(false);
  const fallback=player.view.root.querySelector<HTMLButtonElement>('.toggle')!;fallback.click();expect(player.view.panelOpen).toBe(true);expect(player.enabled).toBe(false);
  vi.stubGlobal('location',new URL('https://www.youtube.com/watch?v=fixture'));player.position();await flush();
  expect(document.querySelectorAll('.wupage-ai-cc-button')).toHaveLength(1);expect(player.view.host.hasAttribute('data-native-controls')).toBe(true);
});
it('quick menu settings save without translating and stay synchronized with the detailed page',async()=>{
  button().click();
  const font=player.view.root.querySelector<HTMLSelectElement>('.quick-font')!;font.value='32';font.dispatchEvent(new Event('change'));await flush();
  expect(settings.videoTranslation?.fontSize).toBe(32);expect(player.view.root.querySelector<HTMLSelectElement>('.font')!.value).toBe('32');
  const target=player.view.root.querySelector<HTMLSelectElement>('.quick-target')!;target.value='de';target.dispatchEvent(new Event('change'));await flush();
  expect(settings.targetLang).toBe('de');expect(player.view.root.querySelector<HTMLSelectElement>('.target')!.value).toBe('de');
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toBe(false);
});
it('left-click opens the compact menu and only the once action starts translation',async()=>{
  button().click();await flush();
  expect(player.view.panelOpen).toBe(true);expect(player.view.root.querySelector<HTMLElement>('.menu-main')!.hidden).toBe(false);
  expect(player.view.root.querySelector<HTMLElement>('.settings-content')!.hidden).toBe(true);
  expect(player.enabled).toBe(false);expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toBe(false);
  player.view.root.querySelector<HTMLButtonElement>('.session')!.click();await flush();
  expect(player.enabled).toBe(true);expect(settings.videoTranslation?.accountAutoSites??[]).toEqual([]);
  player.view.root.querySelector<HTMLButtonElement>('.open-settings')!.click();
  expect(player.view.root.querySelector<HTMLElement>('.settings-content')!.hidden).toBe(false);
  player.view.root.querySelector<HTMLButtonElement>('.back')!.click();expect(player.view.root.querySelector<HTMLElement>('.menu-main')!.hidden).toBe(false);
});
it('downloads original subtitles without translating and keeps completed bilingual subtitles after stopping',async()=>{
  const downloaded:string[]=[];
  vi.stubGlobal('URL',Object.assign(class extends window.URL {},{createObjectURL:vi.fn(()=> 'blob:subtitle-fixture'),revokeObjectURL:vi.fn()}));
  vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(function(this:HTMLAnchorElement){downloaded.push(this.download);});
  button().click();player.view.root.querySelector<HTMLButtonElement>('.open-download')!.click();
  const mode=player.view.root.querySelector<HTMLSelectElement>('.download-mode')!;mode.value='original';
  player.view.root.querySelector<HTMLButtonElement>('.save-subtitles')!.click();await flush();
  expect(downloaded[0]).toMatch(/original\.srt$/);expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toBe(false);
  sessionClick();await flush();sessionClick();await flush();
  const calls=vi.mocked(sendRuntimeRequest).mock.calls.filter(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES').length;
  mode.value='bilingual';player.view.root.querySelector<HTMLButtonElement>('.save-subtitles')!.click();await flush();
  expect(downloaded[1]).toMatch(/bilingual\.srt$/);
  expect(vi.mocked(sendRuntimeRequest).mock.calls.filter(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toHaveLength(calls);
});
it('applies appearance settings to the shared subtitle box without starting another translation',async()=>{
  sessionClick();await flush();
  const calls=vi.mocked(sendRuntimeRequest).mock.calls.filter(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES').length;
  player.view.root.querySelector<HTMLButtonElement>('.open-settings')!.click();
  for(const [selector,value]of [['.font','38'],['.source-font','32'],['.subtitle-order','translation-first'],['.source-color','#ffee00'],['.background-opacity','50'],['.bottom-offset','20']]){
    const input=player.view.root.querySelector<HTMLInputElement|HTMLSelectElement>(selector)!;input.value=value;input.dispatchEvent(new Event('change'));await flush();
  }
  expect(settings.videoTranslation).toMatchObject({fontSize:38,sourceFontSize:32,subtitleOrder:'translation-first',sourceColor:'#ffee00',backgroundOpacity:50,bottomOffset:20});
  expect(player.view.host.style.getPropertyValue('--wp-video-bg')).toBe('rgba(0,0,0,0.5)');
  expect(player.view.host.style.getPropertyValue('--wp-source-order')).toBe('1');
  expect(vi.mocked(sendRuntimeRequest).mock.calls.filter(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toHaveLength(calls);
});
it('right-click opens settings above the native AI button without starting translation or YouTube context menus',async()=>{
  const siteMenu=vi.fn();video.parentElement!.addEventListener('contextmenu',siteMenu);
  vi.spyOn(button(),'getBoundingClientRect').mockReturnValue(new DOMRect(700,600,52,48));
  const event=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2});
  button().dispatchEvent(event);await flush();
  const panel=player.view.root.querySelector<HTMLElement>('.panel')!;
  expect(event.defaultPrevented).toBe(true);expect(siteMenu).not.toHaveBeenCalled();
  expect(panel.hidden).toBe(false);expect(panel.getAttribute('role')).toBe('dialog');
  expect(Number.parseFloat(panel.style.getPropertyValue('--wp-panel-top'))+430).toBeLessThan(600);
  expect(button().getAttribute('aria-expanded')).toBe('true');expect(button().getAttribute('aria-pressed')).toBe('false');
  expect(player.view.root.querySelector<HTMLInputElement>('.automatic')!.disabled).toBe(false);
  expect(player.view.root.querySelector<HTMLInputElement>('.automatic')!.checked).toBe(false);
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES'||r.type==='SAVE_SETTINGS')).toBe(false);
  player.view.root.querySelector('.target')!.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
  expect(panel.hidden).toBe(true);expect(button().getAttribute('aria-expanded')).toBe('false');expect(document.activeElement).toBe(button());
});
it.each(['ContextMenu','F10'])('opens subtitle settings with the keyboard menu shortcut %s',async key=>{
  button().dispatchEvent(new KeyboardEvent('keydown',{key,shiftKey:key==='F10',bubbles:true,cancelable:true}));await flush();
  expect(player.view.panelOpen).toBe(true);expect(player.enabled).toBe(false);
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toBe(false);
  player.view.root.querySelector<HTMLButtonElement>('.close')!.click();
  expect(player.view.panelOpen).toBe(false);expect(document.activeElement).toBe(button());
});
it('saves subtitle size, original-text display and language from the right-click panel without translating',async()=>{
  button().dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}));
  const font=player.view.root.querySelector<HTMLSelectElement>('.font')!;font.value='26';font.dispatchEvent(new Event('change'));await flush();
  const target=player.view.root.querySelector<HTMLSelectElement>('.target')!;target.value='de';target.dispatchEvent(new Event('change'));await flush();
  const original=player.view.root.querySelector<HTMLInputElement>('.original')!;original.checked=false;original.dispatchEvent(new Event('change'));await flush();
  expect(settings.videoTranslation).toMatchObject({fontSize:26,showOriginal:false,enabled:false});expect(settings.targetLang).toBe('de');
  expect(player.view.host.style.getPropertyValue('--wp-video-font')).toBe('26px');
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toBe(false);
  player.dispose();player=new PlayerSubtitleController(video,video.parentElement!,VIDEO_PLATFORMS[0]);await flush();
  button().dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}));
  expect(player.view.root.querySelector<HTMLSelectElement>('.font')!.value).toBe('26');
  expect(player.view.root.querySelector<HTMLSelectElement>('.target')!.value).toBe('de');
  expect(player.view.root.querySelector<HTMLInputElement>('.original')!.checked).toBe(false);
  sessionClick();await flush();
  expect(settings.videoTranslation!.showOriginal).toBe(false);
  expect(player.view.root.querySelector('.source span')!.textContent).toBe('');
  expect(player.view.root.querySelector('.translation span')!.textContent).toBe('Deutsche Untertitel');
});
it('starts automatic CC only after explicit site opt-in and preserves other sites when disabling it',async()=>{
  settings.videoTranslation={...settings.videoTranslation!,accountAutoSites:['example.org']};
  changed.forEach(fn=>fn({[SETTINGS_KEY]:{newValue:settings}},'local'));await flush();
  button().dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}));
  const automatic=player.view.root.querySelector<HTMLInputElement>('.automatic')!;
  automatic.checked=true;automatic.dispatchEvent(new Event('change'));await flush();
  expect(settings.videoTranslation).toMatchObject({enabled:true,accountAutoSites:['example.org','youtube']});
  expect(player.enabled).toBe(true);
  expect(vi.mocked(sendRuntimeRequest).mock.calls.filter(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toHaveLength(1);
  automatic.checked=false;automatic.dispatchEvent(new Event('change'));await flush();
  expect(settings.videoTranslation!.accountAutoSites).toEqual(['example.org']);
  sessionClick();await flush();
  const font=player.view.root.querySelector<HTMLSelectElement>('.font')!;font.value='26';font.dispatchEvent(new Event('change'));await flush();
  expect(player.enabled).toBe(false);
  expect(vi.mocked(sendRuntimeRequest).mock.calls.filter(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toHaveLength(1);
});
it.each([false,true])('starts the next YouTube video automatically only for site opt-in: %s',async automatic=>{
  player.dispose();settings.videoTranslation={...settings.videoTranslation!,enabled:true,accountAutoSites:automatic?['youtube']:[]};
  const manager=new VideoSubtitleManager();await flush();
  try{
    if(!automatic){sessionClick();await flush();}
    expect(manager.enabled).toBe(true);
    vi.stubGlobal('location',new URL('https://www.youtube.com/watch?v=next-fixture'));
    Object.defineProperty(english,'cues',{configurable:true,value:[{startTime:0,endTime:60,text:'Next video subtitle.'}]});
    manager.refresh();await flush();
    expect(manager.enabled).toBe(automatic);expect(document.querySelectorAll('.wupage-ai-cc-button')).toHaveLength(1);
    expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES'&&r.texts.includes('Next video subtitle.'))).toBe(automatic);
  }finally{manager.dispose();}
});
it('does not auto-translate YouTube home page previews even when watch-page automatic CC is enabled',async()=>{
  player.dispose();settings.videoTranslation={...settings.videoTranslation!,enabled:true,accountAutoSites:['youtube']};
  vi.stubGlobal('location',new URL('https://www.youtube.com/'));
  player=new PlayerSubtitleController(video,video.parentElement!,VIDEO_PLATFORMS[0]);await flush();
  expect(player.enabled).toBe(false);
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toBe(false);
});
it('does not turn legacy automatic rules into AI account consent during upgrade',async()=>{
  player.dispose();settings.videoTranslation={...settings.videoTranslation!,enabled:true,enabledSites:['youtube']};
  player=new PlayerSubtitleController(video,video.parentElement!,VIDEO_PLATFORMS[0]);await flush();
  expect(player.enabled).toBe(false);expect(player.view.root.querySelector<HTMLInputElement>('.automatic')!.checked).toBe(false);
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toBe(false);
});
it('enables CC directly and translates English to the saved target, then stops',async()=>{
  const playerClick=vi.fn();video.parentElement!.addEventListener('click',playerClick);
  sessionClick();await flush();
  expect(settings.videoTranslation).toMatchObject({enabled:true,showOriginal:true,enabledSites:[]});
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES'&&r.sourceLang==='en'&&r.targetLang==='ja'&&r.providerId==='chatgpt-desktop')).toBe(true);
  expect(player.view.root.querySelector('.source span')!.textContent).toBe('Welcome to this video.');
  expect(player.view.root.querySelector('.translation span')!.textContent).toBe('日本語の字幕');
  expect(button().getAttribute('aria-pressed')).toBe('true');expect(playerClick).not.toHaveBeenCalled();
  sessionClick();await flush();expect(player.enabled).toBe(false);expect(button().getAttribute('aria-pressed')).toBe('false');
});
it('starts subtitles on HTTP pages where crypto.randomUUID is unavailable',async()=>{
  const getRandomValues=crypto.getRandomValues.bind(crypto);
  vi.stubGlobal('crypto',{getRandomValues});
  sessionClick();await flush();
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toBe(true);
  expect(player.view.root.querySelector('.translation span')!.textContent).toBe('日本語の字幕');
});
it('keeps loading visible through a delayed AI response, then clears it on completion and stop',async()=>{
  let finish!:(value:unknown)=>void;
  const original=vi.mocked(sendRuntimeRequest).getMockImplementation()!;
  vi.mocked(sendRuntimeRequest).mockImplementation(request=>request.type==='TRANSLATE_VIDEO_SUBTITLES'?new Promise(resolve=>{finish=resolve;}):original(request));
  sessionClick();
  expect(button().getAttribute('aria-busy')).toBe('true');
  await flush();
  expect(player.subtitlePhase).toBe('loading');
  expect(button().getAttribute('aria-busy')).toBe('true');
  expect(player.view.root.querySelector('.toggle')!.getAttribute('aria-busy')).toBe('true');
  finish({translations:['日本語の字幕'],cached:0});await flush();
  expect(button().getAttribute('aria-busy')).toBe('false');
  expect(player.view.root.querySelector('.toggle')!.getAttribute('aria-busy')).toBe('false');
  sessionClick();await flush();
  expect(player.subtitlePhase).toBe('idle');
  expect(button().getAttribute('aria-busy')).toBe('false');
});
it('continues from completed captions through the visible retry control instead of starting the video over',async()=>{
  Object.defineProperty(english,'cues',{value:Array.from({length:80},(_,i)=>({startTime:i*5,endTime:i*5+4,text:`Caption ${i}`}))});
  const requests:string[][]=[];let fail=true;
  const original=vi.mocked(sendRuntimeRequest).getMockImplementation()!;
  vi.mocked(sendRuntimeRequest).mockImplementation(async r=>{
    if(r.type!=='TRANSLATE_VIDEO_SUBTITLES')return original(r);
    requests.push(r.texts);if(requests.length>1&&fail)throw new Error('Quota exceeded');
    return {translations:r.texts.map(t=>`譯:${t}`),cached:0};
  });
  sessionClick();await flush();expect(player.subtitlePhase).toBe('error');
  expect(player.view.root.querySelector('.preparation-label')?.textContent).toContain('已中斷');
  const retry=player.view.root.querySelector<HTMLButtonElement>('.continue-subtitles')!;expect(retry.hidden).toBe(false);
  fail=false;retry.click();await flush();await flush();
  expect(player.view.root.querySelector('.preparation-label')?.textContent).toContain('80 / 80');
  expect(requests.slice(2).flat().some(t=>Number(t.split(' ')[1])<24)).toBe(false);expect(retry.hidden).toBe(true);
});
it.each(['complete','stop','error'] as const)('keeps native, pill and menu rings busy through background preloading, then restores them on %s',async outcome=>{
  Object.defineProperty(english,'cues',{value:Array.from({length:80},(_,i)=>({startTime:i*5,endTime:i*5+4,text:`Caption ${i}`}))});
  const pending:Array<{texts:string[];resolve:(value:unknown)=>void;reject:(error:Error)=>void}>=[];
  const original=vi.mocked(sendRuntimeRequest).getMockImplementation()!;
  vi.mocked(sendRuntimeRequest).mockImplementation(request=>request.type==='TRANSLATE_VIDEO_SUBTITLES'
    ?new Promise((resolve,reject)=>pending.push({texts:request.texts,resolve,reject})):original(request));
  sessionClick();await flush();
  for(let i=0;i<2;i++){pending[i].resolve({translations:pending[i].texts.map(t=>`譯:${t}`),cached:0});await flush()}
  expect(player.subtitlePhase).toBe('active');expect(pending).toHaveLength(3);
  const controls=[button(),player.view.root.querySelector('.toggle')!,player.view.root.querySelector('.session')!];
  controls.forEach(b=>{expect(b.getAttribute('aria-busy')).toBe('true');expect(b.querySelector('.wupage-video-busy-ring')).not.toBeNull()});
  if(outcome==='complete')for(let i=2;i<4;i++){pending[i].resolve({translations:pending[i].texts.map(t=>`譯:${t}`),cached:0});await flush()}
  else if(outcome==='stop'){player.stop();pending[2].resolve({translations:pending[2].texts.map(t=>`譯:${t}`),cached:0});await flush();expect(pending).toHaveLength(3)}
  else {pending[2].reject(new Error('Quota exceeded'));await flush();expect(player.subtitlePhase).toBe('error')}
  controls.forEach(b=>expect(b.getAttribute('aria-busy')).toBe('false'));
  expect(button().querySelector('[data-icon="microchip"]')).not.toBeNull();
});
it('follows another CC language and a changed target language',async()=>{
  sessionClick();await flush();
  english.mode='hidden';french.mode='showing';await vi.advanceTimersByTimeAsync(240);await flush();
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES'&&r.sourceLang==='fr'&&r.targetLang==='ja')).toBe(true);
  settings={...settings,targetLang:'de'};changed.forEach(fn=>fn({[SETTINGS_KEY]:{newValue:settings}},'local'));await flush();
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES'&&r.sourceLang==='fr'&&r.targetLang==='de')).toBe(true);
  expect(player.view.root.querySelector('.translation span')!.textContent).toBe('Deutsche Untertitel');
});
it('uses the selected desktop account and its model for CC instead of forcing Codex',async()=>{
  settings={...settings,activeProviderId:'claude-desktop',providers:[...settings.providers,{id:'claude-desktop',type:'chatgpt-desktop',engine:'claude',model:'haiku',label:'Claude'}]};
  changed.forEach(fn=>fn({[SETTINGS_KEY]:{newValue:settings}},'local'));await flush();
  sessionClick();await flush();
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES'&&r.providerId==='claude-desktop')).toBe(true);
  expect(player.view.root.querySelector<HTMLSelectElement>('.provider')!.disabled).toBe(false);
});
it('captures the selected CC before restoring tracks during a restart',async()=>{
  sessionClick();await flush();
  english.mode='hidden';french.mode='showing';
  await player.start();await flush();
  expect(player.view.root.querySelector('.source span')!.textContent).toBe('Bienvenue dans cette vidéo.');
  expect(vi.mocked(sendRuntimeRequest).mock.calls.at(-1)?.[0]).toMatchObject({type:'TRANSLATE_VIDEO_SUBTITLES',sourceLang:'fr'});
});
it('reattaches once when YouTube replaces the controls and removes itself on disposal',async()=>{
  const controls=document.querySelector('.ytp-right-controls')!;const replacement=controls.cloneNode(false) as Element;
  replacement.innerHTML='<button class="ytp-subtitles-button">CC</button><button class="ytp-settings-button">Settings</button>';controls.replaceWith(replacement);await flush();
  expect(replacement.querySelectorAll('.wupage-ai-cc-button')).toHaveLength(1);
  expect(button().nextElementSibling?.className).toBe('ytp-settings-button');
  player.dispose();replacement.append(document.createElement('span'));await flush();expect(document.querySelector('.wupage-ai-cc-button')).toBeNull();
});
it('removes a cloned AI button when YouTube clones the whole control bar', async()=>{
  const controls=document.querySelector('.ytp-right-controls')!;
  controls.replaceWith(controls.cloneNode(true)); await flush();
  expect(document.querySelectorAll('.wupage-ai-cc-button')).toHaveLength(1);
  expect(button().nextElementSibling?.className).toBe('ytp-settings-button');
  sessionClick(); await flush();
  expect(vi.mocked(sendRuntimeRequest).mock.calls.filter(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toHaveLength(1);
});
it('supersedes an earlier control without observers fighting over the same player', async()=>{
  const toggle=vi.fn(), container=video.parentElement!;
  const replacement=new YouTubeAiControl(container,()=>{},toggle); await flush();
  expect(document.querySelectorAll('.wupage-ai-cc-button')).toHaveLength(1);
  expect(document.querySelectorAll('style[data-wupage-video-style="youtube-control"]')).toHaveLength(1);
  for(let i=0;i<4;i++){document.querySelector('.ytp-right-controls')!.append(document.createElement('span'));await flush();}
  button().click(); expect(toggle).toHaveBeenCalledTimes(1);
  player.dispose(); expect(document.querySelectorAll('.wupage-ai-cc-button')).toHaveLength(1);
  replacement.dispose(); expect(document.querySelectorAll('.wupage-ai-cc-button')).toHaveLength(0);
});
it('does not fight a legacy observer left in a tab after an extension update', async()=>{
  player.dispose();
  const container=video.parentElement!, controls=container.querySelector('.ytp-right-controls')!, gear=controls.querySelector('.ytp-settings-button')!;
  const legacy=document.createElement('button');legacy.className='wupage-ai-cc-button';controls.insertBefore(legacy,gear);
  let repairs=0;
  const previous=new MutationObserver(()=>{
    if(legacy.parentElement===controls&&legacy.nextElementSibling===gear)return;
    if(++repairs>=40){previous.disconnect();return;}
    controls.insertBefore(legacy,gear);
  });previous.observe(container,{childList:true,subtree:true});
  const replacement=new YouTubeAiControl(container,()=>{},()=>{});
  try {await flush();expect(repairs).toBeLessThan(3);expect(replacement.button.isConnected).toBe(true);}
  finally {previous.disconnect();replacement.dispose();legacy.remove();}
});
it('ignores caption text and progress changes while the native button is already attached', async()=>{
  const caption=document.createElement('div');video.parentElement!.append(caption);await flush();
  const scan=vi.spyOn(video.parentElement!,'querySelectorAll');
  for(let i=0;i<30;i++){caption.textContent='Caption '+i;await flush();}
  expect(scan.mock.calls.filter(([selector])=>selector==='.wupage-ai-cc-button')).toHaveLength(0);
});
it('does not remeasure native overlay layouts on every playback tick',async()=>{
  sessionClick();await flush();
  const scan=vi.spyOn(video.parentElement!,'querySelectorAll');
  await vi.advanceTimersByTimeAsync(2000);await flush();
  expect(scan.mock.calls.filter(([selector])=>String(selector).includes('.metadata-container'))).toHaveLength(0);
  window.dispatchEvent(new Event('resize'));
  expect(scan.mock.calls.filter(([selector])=>String(selector).includes('.metadata-container'))).toHaveLength(1);
});
it('creates one controller for multiple YouTube video elements sharing a player', async()=>{
  player.dispose();
  const second=document.createElement('video');video.parentElement!.prepend(second);
  vi.spyOn(second,'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,900,506));
  const manager=new VideoSubtitleManager(); await flush();
  try {
    for(let i=0;i<3;i++){manager.refresh();await flush();expect(document.querySelectorAll('.wupage-ai-cc-button')).toHaveLength(1);expect(document.querySelectorAll('[data-wupage-video]')).toHaveLength(1);}
    video.remove();manager.refresh();await flush();expect(document.querySelectorAll('.wupage-ai-cc-button')).toHaveLength(1);
  }finally{manager.dispose();}
});
it('inserts beside CC and Settings in the new nested YouTube controls',async()=>{
  const controls=document.querySelector('.ytp-right-controls')!;
  controls.innerHTML='<div class="ytp-right-controls-left"><button class="ytp-subtitles-button">CC</button><button class="ytp-settings-button">Settings</button></div><div class="ytp-right-controls-right"><button>Fullscreen</button></div>';await flush();
  expect(button().parentElement?.className).toBe('ytp-right-controls-left');
  expect(button().previousElementSibling?.className).toBe('ytp-subtitles-button');
  expect(button().nextElementSibling?.className).toBe('ytp-settings-button');
});
it('can cancel while enabling the feature without starting a late translation',async()=>{
  let save!:()=>void;const original=vi.mocked(sendRuntimeRequest).getMockImplementation()!;
  vi.mocked(sendRuntimeRequest).mockImplementation(request=>request.type==='SAVE_SETTINGS'?new Promise(resolve=>{save=()=>{settings=request.settings;resolve(null);};}):original(request));
  sessionClick();await flush();expect(button().getAttribute('aria-pressed')).toBe('true');
  sessionClick();save();await flush();
  expect(player.enabled).toBe(false);expect(button().getAttribute('aria-pressed')).toBe('false');
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toBe(false);
});
it('discovers the native entry even while the saved subtitle feature is off',async()=>{
  player.dispose();initVideoSubtitles();await flush();
  expect(settings.videoTranslation?.enabled).toBe(false);expect(button()).not.toBeNull();
  expect(vi.mocked(sendRuntimeRequest).mock.calls.some(([r])=>r.type==='TRANSLATE_VIDEO_SUBTITLES')).toBe(false);
});
