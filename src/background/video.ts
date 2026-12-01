import type { RuntimeRequest } from "../shared/types";
import { getSettings } from "../shared/settings";
import { translateWithSettings } from "./translation";
import { MAX_SUBTITLE_BATCH_ITEMS, MAX_SUBTITLE_BATCH_CHARACTERS, normalizeVideoTranslation, videoPriority, type SubtitlePhase } from "../shared/video";
import { SETTINGS_KEY } from "../shared/defaults";
import type { ExtensionSettings } from "../shared/types";

const frames = new Map<string, { tab: number; frame: number; area: number; playing: boolean; seen: number }>();
const requests = new Map<string, AbortController>();
export function initVideoSettings(): void {
  chrome.storage?.onChanged?.addListener((changes, area) => {
    const settings = changes[SETTINGS_KEY]?.newValue as ExtensionSettings | undefined;
    if (area !== "local" || !settings || normalizeVideoTranslation(settings.videoTranslation).enabled) return;
    for (const controller of requests.values()) controller.abort(new DOMException("视频字幕已关闭。", "AbortError"));
    frames.clear();
  });
}
const validId = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,100}$/u.test(value);
function owner(sender: chrome.runtime.MessageSender): string {
  if (!Number.isInteger(sender.tab?.id) || !Number.isInteger(sender.frameId)) throw new Error("字幕请求需要来自视频页面。");
  return `${sender.tab!.id}:${sender.frameId}`;
}

export function registerVideoFrame(request: Extract<RuntimeRequest, { type: "VIDEO_FRAME_STATUS" }>, sender: chrome.runtime.MessageSender): void {
  const key = owner(sender);
  for (const [id, frame] of frames) if (Date.now() - frame.seen >= 15_000) frames.delete(id);
  if (!request.videos) { frames.delete(key); return; }
  if (!Number.isInteger(request.videos) || request.videos < 0 || !Number.isFinite(request.area) || request.area < 0 || request.area > 1e8 || request.videos > 100) return;
  frames.set(key, { tab: sender.tab!.id!, frame: sender.frameId!, area: request.area, playing: request.playing === true, seen: Date.now() });
}

export async function openVideoInTab(tabId: number | undefined, action: "start" | "stop" | "state" = "start"): Promise<unknown> {
  if (!Number.isInteger(tabId)) throw new Error("没有活动视频页面。");
  if (action === "start" && !normalizeVideoTranslation((await getSettings()).videoTranslation).enabled) throw new Error("视频字幕已关闭，请先在扩展弹窗中开启。");
  const candidates = [...frames.values()].filter(frame => frame.tab === tabId && Date.now() - frame.seen < 15_000)
    .sort((a, b) => videoPriority(b.area, b.playing) - videoPriority(a.area, a.playing));
  const ids = [...new Set([...candidates.map(frame => frame.frame), 0])];
  let enabled = false;
  let opened = false;
  let phase: SubtitlePhase | undefined;
  for (const frameId of ids) {
    try {
      const response = await chrome.tabs.sendMessage(tabId!, { type: "OPEN_VIDEO_SUBTITLES", ...(action !== "start" ? { action } : {}) }, { frameId });
      if (response?.ok) {
        if (!enabled && response.data?.enabled === true) phase = response.data.phase;
        enabled ||= response.data?.enabled === true;
        opened ||= response.data?.opened === true;
        if (action === "start" && response.data?.opened) return response.data;
      }
    } catch { /* An embedded frame may have navigated since discovery. */ }
  }
  if (action !== "start") return { opened, enabled, ...(phase ? { phase } : {}) };
  throw new Error("当前页面没有找到可播放的视频，请先打开视频后重试。");
}

export async function translateVideo(request: Extract<RuntimeRequest, { type: "TRANSLATE_VIDEO_SUBTITLES" }>, sender: chrome.runtime.MessageSender): Promise<unknown> {
  const prefix = owner(sender);
  if (!validId(request.sessionId) || !validId(request.requestId) || !Array.isArray(request.texts) || !request.texts.length || request.texts.length > MAX_SUBTITLE_BATCH_ITEMS
    || request.texts.some(text => typeof text !== "string" || !text.trim() || text.length > 4000)
    || request.texts.reduce((size, text) => size + text.length, 0) > MAX_SUBTITLE_BATCH_CHARACTERS
    || typeof request.targetLang !== "string" || request.targetLang.length > 32) throw new Error("字幕请求格式无效。");
  const key = `${prefix}:${request.sessionId}:${request.requestId}`;
  if (requests.has(key)) throw new Error("字幕请求正在处理。");
  if ([...requests.keys()].filter(id => id.startsWith(`${prefix}:`)).length >= 4) throw new Error("请等待上一条字幕翻译结束。");
  const controller = new AbortController(); requests.set(key, controller);
  try {
    const settings = await getSettings();
    if (!normalizeVideoTranslation(settings.videoTranslation).enabled) throw new Error("视频字幕已关闭。");
    const provider = settings.providers.find(entry => entry.id === (request.providerId ?? settings.activeProviderId));
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(provider?.type === "chatgpt-desktop" ? 180_000 : 15_000)]);
    signal.throwIfAborted();
    return await translateWithSettings(settings, { texts: request.texts, sourceLang: request.sourceLang, targetLang: request.targetLang, providerId: request.providerId },
      { signal, priority: true, persistentCache: false });
  } finally { requests.delete(key); }
}

export function cancelVideo(request: Extract<RuntimeRequest, { type: "CANCEL_VIDEO_SUBTITLES" }>, sender: chrome.runtime.MessageSender): void {
  if (!validId(request.sessionId) || (request.requestId !== undefined && !validId(request.requestId))) return;
  const prefix = `${owner(sender)}:${request.sessionId}:`;
  for (const [key, controller] of requests) if (key.startsWith(prefix) && (!request.requestId || key === `${prefix}${request.requestId}`)) {
    controller.abort(new DOMException("字幕任务已取消。", "AbortError"));
  }
}

export function clearVideoTab(tabId: number): void {
  for (const [key, frame] of frames) if (frame.tab === tabId) frames.delete(key);
  for (const [key, controller] of requests) if (key.startsWith(`${tabId}:`)) controller.abort(new DOMException("视频页面已关闭。", "AbortError"));
}
