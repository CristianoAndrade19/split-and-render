import type { AudioTrackClip, MediaAsset, Project, TimelineClip } from '../../types/editor';
import {
  computeClipAnimationPose,
  evaluateClipKeyframes,
  findClipAtTime,
  getAudioClipDuration,
  getEffectiveAdjustmentsAtTime,
  getTotalProjectDuration,
} from '../math/timelineOps';
import { drawTextOverlays } from '../render/textOverlayRenderer';
import type { VideoRenderer } from '../webgl/VideoRenderer';

type TimeListener = (timeSec: number, isPlaying: boolean) => void;

export class PlaybackController {
  // Hidden DOM host so iOS Safari / WebKit actively decodes video frames & outputs audio
  private domHost: HTMLDivElement;
  private videoA: HTMLVideoElement;
  private videoB: HTMLVideoElement;
  private activeSlot: 'A' | 'B' = 'A';
  private loadedMediaA: string | null = null;
  private loadedMediaB: string | null = null;
  private playPendingA = false;
  private playPendingB = false;

  // External audio track player pool (keyed by AudioTrackClip.id)
  private audioElements = new Map<string, { el: HTMLAudioElement; mediaId: string }>();

  private renderer: VideoRenderer | null = null;
  private overlayCanvas: HTMLCanvasElement | null = null;
  private project: Project | null = null;
  private mediaMap: Record<string, MediaAsset> = {};

  private currentTime = 0;
  private isPlaying = false;
  private bypassAdjustments = false;

  private rafId: number | null = null;
  private lastPerfNow = 0;

  private pendingSeekTime: number | null = null;
  private isSeeking = false;
  private currentClipId: string | null = null;

  private listeners = new Set<TimeListener>();

  constructor() {
    this.domHost = document.createElement('div');
    this.domHost.setAttribute('aria-hidden', 'true');
    // Keep 16x16 active in viewport (opacity 0.02, zIndex 0 behind header) so iOS WebKit actively decodes frames even in Low Power Mode
    Object.assign(this.domHost.style, {
      position: 'fixed',
      left: '4px',
      top: '4px',
      width: '16px',
      height: '16px',
      opacity: '0.02',
      overflow: 'hidden',
      pointerEvents: 'none',
      zIndex: '0',
    });
    document.body.appendChild(this.domHost);

    this.videoA = this.createVideoElement('A');
    this.videoB = this.createVideoElement('B');
    this.domHost.appendChild(this.videoA);
    this.domHost.appendChild(this.videoB);
  }

  private createVideoElement(slot: 'A' | 'B'): HTMLVideoElement {
    const v = document.createElement('video');
    v.playsInline = true;
    v.setAttribute('playsinline', 'true');
    v.setAttribute('webkit-playsinline', 'true');
    v.preload = 'auto';
    v.muted = true;
    v.style.width = '16px';
    v.style.height = '16px';
    v.style.objectFit = 'cover';

    // Always re-render canvas the moment the video finishes decoding a frame
    const onFrameReady = () => {
      if (this.activeSlot === slot) {
        this.renderCurrentFrame();
      }
    };
    v.addEventListener('loadeddata', onFrameReady);
    v.addEventListener('canplay', onFrameReady);
    v.addEventListener('seeked', onFrameReady);
    v.addEventListener('timeupdate', onFrameReady);
    return v;
  }

  public attachRenderer(renderer: VideoRenderer | null, overlayCanvas?: HTMLCanvasElement | null) {
    this.renderer = renderer;
    if (overlayCanvas !== undefined) {
      this.overlayCanvas = overlayCanvas;
    }
    if (renderer) {
      this.renderAtTime(this.currentTime, true);
    }
  }

  public setBypassAdjustments(bypass: boolean) {
    if (this.bypassAdjustments !== bypass) {
      this.bypassAdjustments = bypass;
      if (!this.isPlaying) {
        this.renderCurrentFrame();
      }
    }
  }

  public updateScene(project: Project | null, mediaMap: Record<string, MediaAsset>) {
    this.project = project;
    this.mediaMap = mediaMap;
    if (!project) {
      this.pause();
      this.renderer?.clearBlack();
      this.clearOverlay();
      return;
    }
    this.syncAudioPoolElements(project);
    const total = getTotalProjectDuration(project);
    if (this.currentTime > total) {
      this.currentTime = Math.max(0, total);
    }
    if (!this.isPlaying) {
      this.renderAtTime(this.currentTime, true);
    }
  }

  private syncAudioPoolElements(project: Project) {
    const activeIds = new Set((project.audioClips || []).map((c) => c.id));
    for (const [id, entry] of this.audioElements.entries()) {
      if (!activeIds.has(id)) {
        entry.el.pause();
        entry.el.src = '';
        entry.el.remove();
        this.audioElements.delete(id);
      }
    }
    for (const clip of project.audioClips || []) {
      const asset = this.mediaMap[clip.mediaId];
      if (!asset) continue;
      const existing = this.audioElements.get(clip.id);
      if (!existing) {
        const el = document.createElement('audio');
        el.preload = 'auto';
        el.src = asset.objectUrl;
        this.domHost.appendChild(el);
        this.audioElements.set(clip.id, { el, mediaId: clip.mediaId });
      } else if (existing.mediaId !== clip.mediaId) {
        existing.el.src = asset.objectUrl;
        existing.mediaId = clip.mediaId;
      }
    }
  }

  public subscribe(listener: TimeListener): () => void {
    this.listeners.add(listener);
    listener(this.currentTime, this.isPlaying);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners() {
    for (const cb of this.listeners) {
      cb(this.currentTime, this.isPlaying);
    }
  }

  public getTime(): number {
    return this.currentTime;
  }

  public getIsPlaying(): boolean {
    return this.isPlaying;
  }

  private getActiveVideo(): HTMLVideoElement {
    return this.activeSlot === 'A' ? this.videoA : this.videoB;
  }

  private getStandbyVideo(): HTMLVideoElement {
    return this.activeSlot === 'A' ? this.videoB : this.videoA;
  }

  private ensureSlotMedia(slot: 'A' | 'B', mediaId: string) {
    const asset = this.mediaMap[mediaId];
    if (!asset) return;
    const video = slot === 'A' ? this.videoA : this.videoB;
    const loaded = slot === 'A' ? this.loadedMediaA : this.loadedMediaB;
    if (loaded !== mediaId) {
      if (asset.objectUrl.startsWith('http')) {
        video.crossOrigin = 'anonymous';
      } else {
        video.removeAttribute('crossorigin');
      }
      video.src = asset.objectUrl;
      video.load();
      if (slot === 'A') this.loadedMediaA = mediaId;
      else this.loadedMediaB = mediaId;
    }
  }

  private preloadNextClip(currentIndex: number) {
    if (!this.project) return;
    const nextClip = this.project.clips[currentIndex + 1];
    if (!nextClip) return;
    const standbySlot = this.activeSlot === 'A' ? 'B' : 'A';
    const standbyVideo = this.getStandbyVideo();
    const loaded = standbySlot === 'A' ? this.loadedMediaA : this.loadedMediaB;
    if (loaded !== nextClip.mediaId) {
      this.ensureSlotMedia(standbySlot, nextClip.mediaId);
    }
    if (
      standbyVideo.readyState >= 1 &&
      Math.abs(standbyVideo.currentTime - nextClip.trimStart) > 0.08 &&
      !standbyVideo.seeking
    ) {
      try {
        standbyVideo.currentTime = Math.max(0.001, nextClip.trimStart);
      } catch {
        // Ignore seek errors before metadata is ready
      }
    }
  }

  /**
   * Starts synchronized playback directly inside the user click/tap gesture so iOS Safari unlocks audio!
   */
  public play() {
    if (!this.project) return;
    const total = getTotalProjectDuration(this.project);
    if (total <= 0) return;
    if (this.currentTime >= total - 0.02) {
      this.currentTime = 0;
    }

    this.isPlaying = true;
    this.lastPerfNow = performance.now();

    // Synchronously start video & audio elements inside user gesture stack
    this.syncActiveClipForPlayback(true);
    this.syncExternalAudioClips(true);
    this.notifyListeners();

    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.rafId = requestAnimationFrame(this.tick);
  }

  public pause() {
    if (!this.isPlaying && this.rafId === null) return;
    this.isPlaying = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.videoA.pause();
    this.videoB.pause();
    this.playPendingA = false;
    this.playPendingB = false;
    for (const entry of this.audioElements.values()) {
      entry.el.pause();
    }
    this.notifyListeners();
    this.renderAtTime(this.currentTime, true);
  }

  public togglePlay() {
    if (this.isPlaying) {
      this.pause();
    } else {
      this.play();
    }
  }

  public seek(timeSec: number) {
    if (!this.project) return;
    const total = getTotalProjectDuration(this.project);
    const clamped = Math.max(0, Math.min(total, timeSec));
    this.currentTime = clamped;
    this.notifyListeners();

    if (this.isPlaying) {
      this.syncActiveClipForPlayback(true);
      this.syncExternalAudioClips(true);
    } else {
      this.coalescedSeekAndRender(clamped);
    }
  }

  private coalescedSeekAndRender(timeSec: number) {
    if (this.isSeeking) {
      this.pendingSeekTime = timeSec;
      return;
    }
    this.performSeekAndRender(timeSec);
  }

  private performSeekAndRender(timeSec: number) {
    if (!this.project) return;
    const hit = findClipAtTime(this.project.clips, timeSec);
    if (!hit) {
      this.renderer?.clearBlack();
      this.renderTextOverlayAt(timeSec);
      return;
    }

    const { clip, index, sourceTime } = hit;
    if (this.currentClipId !== clip.id) {
      const standbySlot = this.activeSlot === 'A' ? 'B' : 'A';
      const standbyLoaded = standbySlot === 'A' ? this.loadedMediaA : this.loadedMediaB;
      if (standbyLoaded === clip.mediaId) {
        this.activeSlot = standbySlot;
      } else {
        this.ensureSlotMedia(this.activeSlot, clip.mediaId);
      }
      this.currentClipId = clip.id;
    } else {
      this.ensureSlotMedia(this.activeSlot, clip.mediaId);
    }

    this.preloadNextClip(index);
    const video = this.getActiveVideo();

    const drawWhenReady = () => {
      this.isSeeking = false;
      this.renderClipFrame(clip, hit.localTime, video);
      if (this.pendingSeekTime !== null) {
        const nextT = this.pendingSeekTime;
        this.pendingSeekTime = null;
        this.performSeekAndRender(nextT);
      }
    };

    const seekTarget = video.readyState < 2 ? Math.max(0.001, sourceTime) : sourceTime;

    if (video.readyState < 1) {
      this.isSeeking = true;
      const onMeta = () => {
        video.removeEventListener('loadedmetadata', onMeta);
        try {
          video.currentTime = seekTarget;
        } catch {
          drawWhenReady();
        }
      };
      const onSeeked = () => {
        video.removeEventListener('seeked', onSeeked);
        clearTimeout(metaTimer);
        drawWhenReady();
      };
      const metaTimer = window.setTimeout(() => {
        video.removeEventListener('loadedmetadata', onMeta);
        video.removeEventListener('seeked', onSeeked);
        drawWhenReady();
      }, 900);
      video.addEventListener('loadedmetadata', onMeta, { once: true });
      video.addEventListener('seeked', onSeeked, { once: true });
      return;
    }

    if (video.readyState >= 2 && Math.abs(video.currentTime - seekTarget) <= 0.015) {
      drawWhenReady();
      return;
    }

    this.isSeeking = true;
    const onSeeked = () => {
      video.removeEventListener('seeked', onSeeked);
      clearTimeout(fallbackTimer);
      drawWhenReady();
    };
    const fallbackTimer = window.setTimeout(() => {
      video.removeEventListener('seeked', onSeeked);
      drawWhenReady();
    }, 260);

    video.addEventListener('seeked', onSeeked, { once: true });
    try {
      video.currentTime = seekTarget;
    } catch {
      clearTimeout(fallbackTimer);
      video.removeEventListener('seeked', onSeeked);
      drawWhenReady();
    }
  }

  private safePlayVideo(slot: 'A' | 'B', video: HTMLVideoElement, allowMuteFallback: boolean) {
    const isPending = slot === 'A' ? this.playPendingA : this.playPendingB;
    if (isPending || !video.paused) return;
    if (slot === 'A') this.playPendingA = true;
    else this.playPendingB = true;

    const p = video.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        if (slot === 'A') this.playPendingA = false;
        else this.playPendingB = false;
      }).catch((err) => {
        if (slot === 'A') this.playPendingA = false;
        else this.playPendingB = false;
        if (allowMuteFallback && err?.name === 'NotAllowedError' && !video.muted) {
          video.muted = true;
          video.play().catch(() => {});
        }
      });
    } else {
      if (slot === 'A') this.playPendingA = false;
      else this.playPendingB = false;
    }
  }

  private syncActiveClipForPlayback(forceSeek: boolean) {
    if (!this.project) return;
    const hit = findClipAtTime(this.project.clips, this.currentTime);
    if (!hit) {
      this.videoA.pause();
      this.videoB.pause();
      return;
    }

    const { clip, index, localTime, sourceTime } = hit;
    const switchedClip = this.currentClipId !== clip.id;

    if (switchedClip) {
      const prevVideo = this.getActiveVideo();
      prevVideo.pause();

      const standbySlot = this.activeSlot === 'A' ? 'B' : 'A';
      const standbyLoaded = standbySlot === 'A' ? this.loadedMediaA : this.loadedMediaB;
      if (standbyLoaded === clip.mediaId) {
        this.activeSlot = standbySlot;
      } else {
        this.ensureSlotMedia(this.activeSlot, clip.mediaId);
      }
      this.currentClipId = clip.id;
    } else {
      this.ensureSlotMedia(this.activeSlot, clip.mediaId);
    }

    this.preloadNextClip(index);

    const video = this.getActiveVideo();
    video.playbackRate = Math.max(0.25, Math.min(4, clip.speed));

    const pose = computeClipAnimationPose(clip, localTime);
    const shouldMute = this.project.globalMuted || clip.muted || clip.volume <= 0.001;
    video.muted = shouldMute;
    if (!shouldMute) {
      video.volume = Math.max(0, Math.min(1, clip.volume * pose.audioGain));
    }

    if ((forceSeek || switchedClip) && video.readyState >= 1) {
      if (Math.abs(video.currentTime - sourceTime) > 0.08) {
        try {
          video.currentTime = sourceTime;
        } catch {
          // ignore
        }
      }
    }

    if (video.paused) {
      this.safePlayVideo(this.activeSlot, video, true);
    }
  }

  private syncExternalAudioClips(forceSeek: boolean) {
    if (!this.project) return;
    const clips: AudioTrackClip[] = this.project.audioClips || [];
    for (const clip of clips) {
      const entry = this.audioElements.get(clip.id);
      if (!entry) continue;
      const el = entry.el;
      const dur = getAudioClipDuration(clip);
      const end = clip.timelineStart + dur;
      const isInRange =
        this.isPlaying &&
        this.currentTime >= clip.timelineStart - 0.02 &&
        this.currentTime < end - 0.01;

      if (!isInRange) {
        if (!el.paused) el.pause();
        continue;
      }

      const local = Math.max(0, this.currentTime - clip.timelineStart);
      const sourceTime = clip.trimStart + local;
      const rem = dur - local;
      let fadeGain = 1;
      if (clip.fadeIn > 0 && local < clip.fadeIn) {
        fadeGain *= Math.max(0, Math.min(1, local / clip.fadeIn));
      }
      if (clip.fadeOut > 0 && rem < clip.fadeOut) {
        fadeGain *= Math.max(0, Math.min(1, rem / clip.fadeOut));
      }

      const shouldMute = this.project.globalMuted || clip.muted || clip.volume <= 0.001;
      el.muted = shouldMute;
      if (!shouldMute) {
        el.volume = Math.max(0, Math.min(1, clip.volume * fadeGain));
      }

      if (el.readyState >= 1 && (forceSeek || Math.abs(el.currentTime - sourceTime) > 0.2)) {
        try {
          el.currentTime = sourceTime;
        } catch {
          // ignore
        }
      }
      if (el.paused) {
        el.play().catch(() => {});
      }
    }
  }

  private tick = (now: number) => {
    if (!this.isPlaying || !this.project) return;
    const dt = Math.min(0.1, Math.max(0, (now - this.lastPerfNow) / 1000));
    this.lastPerfNow = now;

    const total = getTotalProjectDuration(this.project);
    if (total <= 0) {
      this.pause();
      return;
    }

    const hit = findClipAtTime(this.project.clips, this.currentTime);
    const video = this.getActiveVideo();

    if (
      hit &&
      this.currentClipId === hit.clip.id &&
      !video.paused &&
      !video.seeking &&
      video.readyState >= 2
    ) {
      const videoDerivedTime =
        hit.clip.timelineStart + (video.currentTime - hit.clip.trimStart) / hit.clip.speed;
      if (
        Number.isFinite(videoDerivedTime) &&
        Math.abs(videoDerivedTime - this.currentTime) < 0.25
      ) {
        this.currentTime = Math.max(this.currentTime, videoDerivedTime);
      } else {
        this.currentTime += dt;
      }
    } else {
      this.currentTime += dt;
    }

    if (this.currentTime >= total) {
      this.currentTime = total;
      this.notifyListeners();
      this.pause();
      return;
    }

    this.syncActiveClipForPlayback(false);
    this.syncExternalAudioClips(false);

    const updatedHit = findClipAtTime(this.project.clips, this.currentTime);
    if (updatedHit) {
      this.renderClipFrame(updatedHit.clip, updatedHit.localTime, this.getActiveVideo());
    } else {
      this.renderer?.clearBlack();
      this.renderTextOverlayAt(this.currentTime);
    }
    this.notifyListeners();

    this.rafId = requestAnimationFrame(this.tick);
  };

  public renderCurrentFrame() {
    this.renderAtTime(this.currentTime, false);
  }

  public renderAtTime(timeSec: number, seekIfPaused: boolean) {
    if (!this.project) {
      this.renderer?.clearBlack();
      this.clearOverlay();
      return;
    }
    if (seekIfPaused && !this.isPlaying) {
      this.coalescedSeekAndRender(timeSec);
      return;
    }
    const hit = findClipAtTime(this.project.clips, timeSec);
    if (!hit) {
      this.renderer?.clearBlack();
      this.renderTextOverlayAt(timeSec);
      return;
    }
    this.renderClipFrame(hit.clip, hit.localTime, this.getActiveVideo());
  }

  private clearOverlay() {
    if (!this.overlayCanvas) return;
    const ctx = this.overlayCanvas.getContext('2d');
    if (ctx) {
      ctx.clearRect(0, 0, this.overlayCanvas.width, this.overlayCanvas.height);
    }
  }

  private renderTextOverlayAt(timeSec: number) {
    if (!this.overlayCanvas || !this.project) return;
    const ctx = this.overlayCanvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, this.overlayCanvas.width, this.overlayCanvas.height);
    drawTextOverlays(
      ctx,
      this.overlayCanvas.width,
      this.overlayCanvas.height,
      this.project.textClips,
      timeSec,
    );
  }

  private renderClipFrame(clip: TimelineClip, localTime: number, video: HTMLVideoElement) {
    if (!this.renderer || !this.project) return;
    if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) return;

    const { adjustments, effectPreset } = getEffectiveAdjustmentsAtTime(
      clip,
      this.project,
      this.currentTime,
    );
    const pose = computeClipAnimationPose(clip, localTime);
    const keyframe = evaluateClipKeyframes(clip.keyframes, localTime);

    this.renderer.renderFrame({
      source: video,
      sourceWidth: video.videoWidth,
      sourceHeight: video.videoHeight,
      adjustments,
      effectPreset,
      bypassAdjustments: this.bypassAdjustments,
      rotation: clip.rotation,
      mirrorH: clip.mirrorH,
      mirrorV: clip.mirrorV,
      scaleMode: clip.scaleMode,
      crop: clip.crop,
      keyframe,
      pose,
      timeSec: this.currentTime,
    });

    this.renderTextOverlayAt(this.currentTime);
  }

  public captureThumbnailDataUrl(): string | undefined {
    const rendererAny = this.renderer as unknown as { canvas?: HTMLCanvasElement } | null;
    const canvas = rendererAny?.canvas;
    if (!canvas || canvas.width === 0 || canvas.height === 0) return undefined;
    try {
      const thumbCanvas = document.createElement('canvas');
      const targetW = 240;
      const targetH = Math.max(120, Math.round((canvas.height / canvas.width) * targetW));
      thumbCanvas.width = targetW;
      thumbCanvas.height = targetH;
      const ctx = thumbCanvas.getContext('2d');
      if (!ctx) return undefined;
      ctx.drawImage(canvas, 0, 0, targetW, targetH);
      if (this.overlayCanvas && this.overlayCanvas.width > 0) {
        ctx.drawImage(this.overlayCanvas, 0, 0, targetW, targetH);
      }
      return thumbCanvas.toDataURL('image/jpeg', 0.72);
    } catch {
      return undefined;
    }
  }

  public dispose() {
    this.pause();
    this.videoA.src = '';
    this.videoB.src = '';
    for (const entry of this.audioElements.values()) {
      entry.el.src = '';
      entry.el.remove();
    }
    this.audioElements.clear();
    this.domHost.remove();
    this.listeners.clear();
  }
}
