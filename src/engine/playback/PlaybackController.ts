import type {
  AudioTrackClip,
  MediaAsset,
  OverlayClip,
  Project,
  TimelineClip,
} from '../../types/editor';
import {
  analyzeProjectVideoSpeechEnvelope,
  computeDuckingGainEnvelope,
  evaluateAudioClipGainAtTime,
  type SpeechEnvelope,
} from '../audio/audioDucking';
import { resamplePcmVarispeed } from '../audio/varispeedResampler';
import {
  computeClipAnimationPose,
  evaluateClipKeyframes,
  findActiveTransitionAtTime,
  findClipAtTime,
  getActiveOverlaysAtTime,
  getAudioClipDuration,
  getEffectiveAdjustmentsAtTime,
  getOverlayClipDuration,
  getTotalProjectDuration,
} from '../math/timelineOps';
import { drawTextOverlays } from '../render/textOverlayRenderer';
import type { RenderFrameParams, RenderOverlayParams, VideoRenderer } from '../webgl/VideoRenderer';

type TimeListener = (timeSec: number, isPlaying: boolean) => void;

const MAX_VARISPEED_DECODE_BYTES = 120 * 1024 * 1024;

function disablePitchPreservation(media: HTMLMediaElement) {
  const m = media as HTMLMediaElement & {
    preservesPitch?: boolean;
    webkitPreservesPitch?: boolean;
    mozPreservesPitch?: boolean;
  };
  try {
    if ('preservesPitch' in m) m.preservesPitch = false;
    if ('webkitPreservesPitch' in m) m.webkitPreservesPitch = false;
    if ('mozPreservesPitch' in m) m.mozPreservesPitch = false;
  } catch {
    // ignore
  }
}

function clipNeedsWebAudioVarispeed(clip: TimelineClip): boolean {
  return (
    Boolean(clip.speedRamp?.enabled) ||
    clip.reversed ||
    clip.speed < 0.5 ||
    clip.speed > 4.0
  );
}

function getVarispeedClipSignature(clip: TimelineClip): string {
  const rampSig = clip.speedRamp?.enabled
    ? clip.speedRamp.points.map((p) => `${p.t.toFixed(3)}:${p.speed.toFixed(2)}`).join(',')
    : 'off';
  return `${clip.mediaId}|${clip.trimStart.toFixed(3)}|${clip.trimEnd.toFixed(3)}|${clip.speed.toFixed(2)}|${clip.reversed ? 1 : 0}|${rampSig}`;
}

export class PlaybackController {
  private domHost: HTMLDivElement;
  private videoA: HTMLVideoElement;
  private videoB: HTMLVideoElement;
  private activeSlot: 'A' | 'B' = 'A';
  private loadedMediaA: string | null = null;
  private loadedMediaB: string | null = null;
  private playPendingA = false;
  private playPendingB = false;

  // Image cache (for Freeze Frames, Image Overlays, and Canvas Background Image)
  private imageCache = new Map<string, HTMLImageElement>();
  // Overlay video pool (keyed by OverlayClip.id)
  private overlayVideos = new Map<string, { el: HTMLVideoElement; mediaId: string }>();
  // External audio track pool (keyed by AudioTrackClip.id)
  private audioElements = new Map<string, { el: HTMLAudioElement; mediaId: string }>();

  // Cached speech envelope for Auto-Ducking
  private speechEnvelope: SpeechEnvelope | null = null;
  private duckingGainCache = new Map<string, Float32Array | null>();
  private lastSpeechSig = '';

  // Live Web Audio Varispeed Engine (exact continuous pitch curves on Speed Ramps, <0.5x slow-mo, & reverse!)
  private liveAudioCtx: AudioContext | null = null;
  private decodedVideoAudio = new Map<string, AudioBuffer | null>();
  private decodingVideoAudio = new Set<string>();
  private varispeedBufferCache = new Map<string, AudioBuffer>();
  private activeVarispeedNode: {
    clipId: string;
    sig: string;
    source: AudioBufferSourceNode;
    gain: GainNode;
    startedAtCtx: number;
    startedAtLocal: number;
  } | null = null;

  private renderer: VideoRenderer | null = null;
  private overlayCanvas: HTMLCanvasElement | null = null;
  private project: Project | null = null;
  private mediaMap: Record<string, MediaAsset> = {};

  private currentTime = 0;
  private isPlaying = false;
  private bypassAdjustments = false;
  private showMaskOverlay = false;

  private rafId: number | null = null;
  private lastPerfNow = 0;
  private lastReverseSeekPerf = 0;

  private pendingSeekTime: number | null = null;
  private isSeeking = false;
  private currentClipId: string | null = null;
  private lastPreloadedForClipId: string | null = null;

  // Frame deduplication & 2D text overlay caching for butter-smooth mobile playback
  private presentedFramesA = 0;
  private presentedFramesB = 0;
  private hasRvfc = false;
  private lastRenderedSig = '';
  private visualDirty = true;
  private overlayCtx: CanvasRenderingContext2D | null = null;
  private overlayHasContent = false;
  private lastTextSig = '';

  private listeners = new Set<TimeListener>();

  constructor() {
    this.domHost = document.createElement('div');
    this.domHost.setAttribute('aria-hidden', 'true');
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

  private createVideoElement(slot: 'A' | 'B' | 'overlay'): HTMLVideoElement {
    const v = document.createElement('video');
    v.playsInline = true;
    v.setAttribute('playsinline', 'true');
    v.setAttribute('webkit-playsinline', 'true');
    v.preload = 'auto';
    v.muted = true;
    disablePitchPreservation(v);
    v.style.width = '16px';
    v.style.height = '16px';
    v.style.objectFit = 'cover';

    const onFrameReady = () => {
      if (this.isPlaying) return; // rAF loop exclusively renders during playback (no double-renders!)
      if (slot === 'overlay' || this.activeSlot === slot) {
        this.visualDirty = true;
        this.renderCurrentFrame();
      }
    };
    v.addEventListener('loadeddata', onFrameReady);
    v.addEventListener('canplay', onFrameReady);
    v.addEventListener('seeked', onFrameReady);

    // Track exact hardware-decoded video frames via requestVideoFrameCallback (Chrome/Safari/iOS 15.4+)
    if (slot !== 'overlay') {
      const vidWithRvfc = v as HTMLVideoElement & {
        requestVideoFrameCallback?: (cb: () => void) => number;
      };
      if (typeof vidWithRvfc.requestVideoFrameCallback === 'function') {
        this.hasRvfc = true;
        const watchFrame = () => {
          if (slot === 'A') this.presentedFramesA++;
          else this.presentedFramesB++;
          try {
            vidWithRvfc.requestVideoFrameCallback?.(watchFrame);
          } catch {
            // ignore on disposed video
          }
        };
        try {
          vidWithRvfc.requestVideoFrameCallback(watchFrame);
        } catch {
          this.hasRvfc = false;
        }
      }
    }
    return v;
  }

  public markVisualDirty() {
    this.visualDirty = true;
    this.lastTextSig = '';
  }

  public attachRenderer(renderer: VideoRenderer | null, overlayCanvas?: HTMLCanvasElement | null) {
    this.renderer = renderer;
    if (overlayCanvas !== undefined) {
      this.overlayCanvas = overlayCanvas;
      this.overlayCtx = overlayCanvas ? overlayCanvas.getContext('2d') : null;
      this.overlayHasContent = false;
      this.lastTextSig = '';
    }
    this.visualDirty = true;
    if (renderer) {
      this.renderAtTime(this.currentTime, true);
    }
  }

  public setBypassAdjustments(bypass: boolean) {
    if (this.bypassAdjustments !== bypass) {
      this.bypassAdjustments = bypass;
      this.visualDirty = true;
      if (!this.isPlaying) this.renderCurrentFrame();
    }
  }

  public setShowMaskOverlay(show: boolean) {
    if (this.showMaskOverlay !== show) {
      this.showMaskOverlay = show;
      this.visualDirty = true;
      if (!this.isPlaying) this.renderCurrentFrame();
    }
  }

  private getImageForMedia(mediaId?: string): HTMLImageElement | null {
    if (!mediaId) return null;
    const asset = this.mediaMap[mediaId];
    if (!asset) return null;
    let img = this.imageCache.get(mediaId);
    if (!img) {
      img = new Image();
      img.onload = () => {
        if (!this.isPlaying) this.renderCurrentFrame();
      };
      img.src = asset.objectUrl;
      this.imageCache.set(mediaId, img);
    }
    return img.complete && img.naturalWidth > 0 ? img : null;
  }

  public updateScene(project: Project | null, mediaMap: Record<string, MediaAsset>) {
    this.project = project;
    this.mediaMap = mediaMap;
    this.visualDirty = true;
    this.lastTextSig = '';
    this.lastPreloadedForClipId = null;
    if (!project) {
      this.pause();
      this.renderer?.clearBlack();
      this.clearOverlay();
      return;
    }
    this.syncAudioPoolElements(project);
    this.syncOverlayVideoElements(project);
    this.refreshDuckingEnvelopesIfNeeded(project);
    this.prewarmVarispeedAudioIfNeeded(project);

    const total = getTotalProjectDuration(project);
    if (this.currentTime > total) {
      this.currentTime = Math.max(0, total);
    }
    if (!this.isPlaying) {
      this.renderAtTime(this.currentTime, true);
    }
  }

  private refreshDuckingEnvelopesIfNeeded(project: Project) {
    const anyDucking = (project.audioClips || []).some((a) => a.ducking?.enabled);
    if (!anyDucking) {
      this.duckingGainCache.clear();
      return;
    }

    const speechSig = project.clips
      .map((c) => `${c.id}:${c.trimStart}:${c.trimEnd}:${c.muted}:${c.volume}`)
      .join('|');

    const rebuildGains = () => {
      this.duckingGainCache.clear();
      for (const a of project.audioClips || []) {
        if (a.ducking?.enabled) {
          this.duckingGainCache.set(
            a.id,
            computeDuckingGainEnvelope(
              this.speechEnvelope,
              a.ducking.reductionPct,
              a.ducking.threshold,
              a.ducking.attackSec,
              a.ducking.releaseSec,
            ),
          );
        }
      }
    };

    if (speechSig !== this.lastSpeechSig) {
      this.lastSpeechSig = speechSig;
      void analyzeProjectVideoSpeechEnvelope(project, this.mediaMap).then((env) => {
        this.speechEnvelope = env;
        rebuildGains();
      });
    } else {
      rebuildGains();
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

  private syncOverlayVideoElements(project: Project) {
    const activeVideoOverlays = (project.overlayClips || []).filter((o) => o.kind === 'video');
    const activeIds = new Set(activeVideoOverlays.map((o) => o.id));
    for (const [id, entry] of this.overlayVideos.entries()) {
      if (!activeIds.has(id)) {
        entry.el.pause();
        entry.el.src = '';
        entry.el.remove();
        this.overlayVideos.delete(id);
      }
    }
    for (const ov of activeVideoOverlays) {
      const asset = this.mediaMap[ov.mediaId];
      if (!asset) continue;
      const existing = this.overlayVideos.get(ov.id);
      if (!existing) {
        const el = this.createVideoElement('overlay');
        el.src = asset.objectUrl;
        el.load();
        this.domHost.appendChild(el);
        this.overlayVideos.set(ov.id, { el, mediaId: ov.mediaId });
      } else if (existing.mediaId !== ov.mediaId) {
        existing.el.src = asset.objectUrl;
        existing.el.load();
        existing.mediaId = ov.mediaId;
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

  private ensureLiveAudioCtx(): AudioContext | null {
    if (this.liveAudioCtx) {
      if (this.liveAudioCtx.state === 'suspended') {
        this.liveAudioCtx.resume().catch(() => {});
      }
      return this.liveAudioCtx;
    }
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    try {
      this.liveAudioCtx = new AudioCtx();
      return this.liveAudioCtx;
    } catch {
      return null;
    }
  }

  private prewarmVarispeedAudioIfNeeded(project: Project) {
    for (const clip of project.clips) {
      if (clip.muted || clip.isFreezeFrame || clip.volume <= 0.001) continue;
      if (!clipNeedsWebAudioVarispeed(clip)) continue;
      this.requestDecodeVideoAudio(clip.mediaId);
    }
  }

  private requestDecodeVideoAudio(mediaId: string) {
    if (this.decodedVideoAudio.has(mediaId) || this.decodingVideoAudio.has(mediaId)) return;
    const asset = this.mediaMap[mediaId];
    if (!asset || asset.kind === 'image' || asset.sizeBytes > MAX_VARISPEED_DECODE_BYTES) {
      this.decodedVideoAudio.set(mediaId, null);
      return;
    }
    const ctx = this.liveAudioCtx;
    if (!ctx) return;

    this.decodingVideoAudio.add(mediaId);
    void asset.blob
      .arrayBuffer()
      .then((buf) => ctx.decodeAudioData(buf))
      .then((decoded) => {
        this.decodedVideoAudio.set(mediaId, decoded);
        this.decodingVideoAudio.delete(mediaId);
      })
      .catch(() => {
        this.decodedVideoAudio.set(mediaId, null);
        this.decodingVideoAudio.delete(mediaId);
      });
  }

  private getOrBuildVarispeedBuffer(clip: TimelineClip): AudioBuffer | null {
    const ctx = this.liveAudioCtx;
    if (!ctx) return null;
    const sig = getVarispeedClipSignature(clip);
    const cached = this.varispeedBufferCache.get(sig);
    if (cached) return cached;

    const decoded = this.decodedVideoAudio.get(clip.mediaId);
    if (!decoded) {
      this.requestDecodeVideoAudio(clip.mediaId);
      return null;
    }

    const srcChannels: Float32Array[] = [];
    for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
      srcChannels.push(decoded.getChannelData(ch));
    }

    const res = resamplePcmVarispeed({
      srcChannels,
      srcSampleRate: decoded.sampleRate,
      outSampleRate: ctx.sampleRate,
      trimStart: clip.trimStart,
      trimEnd: clip.trimEnd,
      speed: clip.speed || 1,
      speedRamp: clip.speedRamp,
      reversed: clip.reversed,
    });

    const outBuf = ctx.createBuffer(res.channels.length, res.channels[0].length, ctx.sampleRate);
    for (let ch = 0; ch < res.channels.length; ch++) {
      outBuf.getChannelData(ch).set(res.channels[ch]);
    }

    // Keep cache compact (max 12 clips)
    if (this.varispeedBufferCache.size >= 12) {
      const oldestKey = this.varispeedBufferCache.keys().next().value;
      if (oldestKey) this.varispeedBufferCache.delete(oldestKey);
    }
    this.varispeedBufferCache.set(sig, outBuf);
    return outBuf;
  }

  private stopLiveVarispeedAudio() {
    if (!this.activeVarispeedNode) return;
    try {
      this.activeVarispeedNode.source.stop();
      this.activeVarispeedNode.source.disconnect();
      this.activeVarispeedNode.gain.disconnect();
    } catch {
      // ignore
    }
    this.activeVarispeedNode = null;
  }

  /**
   * Plays exact sample-accurate varispeed AudioBuffer via Web Audio for Speed Ramps, <0.5x slow-mo, and Reverse.
   * Returns true if Web Audio is actively driving this clip's audio (so the <video> element stays muted).
   */
  private syncLiveVarispeedAudio(
    clip: TimelineClip,
    localTime: number,
    targetGain: number,
    shouldMute: boolean,
    forceSeek: boolean,
  ): boolean {
    if (!this.isPlaying || shouldMute || !clipNeedsWebAudioVarispeed(clip)) {
      this.stopLiveVarispeedAudio();
      return false;
    }

    const ctx = this.ensureLiveAudioCtx();
    if (!ctx) return false;

    const buf = this.getOrBuildVarispeedBuffer(clip);
    if (!buf) {
      this.stopLiveVarispeedAudio();
      return false;
    }

    const sig = getVarispeedClipSignature(clip);
    const active = this.activeVarispeedNode;

    if (active && active.clipId === clip.id && active.sig === sig && !forceSeek) {
      const expectedLocal = active.startedAtLocal + (ctx.currentTime - active.startedAtCtx);
      if (Math.abs(expectedLocal - localTime) <= 0.14) {
        if (Math.abs(active.gain.gain.value - targetGain) > 0.01) {
          active.gain.gain.setTargetAtTime(targetGain, ctx.currentTime, 0.015);
        }
        return true;
      }
    }

    this.stopLiveVarispeedAudio();
    if (localTime >= buf.duration - 0.02) return true;

    const source = ctx.createBufferSource();
    source.buffer = buf;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(Math.max(0, Math.min(2, targetGain)), ctx.currentTime);
    source.connect(gain);
    gain.connect(ctx.destination);

    const offset = Math.max(0, Math.min(buf.duration - 0.01, localTime));
    source.start(0, offset);
    this.activeVarispeedNode = {
      clipId: clip.id,
      sig,
      source,
      gain,
      startedAtCtx: ctx.currentTime,
      startedAtLocal: offset,
    };
    return true;
  }

  private ensureSlotMedia(slot: 'A' | 'B', mediaId: string) {
    const asset = this.mediaMap[mediaId];
    if (!asset || asset.kind === 'image') return;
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
      disablePitchPreservation(video);
      if (slot === 'A') this.loadedMediaA = mediaId;
      else this.loadedMediaB = mediaId;
    }
  }

  private preloadNextClip(currentIndex: number, currentClipId: string) {
    if (!this.project) return;
    if (this.lastPreloadedForClipId === currentClipId) return;
    const nextClip = this.project.clips[currentIndex + 1];
    if (!nextClip || nextClip.isFreezeFrame) {
      this.lastPreloadedForClipId = currentClipId;
      return;
    }
    const standbySlot = this.activeSlot === 'A' ? 'B' : 'A';
    const standbyVideo = this.getStandbyVideo();
    const loaded = standbySlot === 'A' ? this.loadedMediaA : this.loadedMediaB;
    if (loaded !== nextClip.mediaId) {
      this.ensureSlotMedia(standbySlot, nextClip.mediaId);
    }
    const targetStart = nextClip.reversed ? nextClip.trimEnd : nextClip.trimStart;
    if (standbyVideo.readyState >= 1) {
      if (Math.abs(standbyVideo.currentTime - targetStart) > 0.08 && !standbyVideo.seeking) {
        try {
          standbyVideo.currentTime = Math.max(0.001, targetStart);
        } catch {
          // ignore
        }
      }
      this.lastPreloadedForClipId = currentClipId;
    }
  }

  public play() {
    if (!this.project) return;
    const total = getTotalProjectDuration(this.project);
    if (total <= 0) return;
    if (this.currentTime >= total - 0.02) {
      this.currentTime = 0;
    }

    this.isPlaying = true;
    this.visualDirty = true;
    this.lastPerfNow = performance.now();
    // Unlock Web Audio inside user gesture (required on iOS Safari) & kick off varispeed audio decode if needed
    if (this.project.clips.some((c) => clipNeedsWebAudioVarispeed(c))) {
      this.ensureLiveAudioCtx();
      this.prewarmVarispeedAudioIfNeeded(this.project);
    }
    this.syncActiveClipForPlayback(true);
    this.syncOverlayVideosPlayback(true);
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
    this.stopLiveVarispeedAudio();
    this.playPendingA = false;
    this.playPendingB = false;
    for (const entry of this.audioElements.values()) entry.el.pause();
    for (const entry of this.overlayVideos.values()) entry.el.pause();
    this.notifyListeners();
    this.visualDirty = true;
    this.renderAtTime(this.currentTime, true);
  }

  public togglePlay() {
    if (this.isPlaying) this.pause();
    else this.play();
  }

  public seek(timeSec: number) {
    if (!this.project) return;
    const total = getTotalProjectDuration(this.project);
    const clamped = Math.max(0, Math.min(total, timeSec));
    this.currentTime = clamped;
    this.visualDirty = true;
    this.notifyListeners();

    if (this.isPlaying) {
      this.syncActiveClipForPlayback(true);
      this.syncOverlayVideosPlayback(true);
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

  private syncPausedOverlays(timeSec: number) {
    if (!this.project) return;
    const active = getActiveOverlaysAtTime(this.project.overlayClips, timeSec);
    for (const { clip, sourceTime } of active) {
      if (clip.kind !== 'video') continue;
      const entry = this.overlayVideos.get(clip.id);
      if (!entry) continue;
      const v = entry.el;
      if (v.readyState >= 1 && Math.abs(v.currentTime - sourceTime) > 0.04 && !v.seeking) {
        try {
          v.currentTime = Math.max(0.001, sourceTime);
        } catch {
          // ignore
        }
      }
    }
  }

  private performSeekAndRender(timeSec: number) {
    if (!this.project) return;
    this.syncPausedOverlays(timeSec);

    const hit = findClipAtTime(this.project.clips, timeSec);
    if (!hit) {
      this.renderer?.clearBlack();
      this.renderTextOverlayAt(timeSec);
      return;
    }

    const { clip, index, sourceTime } = hit;
    if (clip.isFreezeFrame) {
      this.isSeeking = false;
      this.renderSceneAt(timeSec);
      return;
    }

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

    this.preloadNextClip(index, clip.id);
    const video = this.getActiveVideo();

    const drawWhenReady = () => {
      this.isSeeking = false;
      this.renderSceneAt(timeSec);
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

    const { clip, index, localTime, sourceTime, instantSpeed } = hit;
    if (clip.isFreezeFrame) {
      if (!this.videoA.paused) this.videoA.pause();
      if (!this.videoB.paused) this.videoB.pause();
      this.stopLiveVarispeedAudio();
      this.currentClipId = clip.id;
      this.preloadNextClip(index, clip.id);
      return;
    }

    const switchedClip = this.currentClipId !== clip.id;
    if (switchedClip) {
      const prevVideo = this.getActiveVideo();
      prevVideo.pause();
      this.stopLiveVarispeedAudio();

      const standbySlot = this.activeSlot === 'A' ? 'B' : 'A';
      const standbyLoaded = standbySlot === 'A' ? this.loadedMediaA : this.loadedMediaB;
      if (standbyLoaded === clip.mediaId) {
        this.activeSlot = standbySlot;
      } else {
        this.ensureSlotMedia(this.activeSlot, clip.mediaId);
      }
      this.currentClipId = clip.id;
      this.lastPreloadedForClipId = null;
      this.visualDirty = true;
    } else {
      this.ensureSlotMedia(this.activeSlot, clip.mediaId);
    }

    this.preloadNextClip(index, clip.id);
    const video = this.getActiveVideo();
    const pose = computeClipAnimationPose(clip, localTime);
    const shouldMute = this.project.globalMuted || clip.muted || clip.volume <= 0.001;
    const targetVol = Math.max(0, Math.min(2, clip.volume * pose.audioGain));

    // Try exact Web Audio varispeed engine for Speed Ramps, <0.5x slow-mo, and Reverse clips!
    const drivenByWebAudio = this.syncLiveVarispeedAudio(
      clip,
      localTime,
      targetVol,
      shouldMute,
      forceSeek || switchedClip,
    );

    // Reversed clips cannot use negative playbackRate in HTML5; step smoothly via seeking while Web Audio plays reversed audio!
    if (clip.reversed) {
      if (!video.paused) video.pause();
      if (!video.muted) video.muted = true;
      const now = performance.now();
      if (
        video.readyState >= 1 &&
        !video.seeking &&
        (forceSeek || now - this.lastReverseSeekPerf >= 34)
      ) {
        this.lastReverseSeekPerf = now;
        try {
          video.currentTime = Math.max(0.001, sourceTime);
        } catch {
          // ignore
        }
      }
      return;
    }

    // CapCut-style pitch shift (slow = grave, fast = agudo) via preservesPitch = false
    disablePitchPreservation(video);

    // Avoid thrashing playbackRate/muted/volume on every rAF (causes audio micro-stutters on iOS WebKit!)
    const targetRate = Math.max(0.25, Math.min(4, instantSpeed));
    const rateTol = clip.speedRamp?.enabled ? 0.008 : 0.015;
    if (Math.abs(video.playbackRate - targetRate) > rateTol) {
      video.playbackRate = targetRate;
    }

    const muteVideoEl = shouldMute || drivenByWebAudio;
    if (video.muted !== muteVideoEl) {
      video.muted = muteVideoEl;
    }
    if (!muteVideoEl) {
      const clampedElVol = Math.max(0, Math.min(1, targetVol));
      if (Math.abs(video.volume - clampedElVol) > 0.008) {
        video.volume = clampedElVol;
      }
    }

    // Keep speed-ramped video synced tightly when instantSpeed exceeds native playbackRate bounds
    const driftLimit = clip.speedRamp?.enabled ? 0.22 : 0.1;
    if (
      video.readyState >= 1 &&
      !video.seeking &&
      (forceSeek || switchedClip || (clip.speedRamp?.enabled && Math.abs(video.currentTime - sourceTime) > driftLimit))
    ) {
      if (Math.abs(video.currentTime - sourceTime) > 0.1) {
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

  private syncOverlayVideosPlayback(forceSeek: boolean) {
    if (!this.project) return;
    const clips: OverlayClip[] = (this.project.overlayClips || []).filter(
      (o) => o.kind === 'video',
    );
    for (const clip of clips) {
      const entry = this.overlayVideos.get(clip.id);
      if (!entry) continue;
      const v = entry.el;
      const dur = getOverlayClipDuration(clip);
      const end = clip.timelineStart + dur;
      const inRange =
        this.isPlaying &&
        this.currentTime >= clip.timelineStart - 0.02 &&
        this.currentTime < end - 0.01;

      if (!inRange) {
        if (!v.paused) v.pause();
        continue;
      }

      const sourceTime = clip.trimStart + Math.max(0, this.currentTime - clip.timelineStart);
      const shouldMute = this.project.globalMuted || clip.muted || clip.volume <= 0.001;
      if (v.muted !== shouldMute) v.muted = shouldMute;
      if (!shouldMute) {
        const targetVol = Math.max(0, Math.min(1, clip.volume));
        if (Math.abs(v.volume - targetVol) > 0.008) v.volume = targetVol;
      }

      if (v.readyState >= 1 && (forceSeek || Math.abs(v.currentTime - sourceTime) > 0.25)) {
        try {
          v.currentTime = sourceTime;
        } catch {
          // ignore
        }
      }
      if (v.paused) {
        v.play().catch(() => {
          v.muted = true;
          v.play().catch(() => {});
        });
      }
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
      const duckEnv = this.duckingGainCache.get(clip.id) ?? null;
      const gain = evaluateAudioClipGainAtTime(clip, this.currentTime, duckEnv, 20);

      const shouldMute = this.project.globalMuted || clip.muted || gain <= 0.001;
      if (el.muted !== shouldMute) el.muted = shouldMute;
      if (!shouldMute) {
        const targetVol = Math.max(0, Math.min(1, gain));
        if (Math.abs(el.volume - targetVol) > 0.008) {
          el.volume = targetVol;
        }
      }

      if (el.readyState >= 1 && (forceSeek || Math.abs(el.currentTime - sourceTime) > 0.25)) {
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
      !hit.clip.reversed &&
      !hit.clip.isFreezeFrame &&
      !hit.clip.speedRamp?.enabled &&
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
    this.syncOverlayVideosPlayback(false);
    this.syncExternalAudioClips(false);
    this.renderSceneAt(this.currentTime);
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
    this.renderSceneAt(timeSec);
  }

  private buildRenderParamsForClip(
    clip: TimelineClip,
    localTime: number,
    timeSec: number,
    videoEl: HTMLVideoElement | null,
  ): RenderFrameParams | null {
    if (!this.project) return null;

    let source: TexImageSource | null = null;
    let sourceWidth = 0;
    let sourceHeight = 0;

    if (clip.isFreezeFrame) {
      const img = this.getImageForMedia(clip.mediaId);
      if (!img) return null;
      source = img;
      sourceWidth = img.naturalWidth;
      sourceHeight = img.naturalHeight;
    } else if (videoEl && videoEl.readyState >= 2 && videoEl.videoWidth > 0) {
      source = videoEl;
      sourceWidth = videoEl.videoWidth;
      sourceHeight = videoEl.videoHeight;
    } else {
      return null;
    }

    const { adjustments, effectPreset, mask } = getEffectiveAdjustmentsAtTime(
      clip,
      this.project,
      timeSec,
    );
    const pose = computeClipAnimationPose(clip, localTime);
    const keyframe = evaluateClipKeyframes(clip.keyframes, localTime);
    const bgImg =
      this.project.canvasBackground?.mode === 'image'
        ? this.getImageForMedia(this.project.canvasBackground.imageMediaId)
        : null;

    return {
      source,
      sourceWidth,
      sourceHeight,
      adjustments,
      effectPreset,
      mask,
      showMaskOverlay: this.showMaskOverlay,
      canvasBackground: this.project.canvasBackground,
      bgImageSource: bgImg,
      bypassAdjustments: this.bypassAdjustments,
      rotation: clip.rotation,
      mirrorH: clip.mirrorH,
      mirrorV: clip.mirrorV,
      scaleMode: clip.scaleMode,
      crop: clip.crop,
      keyframe,
      pose,
      timeSec,
    };
  }

  private collectActiveOverlayParams(timeSec: number): RenderOverlayParams[] {
    if (!this.project) return [];
    const active = getActiveOverlaysAtTime(this.project.overlayClips, timeSec);
    const result: RenderOverlayParams[] = [];

    for (const { clip } of active) {
      if (clip.kind === 'image') {
        const img = this.getImageForMedia(clip.mediaId);
        if (!img) continue;
        result.push({
          source: img,
          sourceWidth: img.naturalWidth,
          sourceHeight: img.naturalHeight,
          x: clip.x,
          y: clip.y,
          scale: clip.scale,
          rotationDeg: clip.rotationDeg,
          opacity: clip.opacity,
          blendMode: clip.blendMode,
          mask: clip.mask,
        });
      } else {
        const entry = this.overlayVideos.get(clip.id);
        const v = entry?.el;
        if (!v || v.readyState < 2 || v.videoWidth === 0) continue;
        result.push({
          source: v,
          sourceWidth: v.videoWidth,
          sourceHeight: v.videoHeight,
          x: clip.x,
          y: clip.y,
          scale: clip.scale,
          rotationDeg: clip.rotationDeg,
          opacity: clip.opacity,
          blendMode: clip.blendMode,
          mask: clip.mask,
        });
      }
    }
    return result;
  }

  private renderSceneAt(timeSec: number) {
    if (!this.renderer || !this.project) return;
    const overlays = this.collectActiveOverlayParams(timeSec);

    // Check active GPU transition between clips
    const tr = findActiveTransitionAtTime(this.project.clips, timeSec);
    if (tr) {
      const activeVideo = this.getActiveVideo();
      const standbyVideo = this.getStandbyVideo();
      const activeIsOutgoing = this.currentClipId === tr.outgoingClip.id;
      const vidA = activeIsOutgoing ? activeVideo : standbyVideo;
      const vidB = activeIsOutgoing ? standbyVideo : activeVideo;

      // Ensure standby video has the partner clip loaded
      if (!tr.outgoingClip.isFreezeFrame && !activeIsOutgoing) {
        const slot = this.activeSlot === 'A' ? 'B' : 'A';
        this.ensureSlotMedia(slot, tr.outgoingClip.mediaId);
      }
      if (!tr.incomingClip.isFreezeFrame && activeIsOutgoing) {
        const slot = this.activeSlot === 'A' ? 'B' : 'A';
        this.ensureSlotMedia(slot, tr.incomingClip.mediaId);
      }

      const paramsA = this.buildRenderParamsForClip(
        tr.outgoingClip,
        tr.outgoingLocalTime,
        timeSec,
        vidA,
      );
      const paramsB = this.buildRenderParamsForClip(
        tr.incomingClip,
        tr.incomingLocalTime,
        timeSec,
        vidB,
      );

      if (paramsA && paramsB) {
        this.renderer.renderTransitionFrame(
          paramsA,
          paramsB,
          tr.transition.type,
          tr.progress,
          overlays,
        );
        this.renderTextOverlayAt(timeSec);
        return;
      }
    }

    const hit = findClipAtTime(this.project.clips, timeSec);
    if (!hit) {
      this.renderer.clearBlack();
      this.renderTextOverlayAt(timeSec);
      this.visualDirty = false;
      return;
    }

    // Smart frame deduplication during live playback:
    // If no time-varying animation/keyframe/effect/overlay is active and the video decoder has NOT produced
    // a new frame since the previous rAF (e.g. 30fps video on a 60Hz/120Hz display), skip redundant GPU upload!
    const activeVideo = this.getActiveVideo();
    const { adjustments, effectPreset } = getEffectiveAdjustmentsAtTime(
      hit.clip,
      this.project,
      timeSec,
    );
    const hasAnimatedVisual =
      overlays.length > 0 ||
      hit.clip.isFreezeFrame ||
      hit.clip.reversed ||
      (hit.clip.keyframes && hit.clip.keyframes.length > 1) ||
      hit.clip.animation.inType !== 'none' ||
      hit.clip.animation.outType !== 'none' ||
      adjustments.grain > 0 ||
      effectPreset === 'retro-vhs' ||
      effectPreset === 'rgb-glitch' ||
      effectPreset === 'noir-grain';

    if (this.isPlaying && !this.visualDirty && !hasAnimatedVisual) {
      const frameCounter =
        this.activeSlot === 'A' ? this.presentedFramesA : this.presentedFramesB;
      const frameToken = this.hasRvfc
        ? `${hit.clip.id}:${this.activeSlot}:${frameCounter}`
        : `${hit.clip.id}:${activeVideo.currentTime.toFixed(4)}`;
      if (frameToken === this.lastRenderedSig) {
        this.renderTextOverlayAt(timeSec);
        return;
      }
      this.lastRenderedSig = frameToken;
    } else {
      const frameCounter =
        this.activeSlot === 'A' ? this.presentedFramesA : this.presentedFramesB;
      this.lastRenderedSig = this.hasRvfc
        ? `${hit.clip.id}:${this.activeSlot}:${frameCounter}`
        : `${hit.clip.id}:${activeVideo.currentTime.toFixed(4)}`;
    }

    const params = this.buildRenderParamsForClip(
      hit.clip,
      hit.localTime,
      timeSec,
      activeVideo,
    );
    if (!params) return;

    this.renderer.renderFrame(params, overlays);
    this.visualDirty = false;
    this.renderTextOverlayAt(timeSec);
  }

  private clearOverlay() {
    if (!this.overlayCanvas) return;
    const ctx = this.overlayCtx ?? this.overlayCanvas.getContext('2d');
    if (ctx && this.overlayHasContent) {
      ctx.clearRect(0, 0, this.overlayCanvas.width, this.overlayCanvas.height);
      this.overlayHasContent = false;
      this.lastTextSig = '';
    }
  }

  private renderTextOverlayAt(timeSec: number) {
    if (!this.overlayCanvas || !this.project) return;
    const clips = this.project.textClips;
    if (!clips || clips.length === 0) {
      if (this.overlayHasContent) this.clearOverlay();
      return;
    }

    // Check which text clips are visible at timeSec (avoid 2D canvas clear/draw when none active or static!)
    let activeSig = '';
    let hasFadeMotion = false;
    let activeCount = 0;
    for (let i = 0; i < clips.length; i++) {
      const t = clips[i];
      if (timeSec >= t.timelineStart && timeSec <= t.timelineStart + t.duration) {
        activeCount++;
        const local = timeSec - t.timelineStart;
        const rem = t.duration - local;
        if ((t.fadeIn > 0.02 && local < t.fadeIn) || (t.fadeOut > 0.02 && rem < t.fadeOut)) {
          hasFadeMotion = true;
        }
        activeSig += `${t.id}:${t.text}:${t.x}:${t.y}:${t.fontSize}:${t.stylePreset}|`;
      }
    }

    if (activeCount === 0) {
      if (this.overlayHasContent) this.clearOverlay();
      return;
    }

    if (!hasFadeMotion && activeSig === this.lastTextSig && this.overlayHasContent) {
      return;
    }

    const ctx = this.overlayCtx ?? this.overlayCanvas.getContext('2d');
    if (!ctx) return;
    this.overlayCtx = ctx;
    ctx.clearRect(0, 0, this.overlayCanvas.width, this.overlayCanvas.height);
    drawTextOverlays(
      ctx,
      this.overlayCanvas.width,
      this.overlayCanvas.height,
      clips,
      timeSec,
    );
    this.overlayHasContent = true;
    this.lastTextSig = hasFadeMotion ? '' : activeSig;
  }

  /**
   * Captures the exact raw video frame at the current playhead as a JPEG Blob (for Freeze Frame / Congelar Quadro).
   */
  public async captureRawFrameBlob(): Promise<{ blob: Blob; width: number; height: number } | null> {
    const video = this.getActiveVideo();
    if (!video || video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
      return null;
    }
    const w = video.videoWidth;
    const h = video.videoHeight;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, w, h);

    const blob = await new Promise<Blob | null>((resolve) =>
      c.toBlob((b) => resolve(b), 'image/jpeg', 0.92),
    );
    if (!blob) return null;
    return { blob, width: w, height: h };
  }

  public captureThumbnailDataUrl(): string | undefined {
    const rendererAny = this.renderer as unknown as { canvas?: HTMLCanvasElement } | null;
    const canvas = rendererAny?.canvas;
    if (!canvas || canvas.width === 0 || canvas.height === 0) return undefined;
    try {
      // Because live preview uses preserveDrawingBuffer: false for max fluidity,
      // draw the current frame synchronously right before reading the canvas!
      this.visualDirty = true;
      this.renderSceneAt(this.currentTime);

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
    this.stopLiveVarispeedAudio();
    if (this.liveAudioCtx) {
      this.liveAudioCtx.close().catch(() => {});
      this.liveAudioCtx = null;
    }
    this.decodedVideoAudio.clear();
    this.decodingVideoAudio.clear();
    this.varispeedBufferCache.clear();
    this.videoA.src = '';
    this.videoB.src = '';
    for (const entry of this.audioElements.values()) {
      entry.el.src = '';
      entry.el.remove();
    }
    for (const entry of this.overlayVideos.values()) {
      entry.el.src = '';
      entry.el.remove();
    }
    this.audioElements.clear();
    this.overlayVideos.clear();
    this.imageCache.clear();
    this.domHost.remove();
    this.listeners.clear();
  }
}
