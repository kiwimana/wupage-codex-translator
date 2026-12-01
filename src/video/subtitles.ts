import { MAX_SUBTITLE_BATCH_ITEMS, MAX_SUBTITLE_BATCH_CHARACTERS, type SubtitlePreloadMode } from "../shared/video";
import { ProviderError } from "../shared/errors";

const TIMEOUT_RETRY_DELAYS = [2000, 5000];
function isRetryableTimeout(error: unknown): boolean {
  if (error instanceof ProviderError && ["rate-limited", "login-required", "permission-required", "service-rejected"].includes(error.errorCode)) return false;
  const message = error instanceof Error ? error.message : String(error);
  return !/quota|usage.?limit|429|登入|登录|額度|额度|unauthoriz|forbidden/iu.test(message)
    && (error instanceof Error && error.name === "TimeoutError" || /timed?\s*out|timeout|逾時|超時|超时/iu.test(message));
}

export interface SubtitleCue {
  start: number;
  end: number;
  text: string;
}

const MAX_CUES = 20_000;
export const MAX_SUBTITLE_FILE_BYTES = 2 * 1024 * 1024;

export function subtitleText(value: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", nbsp: " ", quot: '"', apos: "'" };
  return value.replace(/<[^>]*>/gu, "").replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|nbsp|quot|apos);/giu, (entity, name: string) => {
    if (!name.startsWith("#")) return entities[name.toLowerCase()] ?? entity;
    const code = name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
  }).replace(/\r/gu, "").trim();
}

function timestamp(value: string): number {
  const match = /^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})$/u.exec(value);
  if (!match || Number(match[2]) >= 60 || Number(match[3]) >= 60) throw new Error("字幕时间格式无效。");
  return Number(match[1] ?? 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000;
}

/** Read SRT and WebVTT, including cue identifiers and WebVTT cue settings. */
export function parseSubtitles(source: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  for (const block of source.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n").split(/\n[\t ]*\n/gu)) {
    const lines = block.trim().split("\n");
    if (/^(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/u.test(lines[0])) continue;
    const index = lines.findIndex(line => line.includes("-->"));
    if (index < 0) continue;
    const match = /^(\S+)\s+-->\s+(\S+)(?:\s.*)?$/u.exec(lines[index].trim());
    if (!match) throw new Error("字幕时间格式无效。");
    const start = timestamp(match[1]);
    const end = timestamp(match[2]);
    const text = subtitleText(lines.slice(index + 1).join("\n"));
    if (end <= start) throw new Error("字幕结束时间必须晚于开始时间。");
    if (text.length > 4000) throw new Error("单条字幕过长，请拆分后重新导入。");
    if (text) cues.push({ start, end, text });
    if (cues.length > MAX_CUES) throw new Error("字幕条数超过 20,000 条，请拆分文件。");
  }
  if (!cues.length) throw new Error("没有找到可用字幕，请选择 UTF-8 编码的 SRT 或 VTT 文件。");
  return cues.sort((a, b) => a.start - b.start);
}

/** The scheduler is independent of playback events, so late responses never select a stale cue. */
export interface SubtitlePlayback {
  error: string;
  update(time: number): void;
  current(): { source: string; translation: string };
  retry(): void;
  dispose(): void;
  preparation?(): SubtitlePreparation | undefined;
  setPreloadMode?(mode: SubtitlePreloadMode): void;
}

export interface SubtitlePreparation {
  mode: SubtitlePreloadMode;
  ready: boolean;
  completed: number;
  total: number;
  initialCompleted: number;
  initialTotal: number;
  stage?: "working" | "retrying" | "error" | "complete" | "idle";
  pendingCount?: number;
  pendingSince?: number;
  retryAttempt?: number;
  error?: string;
}

export class SubtitleTranslator {
  private readonly cache = new Map<string, string>();
  private time = 0;
  private busy = false;
  private disposed = false;
  private controller?: AbortController;
  private anchor?: number;
  private preparationReady = false;
  private cacheCharacters = 0;
  private revision = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryAttempt = 0;
  private batchItems = MAX_SUBTITLE_BATCH_ITEMS;
  private pendingCount = 0;
  private pendingSince?: number;
  private progressMemo?: { cues: SubtitleCue[]; revision: number; value: SubtitlePreparation };
  error = "";

  constructor(
    private readonly readCues: () => SubtitleCue[],
    private readonly translate: (texts: string[], signal?: AbortSignal) => Promise<string[]>,
    private readonly changed: () => void,
    private readonly lookaheadSeconds = 15,
    private readonly completed?: (cues: Array<SubtitleCue & { translation: string }>) => void,
    private preloadMode?: SubtitlePreloadMode
  ) {}

  update(time: number): void {
    if (this.disposed) return;
    const seek = Math.abs(time - this.time) > 2;
    // A pending preload batch still belongs to this video after seeking. Keep
    // it, then prioritize the new playback position for the next batch.
    if (!this.preloadMode && seek) this.controller?.abort();
    if (this.anchor === undefined || seek) {
      this.anchor = time; this.preparationReady = false; this.progressMemo = undefined;
    }
    this.time = time;
    this.changed();
    void this.pump();
  }

  current(): { source: string; translation: string } {
    const active = this.readCues().filter(cue => cue.start <= this.time && cue.end > this.time).slice(0, 8);
    const texts = [...new Set(active.map(cue => cue.text))];
    const preparation = this.preloadMode === "deferred" ? this.preparation() : undefined;
    const reveal = this.preloadMode !== "deferred" || !!preparation && preparation.completed === preparation.total;
    return { source: texts.join("\n"), translation: reveal && texts.every(text => this.cache.has(text)) ? texts.map(text => this.cache.get(text)!).join("\n") : "" };
  }

  preparation(): SubtitlePreparation | undefined {
    if (!this.preloadMode || this.disposed) return;
    const cues = this.readCues();
    if (!cues.length) return;
    if (this.progressMemo?.cues === cues && this.progressMemo.revision === this.revision) return this.progressMemo.value;
    const anchor = this.anchor ?? this.time;
    const end = cues.reduce((last, cue) => Math.max(last, cue.end), anchor);
    const midpoint = anchor + (end - anchor) / 2;
    let completed = 0, initialCompleted = 0, initialTotal = 0;
    for (const cue of cues) {
      const done = this.cache.has(cue.text);
      if (done) completed++;
      if (this.preloadMode === "full" || this.preloadMode === "deferred" || this.preloadMode === "half" && cue.end > anchor && cue.start < midpoint) {
        initialTotal++; if (done) initialCompleted++;
      }
    }
    if (initialCompleted === initialTotal) this.preparationReady = true;
    const stage = this.error ? "error" : this.retryTimer !== undefined ? "retrying" : this.busy ? "working" : completed === cues.length ? "complete" : "idle";
    const value: SubtitlePreparation = { mode: this.preloadMode, ready: this.preparationReady, completed, total: cues.length, initialCompleted, initialTotal,
      stage, pendingCount: this.pendingCount, pendingSince: this.pendingSince, retryAttempt: this.retryAttempt, error: this.error };
    this.progressMemo = { cues, revision: this.revision, value };
    return value;
  }

  setPreloadMode(mode: SubtitlePreloadMode): void {
    if (this.disposed || this.preloadMode === mode) return;
    this.preloadMode = mode; this.anchor = this.time;
    this.preparationReady = false; this.progressMemo = undefined;
    this.changed(); void this.pump();
  }

  retry(): void {
    if (this.disposed || this.busy) return;
    clearTimeout(this.retryTimer); this.retryTimer = undefined; this.retryAttempt = 0;
    this.error = ""; this.progressMemo = undefined; this.update(this.time);
  }
  dispose(): void {
    this.disposed = true; clearTimeout(this.retryTimer); this.retryTimer = undefined;
    this.controller?.abort(); this.cache.clear(); this.progressMemo = undefined; this.cacheCharacters = 0;
  }

  private async pump(): Promise<void> {
    if (this.disposed || this.busy || this.error || this.retryTimer !== undefined) return;
    const cues = this.readCues();
    const progress = this.preparation();
    if (progress && progress.completed === progress.total) return;
    const active = cues.filter(cue => cue.start <= this.time && cue.end > this.time);
    const future = cues.filter(cue => cue.start > this.time && (this.preloadMode || cue.start <= this.time + this.lookaheadSeconds));
    const past = this.preloadMode ? cues.filter(cue => cue.end <= this.time) : [];
    const texts: string[] = [];
    let size = 0;
    const candidates = [...active, ...future, ...past];
    for (const cue of this.preloadMode ? candidates : candidates.slice(0, 128)) {
      if (this.cache.has(cue.text) || texts.includes(cue.text)) continue;
      if (texts.length && (size + cue.text.length > (this.preloadMode ? MAX_SUBTITLE_BATCH_CHARACTERS : 3000) || texts.length >= (this.preloadMode ? this.batchItems : 8))) break;
      texts.push(cue.text); size += cue.text.length;
    }
    if (!texts.length) return;
    this.busy = true; this.pendingCount = texts.length; this.pendingSince = Date.now(); this.progressMemo = undefined;
    const controller = new AbortController(); this.controller = controller;
    try {
      const result = await this.translate(texts, controller.signal);
      if (this.disposed || controller.signal.aborted) return;
      if (result.length !== texts.length || result.some(text => typeof text !== "string" || !text.trim())) {
        throw new Error("翻译服务返回的字幕不完整，请重试。");
      }
      const characters = texts.reduce((sum, text, index) => sum + text.length + result[index].length, 0);
      if (this.preloadMode && (this.cache.size + texts.length > MAX_CUES || this.cacheCharacters + characters > 4 * 1024 * 1024)) {
        throw new Error("這部影片的預譯字幕已達記憶體上限，請改用較短的字幕檔。");
      }
      texts.forEach((text, index) => { this.cache.delete(text); this.cache.set(text, result[index]); });
      this.cacheCharacters += characters; this.revision++;
      this.retryAttempt = 0;
      if (this.completed) {
        const translated = new Map(texts.map((text, index) => [text, result[index]]));
        this.completed(this.readCues().filter(cue => translated.has(cue.text)).map(cue => ({ ...cue, translation: translated.get(cue.text)! })));
      }
      // A full-video preload must keep earlier results, otherwise refilling an
      // evicted cue would loop forever. Legacy rolling windows stay bounded.
      if (!this.preloadMode) while (this.cache.size > 256) this.cache.delete(this.cache.keys().next().value!);
    } catch (error) {
      if (!this.disposed && !controller.signal.aborted) {
        if (this.preloadMode && isRetryableTimeout(error) && this.retryAttempt < TIMEOUT_RETRY_DELAYS.length) {
          const delay = TIMEOUT_RETRY_DELAYS[this.retryAttempt++];
          this.batchItems = Math.max(4, Math.floor(this.batchItems / 2));
          this.retryTimer = setTimeout(() => { this.retryTimer = undefined; this.progressMemo = undefined; void this.pump(); }, delay);
        } else this.error = error instanceof Error ? error.message : String(error);
      }
    } finally {
      this.busy = false; this.pendingCount = 0; this.pendingSince = undefined; this.progressMemo = undefined;
      if (!this.disposed) {
        this.changed();
        // A seek may have changed the desired window while this request was pending.
        if (!this.error) void this.pump();
      }
    }
  }
}
