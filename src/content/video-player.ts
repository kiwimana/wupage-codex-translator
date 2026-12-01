import { VideoView } from "./video-view";
import { VideoRequests } from "./video-requests";
import { sendRuntimeRequest } from "./runtime";
import { SETTINGS_KEY } from "../shared/defaults";
import { TARGET_LANGUAGES } from "../shared/languages";
import { createSettingsSnapshot } from "../shared/settings-snapshot";
import type { ExtensionSettings } from "../shared/types";
import { normalizeVideoTranslation, type VideoTranslationSettings, type SubtitlePhase } from "../shared/video";
import { loadPageSubtitles, pageSubtitleCatalogue } from "../video/bridge-client";
import { captionElements, mediaKey, renderedCaption, selectedNativeTrack, type VideoPlatform } from "../video/platforms";
import type { PageSubtitleCatalogue } from "../video/site-cues";
import { MAX_SUBTITLE_FILE_BYTES, parseSubtitles, SubtitleTranslator, subtitleText, type SubtitleCue, type SubtitlePlayback } from "../video/subtitles";
import { LiveSubtitleTranslator } from "../video/live-subtitles";
import { CHATGPT_BUILD } from "../shared/chatgpt-build";
import { YouTubeAiControl } from "./youtube-ai-control";
import { accountVideoProviderId } from "../shared/desktop-account";
import { SubtitleArchive, serializeSubtitles, type SubtitleExportMode, type SubtitleExportFormat } from "../video/subtitle-export";
import { dialogueText, humanSubtitlePairs, humanTargetTrack, HumanSubtitlePlayback, originalSubtitleTrack, prepareSubtitleCues } from "../video/subtitle-policies";
import { subtitleInsets } from "./video-layout";

export class PlayerSubtitleController {
  readonly view: VideoView;
  enabled = false;
  private resumeOnReplacement = false;
  private disposed = false;
  private settings?: ExtensionSettings;
  private readonly settingsSnapshot = createSettingsSnapshot(() => sendRuntimeRequest<ExtensionSettings>({ type: "GET_SETTINGS" }));
  private preferences = normalizeVideoTranslation(undefined);
  private timeline?: SubtitlePlayback;
  private usingHumanTranslation = false;
  private loadedHumanTrack = "";
  private filteredRenderedSound = false;
  private uiLayoutKey = "";
  private uiLayoutAt = 0;
  private uiLayoutFrame?: number;
  private nativeTrack?: TextTrack;
  private timelineHasCues = false;
  private live?: LiveSubtitleTranslator;
  private requests?: VideoRequests;
  private phase: SubtitlePhase = "idle";
  get subtitlePhase(): SubtitlePhase { return this.controlStartPending ? "loading" : this.phase; }
  private reportedError = "";
  private sourceError = "";
  private controller?: AbortController;
  private epoch = 0;
  private key = mediaKey();
  private source = "auto";
  private sourceLanguage = "auto";
  private loadedPageTrack = "";
  private catalogue?: PageSubtitleCatalogue;
  private imported?: { name: string; cues: SubtitleCue[] };
  private offset = 0;
  private clock?: ReturnType<typeof setInterval>;
  private controlsTimer?: ReturnType<typeof setTimeout>;
  private started = 0;
  private suppressUntil = 0;
  private lastCatalogue = 0;
  private catalogueEpoch = 0;
  private originalModes: Array<{ track: TextTrack; mode: TextTrackMode }> = [];
  private nativeToggled = false;
  private nativeAttempts = 0;
  private lastNativeAttempt = 0;
  private nativeFullscreenTrack?: TextTrack;
  private nativeFullscreenCue?: VTTCue;
  private hiddenCaptions = new Map<HTMLElement, string | null>();
  private readonly nativeStyle = document.createElement("style");
  private readonly cleanups: Array<() => void> = [];
  private saveQueue: Promise<void> = Promise.resolve();
  private settingsRevision = 0;
  private originalPosition: { value: string; priority: string } | undefined;
  private resumeAfterBuffer = false;
  private youtubeControl?: YouTubeAiControl;
  private controlStartPending = false;
  private controlActionVersion = 0;
  private readonly archive = new SubtitleArchive();
  private originalCues?: () => SubtitleCue[];
  private downloadController?: AbortController;

  private get slowAi(): boolean {
    return this.settings?.providers.find(provider => provider.id === this.settings?.activeProviderId)?.type === "chatgpt-desktop";
  }

  constructor(readonly video: HTMLVideoElement, readonly container: HTMLElement, readonly platform?: VideoPlatform, private autoStart = true) {
    this.view = new VideoView({
      toggle: () => { if (CHATGPT_BUILD) void this.toggleYouTubeControl(); else if (this.enabled) this.stop(); else void this.start(); },
      retry: () => this.retryTranslation(),
      source: id => { this.archive.clear(); this.originalCues = undefined; this.cancelDownload(); this.source = id; if (this.enabled) void this.start(); },
      settings: patch => this.save(patch),
      preferences: patch => {
        this.save({}, patch);
      },
      import: file => { void this.importFile(file); },
      offset: value => { this.offset = value; this.live?.reset(); this.tick(); },
      panel: open => { this.youtubeControl?.setSettingsOpen(open); if (open) this.position(true); },
      download: (mode, format) => { void this.downloadSubtitles(mode, format); }
    }, this.site);
    if (getComputedStyle(container).position === "static") {
      this.originalPosition = { value: container.style.getPropertyValue("position"), priority: container.style.getPropertyPriority("position") };
      container.style.setProperty("position", "relative");
    }
    this.nativeStyle.dataset.wupageVideoStyle = this.view.id;
    this.nativeStyle.textContent = `[data-wupage-video-native="${this.view.id}"] { opacity: 0 !important; }
      video[data-wupage-video-cues="${this.view.id}"]::cue { color: transparent; background-color: transparent; text-shadow: none; }`;
    container.append(this.nativeStyle, this.view.host);
    if (CHATGPT_BUILD && platform?.id === "youtube") {
      this.youtubeControl = new YouTubeAiControl(container, attached => this.view.host.toggleAttribute("data-native-controls", attached),
        toggle => { this.showControls(); this.populateTracks(); this.view.setPanel(toggle ? !this.view.panelOpen : true, this.youtubeControl?.button); });
    }
    this.on(container, "pointermove", () => { this.showControls(); if (this.platform?.id === "youtube" && Date.now() - this.uiLayoutAt > 1000) this.position(true); });
    this.on(container, "pointerenter", () => this.showControls());
    this.on(container, "pointerleave", () => { if (!this.view.panelOpen) this.view.setControls(false); });
    this.on(video, "timeupdate", () => this.tick()); this.on(video, "pause", () => this.tick()); this.on(video, "playing", () => this.tick());
    this.on(video, "seeking", () => { this.suppressUntil = Date.now() + 160; this.live?.reset(); this.clearCaption(); this.timeline?.update(video.currentTime - this.offset); });
    this.on(video, "seeked", () => { this.suppressUntil = Date.now() + 100; this.clearCaption(); });
    this.on(video, "emptied", () => this.changedVideo());
    this.on(video, "loadedmetadata", () => this.changedVideo());
    this.on(video, "enterpictureinpicture", () => { this.clearCaption(); this.view.tell("画中画中可在原播放器查看双语字幕。"); });
    this.on(document, "fullscreenchange", () => { this.position(); this.showControls(); this.tick(); });
    this.on(window, "resize", () => this.position(true));
    this.on(container, "click", event => {
      const target = event.target;
      if (!(target instanceof Element) || !event.isTrusted) return;
      if (this.platform?.id === "youtube" && this.uiLayoutFrame === undefined) this.uiLayoutFrame = requestAnimationFrame(() => { this.uiLayoutFrame = undefined; this.position(true); });
      if (target.closest(this.platform?.toggle || ".wupage-no-caption-toggle")) this.nativeToggled = false;
      if (this.platform?.id === "youtube" && target.closest(".ytp-subtitles-button")?.getAttribute("aria-pressed") === "false") this.stop();
      if (this.enabled && target.closest("[class*='subtitle'],[class*='caption']")) this.lastCatalogue = 0;
    });
    chrome.storage?.onChanged?.addListener(this.settingsChanged);
    this.cleanups.push(() => chrome.storage?.onChanged?.removeListener?.(this.settingsChanged));
    const resize = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => this.position()) : undefined;
    resize?.observe(video); resize?.observe(container); this.cleanups.push(() => resize?.disconnect());
    this.position(); this.showControls();
    void this.settingsSnapshot.read().then(settings => {
      if (this.disposed) return;
      this.applySettings(settings);
      if (!this.enabled && this.canAutoStart()) void this.start();
    }).catch(() => undefined);
  }

  get site(): string { return this.platform?.id ?? location.hostname; }
  get wantsTranslation(): boolean { return this.enabled || this.resumeOnReplacement; }
  get connected(): boolean {
    if (this.disposed || !this.video.isConnected || !this.container.isConnected || !this.view.host.isConnected) return false;
    let node: Node | null = this.video;
    while (node) {
      if (node === this.container) return true;
      node = node.parentNode ?? (node instanceof ShadowRoot ? node.host : null);
    }
    return false;
  }
  open(): void { this.showControls(); if (!this.enabled) void this.start(); else this.view.setPanel(true); }

  private on(target: EventTarget, type: string, callback: EventListener): void {
    target.addEventListener(type, callback); this.cleanups.push(() => target.removeEventListener(type, callback));
  }

  private showControls(): void {
    clearTimeout(this.controlsTimer); this.view.setControls(true);
    this.controlsTimer = setTimeout(() => { if (!this.view.panelOpen) this.view.setControls(false); }, 2600);
  }

  private refreshYouTubeControl(): void {
    const target = TARGET_LANGUAGES.find(language => language.code === this.settings?.targetLang)?.label ?? this.settings?.targetLang ?? "";
    this.youtubeControl?.update(this.enabled || this.controlStartPending, this.subtitleBusy(), target, this.usingHumanTranslation);
  }

  private retryTranslation(): void {
    if (this.enabled && !this.sourceError && (this.timeline?.error || this.live?.error)) {
      this.phase = "loading";
      if (this.timeline?.error) this.timeline.retry(); else this.live?.retry();
      this.paint();
    } else void this.start();
  }

  private subtitleBusy(): boolean {
    if ((!this.enabled && !this.controlStartPending) || this.phase === "error" || this.sourceError || this.timeline?.error || this.live?.error) return false;
    const preparation = this.timeline?.preparation?.();
    return this.controlStartPending || this.phase === "loading" || this.live?.pending === true || !!preparation && preparation.completed < preparation.total;
  }

  private canAutoStart(): boolean {
    return this.autoStart && this.preferences.enabled && this.automaticSites(this.preferences).includes(this.site)
      && (window === window.top || !this.video.paused)
      && (!CHATGPT_BUILD || this.site !== "youtube" || location.pathname === "/watch" || location.pathname.startsWith("/shorts/"));
  }

  private automaticSites(preferences: VideoTranslationSettings): string[] {
    return CHATGPT_BUILD ? preferences.accountAutoSites ?? [] : preferences.enabledSites;
  }

  private async toggleYouTubeControl(): Promise<void> {
    if (this.enabled || this.controlStartPending) { this.stop(); return; }
    const action = ++this.controlActionVersion;
    this.controlStartPending = true; this.refreshYouTubeControl();
    try {
      const latest = await this.settingsSnapshot.read();
      if (this.disposed || action !== this.controlActionVersion) return;
      const preferences = normalizeVideoTranslation(latest.videoTranslation);
      if (!preferences.enabled) {
        const settings = { ...latest, videoTranslation: { ...preferences, enabled: true } };
        await sendRuntimeRequest({ type: "SAVE_SETTINGS", settings });
        if (this.disposed || action !== this.controlActionVersion) return;
        this.settingsSnapshot.receive(settings);
      }
      this.source = "auto";
      await this.start();
    } catch (error) {
      if (action !== this.controlActionVersion || this.disposed) return;
      this.phase = "error"; this.view.tell(error instanceof Error ? error.message : String(error));
    } finally {
      if (action === this.controlActionVersion) { this.controlStartPending = false; this.refreshYouTubeControl(); }
    }
  }

  async start(preferredNativeTrack?: TextTrack): Promise<void> {
    if (this.disposed || !this.video.isConnected) return;
    // Restoring tracks from the previous session can change the site's selection.
    // Capture the current CC before releasing that session.
    preferredNativeTrack ??= this.chooseNative(this.nativeTracks());
    this.clearSession(false); this.enabled = true; this.phase = "loading"; this.started = Date.now();
    const epoch = ++this.epoch;
    const controller = new AbortController(); this.controller = controller;
    this.key = mediaKey(); this.catalogue = undefined; this.loadedPageTrack = ""; this.loadedHumanTrack = ""; this.nativeAttempts = 0;
    this.view.setState(true, "loading", "正在读取播放器字幕…"); this.showControls();
    this.refreshYouTubeControl();
    try {
      const settings = await this.settingsSnapshot.read();
      if (!this.valid(epoch)) return;
      this.applySettings(settings);
      if (!this.preferences.enabled) { this.stop(); return; }
      const provider = this.settings!.providers.find(entry => entry.id === this.settings!.activeProviderId);
      if (!provider || provider.enabled === false) throw new Error("请先选择可用的翻译服务。");
      const pageSource = this.platform?.bridge && !this.source.startsWith("native:") && this.source !== "file";
      // Wait for the catalogue before making any AI request when a human
      // translation may already exist. Explicit native/file sources stay explicit.
      if (pageSource && this.preferences.preferHumanSubtitles !== false) await this.readPageTrack(epoch);
      if (!this.valid(epoch)) return;
      if (this.imported && this.source === "file") this.useTimeline(() => this.imported?.cues ?? [], settings.sourceLang);
      else if (!this.timeline) {
        const tracks = this.nativeTracks();
        const track = this.source.startsWith("native:") ? tracks[Number(this.source.slice(7))]
          : this.source.startsWith("page:") ? undefined
            : preferredNativeTrack && tracks.includes(preferredNativeTrack) ? preferredNativeTrack : this.chooseNative(tracks);
        if (track) this.useNative(track);
        else if (!this.source.startsWith("page:")) this.useRendered();
      }
      this.clock = setInterval(() => this.tick(), 120);
      this.populateTracks(); this.tick();
      if (pageSource && this.preferences.preferHumanSubtitles === false) {
        await this.readPageTrack(epoch);
      }
      if (this.valid(epoch)) { this.phase = "active"; this.tick(); }
    } catch (error) {
      if (!this.valid(epoch) || controller.signal.aborted) return;
      this.phase = "error"; this.state(error instanceof Error ? error.message : String(error)); this.view.setPanel(true);
    }
  }

  private nativeTracks(): TextTrack[] { return Array.from(this.video.textTracks).filter(track => ["subtitles", "captions"].includes(track.kind) && track !== this.nativeFullscreenTrack); }
  private chooseNative(tracks: TextTrack[]): TextTrack | undefined {
    const preferred = this.preferences.preferredSource !== "auto" ? this.preferences.preferredSource : this.settings?.sourceLang;
    return selectedNativeTrack(this.container, this.platform, tracks) || tracks.find(track => track.mode === "showing") || tracks.find(track => track.mode === "hidden" && (track.cues?.length ?? 0) > 0)
      || tracks.find(track => preferred && preferred !== "auto" && track.language.startsWith(preferred.split("-")[0]))
      || tracks.find(track => track.language.startsWith("en")) || tracks[0];
  }

  private useNative(track: TextTrack): void {
    for (const entry of this.nativeTracks().filter(candidate => candidate === track || candidate.mode === "showing")) {
      const original = this.originalModes.find(candidate => candidate.track === entry);
      if (!original) this.originalModes.push({ track: entry, mode: entry.mode });
      else if (entry.mode !== "hidden") original.mode = entry.mode;
      entry.mode = "hidden";
    }
    let list: TextTrackCueList | null = null; let length = -1; let cues: SubtitleCue[] = [];
    this.useTimeline(() => {
      const current = track.cues;
      if (current !== list || (current?.length ?? 0) !== length) {
        list = current; length = current?.length ?? 0;
        cues = current ? Array.from(current).slice(0, 20_000).map(cue => ({ start: cue.startTime, end: cue.endTime,
          text: subtitleText("text" in cue ? String(cue.text) : "") })).filter(cue => cue.text && cue.text.length <= 4000) : [];
      }
      return cues;
    }, track.language || this.settings!.sourceLang, /auto[- ]?generated|自動產生|自动生成/iu.test(track.label), `native:${this.nativeTracks().indexOf(track)}:${track.label}`);
    this.nativeTrack = track;
  }

  private processed(cues: () => SubtitleCue[], language: string, automatic: boolean): () => SubtitleCue[] {
    let previous: SubtitleCue[] | undefined; let result: SubtitleCue[] = [];
    return () => { const value = cues(); if (value !== previous) { previous = value; result = prepareSubtitleCues(value, { language, automatic, optimize: this.preferences.optimizeSentences !== false, dialogueOnly: this.preferences.dialogueOnly === true }); } return result; };
  }

  private useTimeline(cues: () => SubtitleCue[], language: string, automatic = false, identity = this.source): void {
    this.originalCues = cues; this.prepareArchive(language, identity); this.usingHumanTranslation = false;
    this.view.host.dataset.subtitleTranslation = "ai";
    this.nativeTrack = undefined;
    this.view.host.dataset.subtitleSource = "timeline";
    this.timeline?.dispose(); this.live?.dispose(); this.requests?.cancel();
    this.live = undefined; this.sourceLanguage = language;
    this.requests = new VideoRequests(this.settings!, language);
    const requests = this.requests;
    const read = this.processed(cues, language, automatic);
    this.timeline = new SubtitleTranslator(() => {
      const value = read(); this.timelineHasCues = cues().length > 0; return value;
    }, (texts, signal) => requests.translate(texts, signal), () => this.paint(), this.slowAi ? 90 : 15, completed => this.archive.add(completed), this.preferences.preloadMode ?? "half");
  }

  private useRendered(): void {
    this.usingHumanTranslation = false;
    this.view.host.dataset.subtitleTranslation = "ai";
    this.originalCues = undefined; this.prepareArchive(this.settings!.sourceLang);
    this.nativeTrack = undefined;
    this.view.host.dataset.subtitleSource = "live";
    this.sourceLanguage = this.settings!.sourceLang;
    if (this.preferences.preloadMode === "deferred") { this.enableRenderedCaptions(); return; }
    this.requests = new VideoRequests(this.settings!, this.sourceLanguage);
    const requests = this.requests;
    this.live = new LiveSubtitleTranslator((texts, signal) => requests.translate(texts, signal), () => this.paint());
    this.enableRenderedCaptions();
  }

  private enableRenderedCaptions(): void {
    if (this.nativeAttempts >= 2 || this.advertising() || Date.now() - this.lastNativeAttempt < 3000) return;
    const button = this.platform?.id === "youtube" ? this.container.querySelector<HTMLElement>(".ytp-subtitles-button") : null;
    if (button?.getAttribute("aria-pressed") === "false") {
      this.nativeAttempts++; this.lastNativeAttempt = Date.now(); button.click(); this.nativeToggled = true;
    }
  }

  private async readPageTrack(epoch: number): Promise<void> {
    if (!this.valid(epoch) || this.catalogueEpoch === epoch) return;
    this.catalogueEpoch = epoch; this.lastCatalogue = Date.now();
    try {
      const catalogue = await pageSubtitleCatalogue(this.controller?.signal);
      if (!this.valid(epoch)) return;
      if (catalogue?.key !== this.key || !catalogue.tracks.length) {
        if (this.source.startsWith("page:")) throw new Error("字幕目录已变化。");
        return;
      }
      this.catalogue = catalogue; this.populateTracks();
      const preferred = this.preferences.preferredSource !== "auto" ? this.preferences.preferredSource : this.settings!.sourceLang;
      const selected = this.source.startsWith("page:") ? catalogue.tracks.find(track => track.id === this.source.slice(5)) :
        originalSubtitleTrack(catalogue, preferred, this.preferences.preferHumanSubtitles !== false);
      if (!selected) {
        if (this.source.startsWith("page:")) throw new Error("所选字幕已移除。");
        return;
      }
      const human = this.preferences.preferHumanSubtitles !== false ? humanTargetTrack(catalogue, this.settings!.targetLang) : undefined;
      if (this.loadedPageTrack === selected.id && this.loadedHumanTrack === (human?.id ?? "")) return;
      const [payload, translated] = await Promise.all([
        loadPageSubtitles(selected.id, this.controller?.signal),
        human && human.id !== selected.id ? loadPageSubtitles(human.id, this.controller?.signal).catch(() => undefined) : Promise.resolve(undefined)
      ]);
      if (!this.valid(epoch)) return;
      if (payload.key !== this.key || !payload.cues.length) throw new Error("所选字幕没有返回内容。");
      this.loadedPageTrack = selected.id;
      const target = human?.id === selected.id ? payload : translated;
      const usableHuman = !!human && target?.key === this.key && !!target.cues.length;
      // A failed human track is retried by an explicit retry, not every poll:
      // repeatedly replacing a working AI session would cancel its own results.
      this.loadedHumanTrack = human?.id ?? "";
      this.useTimeline(() => payload.cues, selected.language, selected.automatic === true, `page:${selected.id}:${this.loadedHumanTrack}`);
      if (usableHuman) {
        this.timeline?.dispose(); this.requests?.cancel(); this.requests = undefined;
        const source = this.processed(() => payload.cues, selected.language, selected.automatic === true)();
        const destination = this.processed(() => target!.cues, human!.language, false)();
        this.usingHumanTranslation = true; this.view.host.dataset.subtitleTranslation = "human";
        this.archive.add(humanSubtitlePairs(source, destination));
        this.timeline = new HumanSubtitlePlayback(source, destination, () => this.paint());
      }
      this.phase = "active"; this.tick();
    } catch {
      if (this.valid(epoch) && this.source.startsWith("page:")) {
        this.sourceError = "未能读取所选原字幕。请在网站播放器开启对应语言，或选择「跟随播放器」后重试。";
        this.clearCaption(); throw new Error(this.sourceError);
      }
      // The rendered source continues translating when full tracks need site authorization.
    } finally { if (this.catalogueEpoch === epoch) this.catalogueEpoch = 0; }
  }

  private populateTracks(): void {
    this.view.tracks([
      ...this.nativeTracks().map((track, index) => ({ id: `native:${index}`, label: track.label || track.language || `字幕 ${index + 1}` })),
      ...(this.catalogue?.tracks.map(track => ({ id: `page:${track.id}`, label: track.label })) ?? []),
      ...(this.imported ? [{ id: "file", label: this.imported.name }] : [])
    ], this.source);
  }

  private advertising(): boolean { return this.platform?.id === "youtube" && this.container.classList.contains("ad-showing"); }

  private tick(): void {
    if (!this.enabled || this.disposed) return;
    if (!this.connected) { this.dispose(true); return; }
    // The clock fires more than eight times a second. A paused video in a
    // background tab cannot change anything a user could see, and the state is
    // re-read by the next tick once the tab or the player resumes.
    if (this.video.paused && document.visibilityState === "hidden") return;
    if (mediaKey() !== this.key) { this.changedVideo(); return; }
    this.position();
    if (this.video.seeking || Date.now() < this.suppressUntil || this.advertising()) { this.live?.reset(); this.clearCaption(); return; }
    try {
      if (this.source === "auto") {
        const tracks = this.nativeTracks(), current = this.nativeTrack;
        const selected = selectedNativeTrack(this.container, this.platform, tracks);
        if (selected === current && current?.mode === "disabled") current.mode = "hidden";
        const changed = current && (current.mode === "disabled" || !tracks.includes(current)
          || (current.language || this.settings!.sourceLang) !== this.sourceLanguage
          || (selected && selected !== current)
          || tracks.some(track => track !== current && track.mode === "showing"));
        if (!this.timeline || changed) {
          const track = this.chooseNative(tracks);
          if (track && (track !== current || (track.language || this.settings!.sourceLang) !== this.sourceLanguage)) {
            this.live?.reset(); this.useNative(track); this.populateTracks();
          }
        }
      }
      if (this.timeline) this.timeline.update(this.video.currentTime - this.offset);
      else {
        this.enableRenderedCaptions(); const text = renderedCaption(this.container, this.platform);
        const filtered = this.preferences.dialogueOnly ? dialogueText(text) : text;
        this.filteredRenderedSound = !!text && !filtered; this.live?.update(filtered);
      }
      if (this.platform?.bridge && this.source === "auto" && !this.imported && !this.advertising()
        && Date.now() - this.lastCatalogue > (this.platform.id === "youtube" ? 3500 : 20_000)) void this.readPageTrack(this.epoch);
      this.paint();
    } catch (error) {
      this.phase = "error"; this.state(error instanceof Error ? error.message : "字幕暂不可用，请重试。");
    }
  }

  private paint(): void {
    if (!this.enabled || this.disposed) return;
    const value = this.timeline?.current() ?? this.live?.current() ?? { source: "", translation: "" };
    const error = this.sourceError || this.timeline?.error || this.live?.error;
    const preparation = this.timeline?.preparation?.();
    this.view.setPreparation(preparation, !!this.live);
    if (!this.timeline && this.preferences.preloadMode === "deferred" && this.view.host.dataset.subtitleSource === "live") {
      this.resumeBufferedPlayback(); this.clearCaption(); this.hideNative(false); this.phase = "waiting";
      this.state("此來源只有即時字幕，無法等整部翻好後套用。請選擇「邊翻邊播」，或匯入完整 SRT / VTT。");
      return;
    }
    if (this.advertising() || this.video.seeking || Date.now() < this.suppressUntil) { this.clearCaption(); return; }
    const waitingForPreparation = !!preparation && !preparation.ready;
    const uninterrupted = this.preferences.preloadMode === "stream" || this.preferences.preloadMode === "deferred";
    if (!uninterrupted && !this.usingHumanTranslation && !error && (waitingForPreparation || this.slowAi && value.source && !value.translation)) {
      if (!this.video.paused && !this.video.ended) {
        this.resumeAfterBuffer = true;
        this.video.pause();
      }
    } else this.resumeBufferedPlayback();
    if (this.nativeTrack && this.nativeTrack.mode !== "disabled") {
      const original = this.originalModes.find(entry => entry.track === this.nativeTrack);
      const mode = (uninterrupted || !!error) && !value.translation && original?.mode === "showing" ? "showing" : "hidden";
      if (this.nativeTrack.mode !== mode) this.nativeTrack.mode = mode;
    }
    this.view.render(value.source, value.translation, this.preferences);
    if (!this.timeline) this.archive.live(value.source, value.translation, this.video.currentTime);
    this.hideNative(!!value.translation);
    this.renderNativeFullscreen(value.source, value.translation);
    if (error) { this.phase = "error"; this.state(`翻译暂不可用：${error}`); }
    else if (preparation?.stage === "retrying") {
      this.phase = !preparation.ready && !uninterrupted ? "loading" : "active";
      this.state(`AI 回應逾時，正在第 ${preparation.retryAttempt} / 2 次自動續譯。已完成字幕保留，稍後會以較小批次繼續。`);
    }
    else if (waitingForPreparation && !uninterrupted) {
      this.phase = "loading";
      this.state(`正在預譯${preparation!.mode === "full" ? "整部" : "前半部"}字幕：${preparation!.initialCompleted} / ${preparation!.initialTotal} 段，準備好後會繼續播放…`);
    }
    else if (this.slowAi && !this.usingHumanTranslation && value.source && !value.translation && !uninterrupted) {
      this.phase = "loading";
      this.state(this.resumeAfterBuffer ? "AI 正在準備雙語字幕，完成後會繼續播放…" : "AI 正在翻譯 CC 字幕…");
    }
    else if (!this.timeline && this.filteredRenderedSound) { this.phase = "active"; this.state("音效註記已略過，等待對話字幕。"); }
    else if (!value.source && Date.now() - this.started > 2500 && !this.loadedPageTrack && (!this.timeline || !this.timelineHasCues)) {
      const message = this.timeline ? "原字幕尚未就绪，请先在播放器开启字幕，或选择其他原字幕语言。"
        : this.platform?.id === "bilibili" ? "请先在播放器开启字幕。部分字幕需要登录后才能使用。" : "请先开启播放器的 CC / 字幕，播放后会自动翻译。";
      if (this.phase !== "waiting") this.view.tell(message);
      this.phase = "waiting"; this.state(message);
    } else if (this.phase !== "loading" || !!value.translation || preparation?.ready || uninterrupted) {
      this.phase = "active";
      const target = TARGET_LANGUAGES.find(language => language.code === this.settings?.targetLang)?.label ?? this.settings?.targetLang;
      const status = preparation ? `已預譯 ${preparation.completed} / ${preparation.total} 段${preparation.completed < preparation.total ? this.preferences.preloadMode === "deferred" ? " · 影片繼續播放，完成後顯示字幕" : " · 後段背景翻譯中" : " · 全部完成"}` : this.video.paused ? "已暂停" : "翻译中";
      this.state(`${this.platform?.label ?? "视频字幕"} · ${target} · ${this.usingHumanTranslation ? "人工字幕・未使用 AI" : status}`);
    }
  }

  private renderNativeFullscreen(source: string, translation: string): void {
    if (document.fullscreenElement !== this.video) {
      if (this.nativeFullscreenTrack) this.nativeFullscreenTrack.mode = "disabled";
      return;
    }
    if (!this.nativeFullscreenTrack) this.nativeFullscreenTrack = this.video.addTextTrack("subtitles", "WuPage 双语", this.settings?.targetLang);
    const track = this.nativeFullscreenTrack;
    const text = translation ? `${this.preferences.showOriginal && source !== translation ? `${source}\n` : ""}${translation}` : "";
    if (this.nativeFullscreenCue?.text === text && this.nativeFullscreenCue.endTime > this.video.currentTime) return;
    if (this.nativeFullscreenCue) { try { track.removeCue(this.nativeFullscreenCue); } catch { /* Media source replacement clears cues. */ } }
    this.nativeFullscreenCue = undefined;
    if (text) {
      const cue = new VTTCue(Math.max(0, this.video.currentTime - .05), this.video.currentTime + 1, text);
      track.addCue(cue); this.nativeFullscreenCue = cue; track.mode = "showing";
    }
  }

  private hideNative(hide: boolean): void {
    if (hide && document.fullscreenElement !== this.video) this.video.setAttribute("data-wupage-video-cues", this.view.id);
    else if (this.video.getAttribute("data-wupage-video-cues") === this.view.id) this.video.removeAttribute("data-wupage-video-cues");
    const elements = hide ? captionElements(this.container, this.platform) : [];
    for (const [element, before] of this.hiddenCaptions) if (!elements.includes(element)) {
      if (before === null) element.removeAttribute("data-wupage-video-native"); else element.setAttribute("data-wupage-video-native", before);
      this.hiddenCaptions.delete(element);
    }
    for (const element of elements) if (!this.hiddenCaptions.has(element)) {
      this.hiddenCaptions.set(element, element.getAttribute("data-wupage-video-native")); element.setAttribute("data-wupage-video-native", this.view.id);
    }
  }

  private clearCaption(): void { this.view.render("", "", this.preferences); this.hideNative(false); this.renderNativeFullscreen("", ""); }
  private state(message: string): void {
    if (message.includes("API key is required")) message = "当前服务需要 API 密钥。请在 WuPage 设置中填写，或选择已配置的翻译服务。";
    else if (message.includes("Extension context invalidated")) message = "扩展已更新或重新加载，请刷新视频页后继续。";
    else if (/message (?:channel|port) closed|Receiving end does not exist|No response from extension runtime/u.test(message)) {
      message = "扩展连接已中断，请点击「重试读取」；如果刚更新过扩展，请刷新视频页。";
    }
    this.view.setState(this.enabled, this.phase, message, this.subtitleBusy());
    this.refreshYouTubeControl();
    if (this.phase === "error" && this.reportedError !== message) { this.reportedError = message; this.view.setPanel(true); }
    else if (this.phase !== "error") this.reportedError = "";
  }
  private valid(epoch: number): boolean { return !this.disposed && this.enabled && epoch === this.epoch && mediaKey() === this.key; }

  private resumeBufferedPlayback(): void {
    if (!this.resumeAfterBuffer) return;
    this.resumeAfterBuffer = false;
    if (this.video.isConnected && !this.video.ended) {
      void this.video.play().catch(() => { this.view.tell("字幕已準備好，請按播放繼續。"); });
    }
  }

  private changedVideo(): void {
    if (mediaKey() !== this.key) { this.archive.clear(); this.originalCues = undefined; this.cancelDownload(); }
    if (!this.enabled) return;
    if (CHATGPT_BUILD && mediaKey() !== this.key) { this.stop(); return; }
    this.imported = undefined; this.source = "auto"; this.suppressUntil = Date.now() + 500;
    void this.start();
  }

  private readonly settingsChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string): void => {
    const settings = changes[SETTINGS_KEY]?.newValue as ExtensionSettings | undefined;
    if (area !== "local" || !settings || this.disposed) return;
    this.settingsRevision++;
    this.settingsSnapshot.receive(settings);
    this.receiveSettings(settings);
  };

  private receiveSettings(settings: ExtensionSettings): void {
    const previous = this.settings;
    this.applySettings(settings);
    const previousVideo = normalizeVideoTranslation(previous?.videoTranslation);
    if (!this.enabled && previous && this.canAutoStart()
      && (!previousVideo.enabled || !this.automaticSites(previousVideo).includes(this.site))) { void this.start(); return; }
    const signature = (value: ExtensionSettings) => {
      const providerId = CHATGPT_BUILD ? accountVideoProviderId(value) : value.activeProviderId;
      return JSON.stringify([value.sourceLang, value.targetLang, providerId,
        value.skipSameLanguage !== false,
        value.providers.find(provider => provider.id === providerId), normalizeVideoTranslation(value.videoTranslation).preferredSource,
        normalizeVideoTranslation(value.videoTranslation).preferHumanSubtitles !== false, normalizeVideoTranslation(value.videoTranslation).optimizeSentences !== false, normalizeVideoTranslation(value.videoTranslation).dialogueOnly === true]);
    };
    if (previous && signature(previous) !== signature(settings)) {
      this.archive.clear(); this.cancelDownload();
      if (previous.sourceLang !== settings.sourceLang || previousVideo.preferredSource !== this.preferences.preferredSource) this.originalCues = undefined;
    }
    if (this.enabled && previous && signature(previous) !== signature(settings)) {
      const sourceChanged = previous.sourceLang !== settings.sourceLang
        || normalizeVideoTranslation(previous.videoTranslation).preferredSource !== normalizeVideoTranslation(settings.videoTranslation).preferredSource;
      void this.start(sourceChanged ? undefined : this.nativeTrack);
    }
    else {
      if (previousVideo.preloadMode !== this.preferences.preloadMode) {
        if (this.enabled && !this.timeline) { void this.start(); return; }
        this.timeline?.setPreloadMode?.(this.preferences.preloadMode ?? "half");
      }
      this.paint();
    }
  }

  private applySettings(settings: ExtensionSettings): void {
    this.settings = CHATGPT_BUILD ? { ...settings, activeProviderId: accountVideoProviderId(settings) } : settings;
    this.preferences = normalizeVideoTranslation(settings.videoTranslation); this.view.settings(this.settings, this.site);
    this.refreshYouTubeControl();
  }

  private save(patch: Partial<ExtensionSettings>, preferences?: Partial<VideoTranslationSettings>): void {
    this.saveQueue = this.saveQueue.catch(() => undefined).then(async () => {
      const latest = await this.settingsSnapshot.read();
      if (this.disposed) return;
      const videoSettings = normalizeVideoTranslation(latest.videoTranslation);
      const mergeSites = (current: string[] = [], next: string[]): string[] => next.includes(this.site)
        ? [...current.filter(site => site !== this.site), this.site] : current.filter(site => site !== this.site);
      const settings = { ...latest, ...patch,
        ...(preferences ? { videoTranslation: { ...videoSettings, ...preferences, ...(preferences.enabledSites ? {
          enabledSites: mergeSites(videoSettings.enabledSites, preferences.enabledSites)
        } : {}), ...(preferences.accountAutoSites ? { accountAutoSites: mergeSites(videoSettings.accountAutoSites, preferences.accountAutoSites) } : {}) } } : {}) };
      const revision = this.settingsRevision;
      await sendRuntimeRequest({ type: "SAVE_SETTINGS", settings });
      if (!this.disposed && revision === this.settingsRevision) { this.settingsSnapshot.receive(settings); this.receiveSettings(settings); }
    }).catch(error => { this.view.tell(`设置未保存：${error instanceof Error ? error.message : String(error)}`); });
  }

  private async importFile(file: File): Promise<void> {
    const key = mediaKey();
    try {
      if (file.size > MAX_SUBTITLE_FILE_BYTES) throw new Error("字幕文件不能超过 2 MiB。");
      const cues = parseSubtitles(await file.text());
      if (this.disposed || key !== mediaKey()) return;
      this.imported = { name: file.name, cues }; this.source = "file"; this.populateTracks();
      this.view.setPanel(false); this.view.tell(`已载入 ${cues.length} 条字幕`); await this.start();
    } catch (error) { this.view.tell(error instanceof Error ? error.message : String(error)); }
  }

  private prepareArchive(language: string, identity = this.source): void {
    const provider = this.settings?.providers.find(entry => entry.id === this.settings?.activeProviderId);
    this.archive.setContext(JSON.stringify([mediaKey(), this.source, identity, language, this.settings?.targetLang, this.settings?.activeProviderId,
      provider && "model" in provider ? provider.model : undefined, provider && "engine" in provider ? provider.engine : undefined]));
  }

  private async downloadSubtitles(mode: SubtitleExportMode, format: SubtitleExportFormat): Promise<void> {
    if (!["original", "translation", "bilingual"].includes(mode) || !["srt", "vtt"].includes(format)) return;
    if (this.downloadController || this.disposed) return;
    const controller = new AbortController(), key = mediaKey(); this.downloadController = controller;
    this.view.downloadState(true, "正在準備字幕檔案…");
    try {
      let cues = mode === "original" ? this.originalCues?.() ?? [] : this.archive.cues(mode, this.preferences.subtitleOrder === "translation-first");
      if (mode === "original" && !cues.length) {
        const native = this.source.startsWith("native:") ? this.nativeTracks()[Number(this.source.slice(7))] : this.chooseNative(this.nativeTracks());
        cues = native?.cues ? Array.from(native.cues).map(cue => ({ start: cue.startTime, end: cue.endTime, text: subtitleText((cue as VTTCue).text) })) : [];
        if (!cues.length && this.platform?.bridge) {
          const catalogue = await pageSubtitleCatalogue(controller.signal);
          if (catalogue?.key === key) {
            const selected = this.source.startsWith("page:") ? this.source.slice(5) : catalogue.selected ?? catalogue.tracks[0]?.id;
            if (selected) { const result = await loadPageSubtitles(selected, controller.signal); if (result.key === key) cues = result.cues; }
          }
        }
        if (!cues.length) cues = this.archive.cues("original");
      }
      if (controller.signal.aborted || this.disposed || mediaKey() !== key) return;
      const content = serializeSubtitles(cues.map(cue => ({ ...cue, start: Math.max(0, cue.start + this.offset), end: Math.max(0, cue.end + this.offset) })), format);
      const url = URL.createObjectURL(new Blob(["\uFEFF", content], { type: format === "vtt" ? "text/vtt;charset=utf-8" : "application/x-subrip;charset=utf-8" }));
      const anchor = document.createElement("a"); anchor.href = url;
      const language = (mode === "original" ? this.sourceLanguage : this.settings?.targetLang ?? "auto").replace(/[^\w-]/gu, "").slice(0, 32);
      anchor.download = `wupage-${this.platform?.id ?? "video"}-${language}-${mode}.${format}`;
      anchor.hidden = true; document.documentElement.append(anchor); anchor.click(); anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      this.view.downloadState(false, `已下載 ${cues.length} 段字幕。${mode === "original" ? "" : "譯文僅包含目前已完成的部分，沒有額外啟動翻譯。"}`);
    } catch (error) {
      if (!this.disposed && !controller.signal.aborted) this.view.downloadState(false, error instanceof Error ? error.message : String(error));
    } finally { if (this.downloadController === controller) this.downloadController = undefined; }
  }

  private cancelDownload(): void {
    if (!this.downloadController) return;
    this.downloadController.abort(); this.downloadController = undefined;
    this.view.downloadState(false, "字幕設定已變更，請重新下載。");
  }

  position(refreshUi = false): void {
    if (this.disposed) return;
    const shorts = this.platform?.id === "youtube" && (location.pathname.startsWith("/shorts/") || !!this.container.closest("ytd-reel-video-renderer,yt-shorts-player"));
    if (this.view.host.hasAttribute("data-shorts") !== shorts) this.view.setPanel(false);
    this.view.host.toggleAttribute("data-shorts", shorts);
    this.youtubeControl?.setShorts(shorts);
    const fullscreen = document.fullscreenElement;
    const parent = fullscreen instanceof HTMLElement && fullscreen !== this.video && fullscreen.contains(this.video) ? fullscreen : this.container;
    if (this.view.host.parentElement !== parent) parent.append(this.view.host);
    // Full-page players can keep all content fixed, leaving the HTML box height zero.
    const bounds = parent === fullscreen && (parent === document.documentElement || parent === document.body)
      ? new DOMRect(0, 0, innerWidth, innerHeight) : parent.getBoundingClientRect();
    let rect = this.video.getBoundingClientRect();
    if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) rect = bounds;
    const scaleX = parent.clientWidth ? bounds.width / parent.clientWidth : 1;
    const scaleY = parent.clientHeight ? bounds.height / parent.clientHeight : 1;
    this.view.host.style.setProperty("--wp-layer-left", `${(rect.left - bounds.left) / (scaleX || 1) + parent.scrollLeft}px`);
    this.view.host.style.setProperty("--wp-layer-top", `${(rect.top - bounds.top) / (scaleY || 1) + parent.scrollTop}px`);
    this.view.host.style.setProperty("--wp-layer-width", `${rect.width / (scaleX || 1)}px`);
    this.view.host.style.setProperty("--wp-layer-height", `${rect.height / (scaleY || 1)}px`);
    this.view.host.hidden = fullscreen === this.video || rect.width < 160 || rect.height < 90;
    const layoutKey = [rect.left, rect.top, rect.width, rect.height, scaleX, scaleY, shorts, !!fullscreen, location.pathname, location.search].join(":");
    if (this.platform?.id === "youtube" && (refreshUi || layoutKey !== this.uiLayoutKey)) {
      this.uiLayoutKey = layoutKey; this.uiLayoutAt = Date.now();
      const scope = shorts ? this.container.closest("ytd-reel-video-renderer") ?? this.container.closest("yt-shorts-player") ?? this.container : this.container;
      const boxes = (selector: string, root: Element = scope) => Array.from(root.querySelectorAll<HTMLElement>(selector)).slice(0, 12).map(element => element.getBoundingClientRect());
      const rails = boxes(".ytShortsVideoActionBarViewModelHost,.reel-player-actions,#actions");
      const area = subtitleInsets(rect, shorts,
        boxes(".ytReelPlayerHeaderViewModelHost,.reel-player-header,.ytp-chrome-top"),
        boxes(".ytReelPlayerMetadataViewModelHost,.reel-player-metadata-container,.reel-player-overlay-metadata,.metadata-container"),
        rails,
        boxes(".ytp-chrome-bottom,.ytp-right-controls", this.container));
      this.view.safeArea(area.toolbarTop / (scaleY || 1), area.bottom / (scaleY || 1), area.left, area.right, rails);
    }
    if (this.view.panelOpen) this.view.positionPanel();
  }

  stop(): void {
    const wasActive = this.enabled || this.controlStartPending;
    ++this.controlActionVersion; this.controlStartPending = false;
    this.resumeOnReplacement = false; this.enabled = false; this.epoch++; this.clearSession(); this.phase = "idle";
    this.state(wasActive ? "字幕翻譯已停止。" : ""); this.showControls();
  }

  private clearSession(restoreNative = true): void {
    this.view.setPreparation();
    this.resumeBufferedPlayback();
    this.usingHumanTranslation = false;
    this.filteredRenderedSound = false;
    delete this.view.host.dataset.subtitleTranslation;
    this.nativeTrack = undefined;
    this.sourceError = "";
    this.view.host.dataset.subtitleSource = "none";
    this.controller?.abort(); this.timeline?.dispose(); this.live?.dispose(); this.requests?.cancel();
    this.timeline = undefined; this.timelineHasCues = false; this.live = undefined; this.requests = undefined;
    clearInterval(this.clock); this.clock = undefined; this.catalogueEpoch = 0;
    for (const entry of this.originalModes) if (entry.track.mode === "hidden") entry.track.mode = entry.mode;
    this.originalModes = [];
    if (this.nativeToggled && restoreNative) {
      const button = this.container.querySelector<HTMLElement>(".ytp-subtitles-button");
      if (button?.getAttribute("aria-pressed") === "true") button.click();
      this.nativeToggled = false;
    }
    this.clearCaption();
  }

  dispose(preserveTranslation = false): void {
    if (this.disposed) return;
    const resume = preserveTranslation && this.enabled;
    this.stop(); this.disposed = true; clearTimeout(this.controlsTimer);
    if (this.uiLayoutFrame !== undefined) cancelAnimationFrame(this.uiLayoutFrame);
    this.resumeOnReplacement = resume;
    for (const cleanup of this.cleanups) cleanup(); this.cleanups.length = 0;
    if (this.originalPosition && this.container.style.position === "relative") {
      if (this.originalPosition.value) this.container.style.setProperty("position", this.originalPosition.value, this.originalPosition.priority);
      else this.container.style.removeProperty("position");
    }
    this.downloadController?.abort(); this.archive.clear(); this.originalCues = undefined;
    this.imported = undefined; this.catalogue = undefined; this.view.dispose(); this.nativeStyle.remove();
    this.youtubeControl?.dispose();
  }
}
