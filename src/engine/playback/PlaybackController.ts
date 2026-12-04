import type { MediaAsset, Project, TimelineClip } from '../../types/editor';
import {
  computeClipAnimationPose,
  findClipAtTime,
  getTotalTimelineDuration,
  mergeAdjustments,
} from '../math/timelineOps';
import type { VideoRenderer } from '../webgl/VideoRenderer';

type TimeListener = (timeSec: number, isPlaying: boolean) => void;

export class PlaybackController {
  private videoA: HTMLVideoElement;
  private videoB: HTMLVideoElement;
  private activeSlot: 'A' | 'B' = 'A';
  private loadedMediaA: string | null = null;
  private loadedMediaB: string | null = null;

  private renderer: VideoRenderer | null = null;
  private project: Project | null = null;
  private mediaMap: Record<string, MediaAsset> = {};

  private currentTime = 0;
  private isPlaying = false;
  private bypassAdjustments = false;

  private rafId: number | null = null;
  private lastPerfNow = 0;

  // Coalescing seek state for buttery smooth mobile scrubbing
  private pendingSeekTime: number | null = null;
  private isSeeking = false;
  private currentClipId: string | null = null;

  private listeners = new Set<TimeListener>();

  constructor() {
    this.videoA = this.createVideoElement();
    this.videoB = this.createVideoElement();
  }

  private createVideoElement(): HTMLVideoElement {
    const v = document.createElement('video');
    v.playsInline = true;
    v.setAttribute('playsinline', 'true');
    v.setAttribute('webkit-playsinline', 'true');
    v.preload = 'auto';
    v.muted = true;
    return v;
  }

  public attachRenderer(renderer: VideoRenderer | null) {
    this.renderer = renderer;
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
      return;
    }
    const total = getTotalTimelineDuration(project.clips);
    if (this.currentTime > total) {
      this.currentTime = Math.max(0, total);
    }
    if (!this.isPlaying) {
      this.renderAtTime(this.currentTime, true);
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
        standbyVideo.currentTime = nextClip.trimStart;
      } catch {
        // Ignore seek errors before metadata is ready
      }
    }
  }

  public play() {
    if (!this.project || this.project.clips.length === 0) return;
    const total = getTotalTimelineDuration(this.project.clips);
    if (this.currentTime >= total - 0.02) {
      this.currentTime = 0;
    }

    this.isPlaying = true;
    this.lastPerfNow = performance.now();
    this.syncActiveClipForPlayback(true);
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
    const total = getTotalTimelineDuration(this.project.clips);
    const clamped = Math.max(0, Math.min(total, timeSec));
    this.currentTime = clamped;
    this.notifyListeners();

    if (this.isPlaying) {
      this.syncActiveClipForPlayback(true);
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
    video.muted = true;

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
        drawWhenReady();
      };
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
    // Safety timeout in case browser drops seeked event on rapid scrub
    const fallbackTimer = window.setTimeout(() => {
      video.removeEventListener('seeked', onSeeked);
      drawWhenReady();
    }, 220);

    video.addEventListener('seeked', onSeeked, { once: true });
    try {
      video.currentTime = seekTarget;
    } catch {
      clearTimeout(fallbackTimer);
      video.removeEventListener('seeked', onSeeked);
      drawWhenReady();
    }
  }

  private syncActiveClipForPlayback(forceSeek: boolean) {
    if (!this.project) return;
    const hit = findClipAtTime(this.project.clips, this.currentTime);
    if (!hit) {
      this.pause();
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
      if (Math.abs(video.currentTime - sourceTime) > 0.06) {
        try {
          video.currentTime = sourceTime;
        } catch {
          // ignore
        }
      }
    }

    if (video.paused) {
      video.play().catch(() => {
        // Autoplay fallback if audio blocked: mute and retry
        video.muted = true;
        video.play().catch(() => {});
      });
    }
  }

  private tick = (now: number) => {
    if (!this.isPlaying || !this.project) return;
    const dt = Math.min(0.1, Math.max(0, (now - this.lastPerfNow) / 1000));
    this.lastPerfNow = now;

    const total = getTotalTimelineDuration(this.project.clips);
    if (total <= 0) {
      this.pause();
      return;
    }

    const hit = findClipAtTime(this.project.clips, this.currentTime);
    if (!hit) {
      this.currentTime = total;
      this.pause();
      return;
    }

    const video = this.getActiveVideo();
    // Advance timeline time smoothly using actual video clock if playing steadily, else dt
    if (
      this.currentClipId === hit.clip.id &&
      !video.paused &&
      !video.seeking &&
      video.readyState >= 2
    ) {
      const videoDerivedTime =
        hit.clip.timelineStart + (video.currentTime - hit.clip.trimStart) / hit.clip.speed;
      if (Number.isFinite(videoDerivedTime) && Math.abs(videoDerivedTime - this.currentTime) < 0.25) {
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
    const updatedHit = findClipAtTime(this.project.clips, this.currentTime);
    if (updatedHit) {
      this.renderClipFrame(updatedHit.clip, updatedHit.localTime, this.getActiveVideo());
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
      return;
    }
    if (seekIfPaused && !this.isPlaying) {
      this.coalescedSeekAndRender(timeSec);
      return;
    }
    const hit = findClipAtTime(this.project.clips, timeSec);
    if (!hit) {
      this.renderer?.clearBlack();
      return;
    }
    this.renderClipFrame(hit.clip, hit.localTime, this.getActiveVideo());
  }

  private renderClipFrame(clip: TimelineClip, localTime: number, video: HTMLVideoElement) {
    if (!this.renderer || !this.project) return;
    if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) return;

    const effectiveAdjustments = mergeAdjustments(
      clip.adjustments,
      this.project.globalAdjustments,
      this.project.hasGlobalAdjustmentLayer,
    );
    const pose = computeClipAnimationPose(clip, localTime);

    this.renderer.renderFrame({
      source: video,
      sourceWidth: video.videoWidth,
      sourceHeight: video.videoHeight,
      adjustments: effectiveAdjustments,
      bypassAdjustments: this.bypassAdjustments,
      rotation: clip.rotation,
      mirrorH: clip.mirrorH,
      scaleMode: clip.scaleMode,
      pose,
      timeSec: this.currentTime,
    });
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
      return thumbCanvas.toDataURL('image/jpeg', 0.72);
    } catch {
      return undefined;
    }
  }

  public dispose() {
    this.pause();
    this.videoA.src = '';
    this.videoB.src = '';
    this.listeners.clear();
  }
}
