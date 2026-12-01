import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSubtitles, SubtitleTranslator, type SubtitleCue } from "../src/video/subtitles";

const cues: SubtitleCue[] = [
  { start: 0, end: 3, text: "Hello" }, { start: 20, end: 24, text: "Later" }
];
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

describe("subtitle files", () => {
  it("parses BOM/CRLF SRT, formatting, entities and overlapping cues", () => {
    expect(parseSubtitles('\uFEFF1\r\n00:00:01,250 --> 00:00:03,500\r\n<i>Hello &amp; bye</i>\r\nSecond line\r\n\r\n2\r\n00:00:02,000 --> 00:00:04,000\r\n&#x4f60;&#22909;'))
      .toEqual([{ start: 1.25, end: 3.5, text: "Hello & bye\nSecond line" }, { start: 2, end: 4, text: "你好" }]);
  });
  it("reads VTT identifiers and cue settings, ignoring metadata blocks", () => {
    expect(parseSubtitles('WEBVTT\nKind: captions\n\nNOTE a note\nignored\n\nSTYLE\n::cue { color: red }\n\nsecond\n00:02.000 --> 00:04.000 align:start\n<v John><c.highlight>Later</c></v>\n\nfirst\n00:00.000 --> 00:01.000\nHi'))
      .toEqual([{ start: 0, end: 1, text: "Hi" }, { start: 2, end: 4, text: "Later" }]);
  });
  it.each(["", "hello", "WEBVTT\n\nNOTE no cues", "1\n00:60:00,000 --> 01:00:01,000\nBad", "1\n00:00:02,000 --> 00:00:01,000\nBad"])("rejects invalid or empty files: %s", source => {
    expect(() => parseSubtitles(source)).toThrow();
  });
  it("rejects oversized cues instead of sending unbounded provider requests", () => {
    expect(() => parseSubtitles(`00:00.000 --> 00:01.000\n${"a".repeat(4001)}`)).toThrow("过长");
  });
});

describe("preload timeout recovery", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const long = Array.from({length:80},(_,i)=>({start:i*5,end:i*5+4,text:`Caption ${i}`}));
  it("retries a timeout with a smaller batch and never translates the completed prefix again",async()=>{
    const translate=vi.fn(async(texts:string[])=>texts.map(t=>`譯:${t}`))
      .mockImplementationOnce(async texts=>texts.map(t=>`譯:${t}`))
      .mockRejectedValueOnce(new Error("The operation timed out."));
    const session=new SubtitleTranslator(()=>long,translate,vi.fn(),90,undefined,"half");
    session.update(0);await flush();
    expect(session.preparation()).toMatchObject({completed:24,stage:"retrying",retryAttempt:1});expect(session.error).toBe("");
    await vi.advanceTimersByTimeAsync(1999);expect(translate).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);await flush();
    expect(session.preparation()).toMatchObject({completed:80,stage:"complete"});
    expect(translate.mock.calls.slice(2).every(([texts])=>texts.length<=12)).toBe(true);
    expect(translate.mock.calls.slice(2).flatMap(([texts])=>texts).some(t=>Number(t.split(" ")[1])<24)).toBe(false);
    session.dispose();
  });
  it("stops after two automatic retries and lets manual retry preserve all completed captions",async()=>{
    const translate=vi.fn(async(_texts:string[]):Promise<string[]>=>{throw new Error("AI 翻譯逾時")})
      .mockImplementationOnce(async texts=>texts.map(t=>`譯:${t}`));
    const session=new SubtitleTranslator(()=>long,translate,vi.fn(),90,undefined,"half");
    session.update(0);await flush();await vi.advanceTimersByTimeAsync(7000);await flush();
    expect(translate).toHaveBeenCalledTimes(4);expect(session.error).toContain("逾時");
    expect(session.preparation()).toMatchObject({completed:24,stage:"error"});
    session.update(1);await vi.advanceTimersByTimeAsync(60000);expect(translate).toHaveBeenCalledTimes(4);
    translate.mockImplementation(async texts=>texts.map(t=>`譯:${t}`));session.retry();await flush();await flush();
    expect(session.preparation()).toMatchObject({completed:80,stage:"complete"});
    expect(translate.mock.calls.slice(4).flatMap(([texts])=>texts).some(t=>Number(t.split(" ")[1])<24)).toBe(false);session.dispose();
  });
  it("does not retry quota or login errors, and stopping cancels a scheduled retry",async()=>{
    const quota=vi.fn(async()=>{throw new Error("Quota exceeded")});
    const first=new SubtitleTranslator(()=>long,quota,vi.fn(),90,undefined,"full");
    first.update(0);await flush();await vi.runAllTimersAsync();expect(quota).toHaveBeenCalledOnce();expect(first.error).toContain("Quota");first.dispose();
    const timeout=vi.fn(async()=>{throw new Error("The operation timed out.")}),changed=vi.fn();
    const second=new SubtitleTranslator(()=>long,timeout,changed,90,undefined,"full");
    second.update(0);await flush();expect(second.preparation()?.stage).toBe("retrying");second.dispose();changed.mockClear();
    await vi.runAllTimersAsync();expect(timeout).toHaveBeenCalledOnce();expect(changed).not.toHaveBeenCalled();
  });
});

describe("subtitle translation scheduling", () => {
  it.each(["half", "full", "stream", "deferred"] as const)("preloads an entire long timeline in %s mode without playback events or cache refill loops", async mode => {
    const long = Array.from({length: 600}, (_, i) => ({start: i * 5, end: i * 5 + 4, text: `Caption ${i}`}));
    const translate = vi.fn(async (texts: string[]) => texts.map(text => `譯:${text}`));
    const session = new SubtitleTranslator(() => long, translate, vi.fn(), 90, undefined, mode);
    session.update(0);
    for (let i=0;i<30;i++) await flush();
    expect(session.preparation()).toMatchObject({ready:true,completed:600,total:600});
    expect(translate).toHaveBeenCalledTimes(25);
    expect(translate.mock.calls.every(([texts]) => texts.length<=24 && texts.join("").length<=6000)).toBe(true);
    session.update(2995);session.update(0);await flush();
    expect(session.current().translation).toBe("譯:Caption 0");
    expect(translate).toHaveBeenCalledTimes(25);
    session.dispose();
  });
  it.each(["stream", "deferred"] as const)("applies the requested %s caption visibility at the current time, without replaying old captions", async mode => {
    const long=Array.from({length:80},(_,i)=>({start:i*5,end:i*5+4,text:`Caption ${i}`}));
    const pending:Array<{texts:string[];finish:(value:string[])=>void}>=[];
    const session=new SubtitleTranslator(()=>long,(texts)=>new Promise(finish=>pending.push({texts,finish})),vi.fn(),90,undefined,mode);
    session.update(0);expect(session.preparation()?.ready).toBe(mode==="stream");
    pending[0].finish(pending[0].texts.map(t=>`譯:${t}`));await flush();session.update(5);
    expect(session.current()).toEqual({source:"Caption 1",translation:mode==="stream"?"譯:Caption 1":""});
    if(mode==="deferred"){
      session.setPreloadMode("stream");expect(session.current().translation).toBe("譯:Caption 1");
      session.setPreloadMode("deferred");expect(session.current().translation).toBe("");
    }
    for(let i=1;i<4;i++){pending[i].finish(pending[i].texts.map(t=>`譯:${t}`));await flush()}
    expect(session.current()).toEqual({source:"Caption 1",translation:"譯:Caption 1"});expect(pending).toHaveLength(4);session.dispose();
  });
  it.each(["half", "full"] as const)("reports %s readiness while later batches continue without advancing the clock", async mode => {
    const long=Array.from({length:80},(_,i)=>({start:i*10,end:i*10+9,text:`Caption ${i}`}));
    const pending:Array<{texts:string[];finish:(value:string[])=>void}>=[];
    const translate=vi.fn((texts:string[])=>new Promise<string[]>(finish=>pending.push({texts,finish})));
    const session=new SubtitleTranslator(()=>long,translate,vi.fn(),90,undefined,mode);
    session.update(0);expect(session.preparation()?.ready).toBe(false);
    pending[0].finish(pending[0].texts.map(t=>`譯:${t}`));await flush();
    expect(session.current().translation).toBe("譯:Caption 0");expect(session.preparation()?.ready).toBe(false);
    pending[1].finish(pending[1].texts.map(t=>`譯:${t}`));await flush();
    expect(session.preparation()?.ready).toBe(mode==="half");
    expect(pending[2].texts[0]).toBe("Caption 48");
    pending[2].finish(pending[2].texts.map(t=>`譯:${t}`));await flush();
    pending[3].finish(pending[3].texts.map(t=>`譯:${t}`));await flush();
    expect(session.preparation()).toMatchObject({ready:true,completed:80,total:80});session.dispose();
  });
  it("keeps useful preload work during a seek, prioritizes the new cue next, then cancels on stop", async () => {
    const long=Array.from({length:80},(_,i)=>({start:i*10,end:i*10+9,text:`Caption ${i}`}));
    const pending:Array<{texts:string[];signal?:AbortSignal;finish:(value:string[])=>void}>=[];
    const translate=vi.fn((texts:string[],signal?:AbortSignal)=>new Promise<string[]>(finish=>pending.push({texts,signal,finish})));
    const changed=vi.fn(),session=new SubtitleTranslator(()=>long,translate,changed,90,undefined,"half");
    session.update(0);session.update(700);expect(pending[0].signal?.aborted).toBe(false);
    pending[0].finish(pending[0].texts.map(t=>`譯:${t}`));await flush();
    expect(session.current().source).toBe("Caption 70");expect(session.current().translation).toBe("");
    expect(pending[1].texts[0]).toBe("Caption 70");
    session.dispose();changed.mockClear();expect(pending[1].signal?.aborted).toBe(true);
    pending[1].finish(pending[1].texts.map(t=>`譯:${t}`));await flush();
    expect(changed).not.toHaveBeenCalled();expect(translate).toHaveBeenCalledTimes(2);
  });
  it("switches preparation modes without cancelling a useful batch or discarding completed translations", async () => {
    const long=Array.from({length:80},(_,i)=>({start:i*5,end:i*5+4,text:`Caption ${i}`}));
    const pending:Array<{texts:string[];signal?:AbortSignal;finish:(value:string[])=>void}>=[];
    const translate=vi.fn((texts:string[],signal?:AbortSignal)=>new Promise<string[]>(finish=>pending.push({texts,signal,finish})));
    const session=new SubtitleTranslator(()=>long,translate,vi.fn(),90,undefined,"half");
    session.update(0);
    for(let i=0;i<2;i++){pending[i].finish(pending[i].texts.map(t=>`譯:${t}`));await flush()}
    expect(session.preparation()?.ready).toBe(true);session.setPreloadMode("full");
    expect(session.preparation()).toMatchObject({ready:false,completed:48});expect(pending[2].signal?.aborted).toBe(false);
    expect(session.current().translation).toBe("譯:Caption 0");
    for(let i=2;i<4;i++){pending[i].finish(pending[i].texts.map(t=>`譯:${t}`));await flush()}
    session.setPreloadMode("half");await flush();expect(translate).toHaveBeenCalledTimes(4);
    expect(session.preparation()).toMatchObject({ready:true,completed:80});session.dispose();
  });
  it("stops preloading at the per-video memory budget instead of evicting and translating forever", async () => {
    const translate=vi.fn(async()=>["x".repeat(4*1024*1024)]);
    const session=new SubtitleTranslator(()=>[cues[0]],translate,vi.fn(),90,undefined,"full");
    session.update(0);await flush();expect(session.error).toContain("記憶體上限");
    session.update(1);await flush();expect(translate).toHaveBeenCalledTimes(1);session.dispose();
  });
  it("prefetches a longer bounded window for slower AI providers", async () => {
    const translate = vi.fn(async (texts: string[]) => texts.map(text => `譯:${text}`));
    const session = new SubtitleTranslator(() => [...cues, { start: 120, end: 125, text: "Far away" }], translate, vi.fn(), 90);
    session.update(0); await flush();
    expect(translate).toHaveBeenCalledWith(["Hello", "Later"], expect.any(AbortSignal));
    session.update(20); await flush();
    expect(session.current()).toEqual({ source: "Later", translation: "譯:Later" });
    session.dispose();
  });
  it("prefetches only the nearby window, uses end-exclusive cue times, and reuses translations", async () => {
    const translate = vi.fn(async (texts: string[]) => texts.map(text => `译:${text}`));
    const session = new SubtitleTranslator(() => cues, translate, vi.fn());
    session.update(0); await flush();
    expect(translate.mock.calls.map(call => call[0])).toEqual([["Hello"]]);
    expect(session.current()).toEqual({ source: "Hello", translation: "译:Hello" });
    session.update(3); expect(session.current().source).toBe("");
    session.update(20); await flush();
    expect(session.current().translation).toBe("译:Later");
    session.update(0); await flush(); expect(translate).toHaveBeenCalledTimes(2);
  });
  it("does not display a late response for the cue before a seek", async () => {
    let finish!: (texts: string[]) => void;
    const translate = vi.fn().mockImplementationOnce(() => new Promise<string[]>(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(["稍后"]);
    const session = new SubtitleTranslator(() => cues, translate, vi.fn());
    session.update(0); session.update(20);
    expect(translate).toHaveBeenCalledTimes(1);
    finish(["你好"]); await flush();
    expect(translate.mock.calls[1][0]).toEqual(["Later"]);
    expect(session.current()).toEqual({ source: "Later", translation: "稍后" });
  });
  it("ignores late results and stops queueing after disposal", async () => {
    let finish!: (texts: string[]) => void;
    const translate = vi.fn(() => new Promise<string[]>(resolve => { finish = resolve; }));
    const changed = vi.fn();
    const session = new SubtitleTranslator(() => cues, translate, changed);
    session.update(0); session.dispose(); changed.mockClear(); finish(["你好"]); await flush();
    expect(changed).not.toHaveBeenCalled(); expect(translate).toHaveBeenCalledTimes(1);
    expect(session.current().translation).toBe("");
  });
  it("does not retry failures on every playback tick and supports explicit retry", async () => {
    const translate = vi.fn().mockRejectedValueOnce(new Error("Quota exceeded")).mockResolvedValueOnce(["你好"]);
    const session = new SubtitleTranslator(() => cues, translate, vi.fn());
    session.update(0); await flush();
    for (let i = 0; i < 20; i++) session.update(1);
    await flush(); expect(translate).toHaveBeenCalledTimes(1); expect(session.error).toBe("Quota exceeded");
    session.retry(); await flush(); expect(session.error).toBe(""); expect(session.current().translation).toBe("你好");
  });
  it("validates response completeness and deduplicates overlapping identical text", async () => {
    const translate = vi.fn(async () => []);
    const session = new SubtitleTranslator(() => [...cues, cues[0]], translate, vi.fn());
    session.update(0); await flush(); expect(translate.mock.calls).toHaveLength(1);
    expect(session.current().source).toBe("Hello"); expect(session.error).toContain("不完整");
  });
  it("bounds dense lookahead windows so the bounded cache cannot cause an endless refill", async () => {
    const dense = Array.from({ length: 300 }, (_, i) => ({ start: 1, end: 3, text: `Line ${i}` }));
    const translate = vi.fn(async (texts: string[]) => texts.map(text => `译:${text}`));
    const session = new SubtitleTranslator(() => dense, translate, vi.fn());
    session.update(0); await flush(); await flush(); await flush();
    expect(translate).toHaveBeenCalledTimes(16);
    expect(translate.mock.calls.every(([texts]) => texts.length <= 8)).toBe(true);
    session.update(0); await flush(); expect(translate).toHaveBeenCalledTimes(16);
  });
});
