import { Muxer } from 'mp4-muxer';
import type {
  AspectRatioOption,
  ExportBitratePreset,
  ExportResolution,
  ExportSettings,
  MediaAsset,
  Project,
  TimelineClip,
} from '../../types/editor';
import {
  analyzeProjectVideoSpeechEnvelope,
  computeDuckingGainEnvelope,
  evaluateAudioClipGainAtTime,
} from '../audio/audioDucking';
import {
  extractAudioRangeAsAdts,
  parseMp4AudioTrackFromBlob,
  type Mp4AudioTrackInfo,
} from '../audio/mp4AudioExtractor';
import { buildVarispeedAudioBuffer } from '../audio/varispeedResampler';
import {
  computeClipAnimationPose,
  evaluateClipKeyframes,
  findActiveTransitionAtTime,
  findClipAtTime,
  getActiveOverlaysAtTime,
  getAudioClipDuration,
  getClipDuration,
  getEffectiveAdjustmentsAtTime,
  getTotalProjectDuration,
} from '../math/timelineOps';
import { drawTextOverlays } from '../render/textOverlayRenderer';
import {
  VideoRenderer,
  type RenderFrameParams,
  type RenderOverlayParams,
} from '../webgl/VideoRenderer';
import { createMp4ExportSink } from './opfsExportSink';

export interface ExportProgress {
  percent: number;
  currentFrame: number;
  totalFrames: number;
  fpsSpeed: number;
  stage: 'preparing' | 'rendering' | 'audio' | 'finalizing';
}

export interface ExportResult {
  blob: Blob;
  mimeType: string;
  extension: 'mp4' | 'webm';
  width: number;
  height: number;
  fps: number;
  bitrateMbps: number;
  usedFallback: boolean;
  cleanup?: () => void;
}

const SHORT_EDGE_MAP: Record<ExportResolution, number> = {
  '480p': 480,
  '720p': 720,
  '1080p': 1080,
};

function makeEven(n: number): number {
  const rounded = Math.round(n);
  return rounded % 2 === 0 ? Math.max(2, rounded) : Math.max(2, rounded - 1);
}

export function resolveAspectNumber(
  aspectRatio: AspectRatioOption,
  project: Project,
  mediaMap: Record<string, MediaAsset>,
): number {
  switch (aspectRatio) {
    case '9:16':
      return 9 / 16;
    case '16:9':
      return 16 / 9;
    case '1:1':
      return 1;
    case '4:5':
      return 4 / 5;
    case '4:3':
      return 4 / 3;
    case 'original': {
      const firstClip = project.clips[0];
      const asset = firstClip ? mediaMap[firstClip.mediaId] : undefined;
      if (asset && asset.width > 0 && asset.height > 0) {
        const swapped = firstClip.rotation === 90 || firstClip.rotation === 270;
        return swapped ? asset.height / asset.width : asset.width / asset.height;
      }
      return 9 / 16;
    }
  }
}

export function computeExportDimensions(
  aspect: number,
  resolution: ExportResolution,
): { width: number; height: number } {
  const shortEdge = SHORT_EDGE_MAP[resolution];
  if (aspect >= 1) {
    return {
      width: makeEven(shortEdge * aspect),
      height: makeEven(shortEdge),
    };
  }
  return {
    width: makeEven(shortEdge),
    height: makeEven(shortEdge / aspect),
  };
}

export function getBitrateBps(settings: ExportSettings): number {
  const resScale =
    settings.resolution === '1080p' ? 1 : settings.resolution === '720p' ? 0.55 : 0.3;
  const fpsScale = settings.fps >= 50 ? 1 : 0.72;

  const base1080p60Mbps: Record<Exclude<ExportBitratePreset, 'custom'>, number> = {
    low: 12,
    recommended: 20,
    high: 32,
    ultra: 50,
  };

  if (settings.bitratePreset === 'custom') {
    return Math.round(Math.max(4, Math.min(60, settings.customBitrateMbps)) * 1_000_000);
  }

  const mbps = Math.max(2, base1080p60Mbps[settings.bitratePreset] * resScale * fpsScale);
  return Math.round(mbps * 1_000_000);
}

export function estimateExportSizeMB(durationSec: number, settings: ExportSettings): number {
  if (durationSec <= 0) return 0;
  const videoBps = getBitrateBps(settings);
  const audioBps = 192_000;
  return Number((((videoBps + audioBps) * durationSec) / 8 / (1024 * 1024)).toFixed(1));
}

function seekVideoExact(video: HTMLVideoElement, timeSec: number): Promise<void> {
  return new Promise((resolve) => {
    const target = timeSec === 0 && video.readyState < 2 ? 0.001 : timeSec;
    if (video.readyState >= 2 && Math.abs(video.currentTime - target) < 0.002) {
      resolve();
      return;
    }
    const done = () => {
      video.removeEventListener('seeked', done);
      clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(done, 1200);
    video.addEventListener('seeked', done, { once: true });
    try {
      video.currentTime = target;
    } catch {
      done();
    }
  });
}

function createExportDecoderVideo(): HTMLVideoElement {
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.setAttribute('playsinline', 'true');
  v.setAttribute('webkit-playsinline', 'true');
  v.preload = 'auto';
  Object.assign(v.style, {
    position: 'fixed',
    left: '4px',
    top: '4px',
    width: '16px',
    height: '16px',
    opacity: '0.02',
    pointerEvents: 'none',
    zIndex: '0',
  });
  document.body.appendChild(v);
  return v;
}

async function ensureDecoderVideoLoaded(
  video: HTMLVideoElement,
  loadedRef: { current: string | null },
  asset: MediaAsset,
) {
  if (loadedRef.current === asset.id) return;
  if (asset.objectUrl.startsWith('http')) {
    video.crossOrigin = 'anonymous';
  } else {
    video.removeAttribute('crossorigin');
  }
  video.src = asset.objectUrl;
  await new Promise<void>((resolve) => {
    const ok = () => {
      video.removeEventListener('loadedmetadata', ok);
      resolve();
    };
    if (video.readyState >= 1) {
      resolve();
      return;
    }
    video.addEventListener('loadedmetadata', ok, { once: true });
    video.load();
  });
  loadedRef.current = asset.id;
}

async function loadImageAsset(asset: MediaAsset | undefined): Promise<HTMLImageElement | null> {
  if (!asset) return null;
  return await new Promise<HTMLImageElement | null>((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = asset.objectUrl;
  });
}

async function selectSupportedVideoConfig(
  width: number,
  height: number,
  fps: number,
  bitrate: number,
): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === 'undefined') return null;
  const codecs = [
    'avc1.640032',
    'avc1.64002a',
    'avc1.4d002a',
    'avc1.42002a',
    'avc1.640028',
  ];
  const hwModes: HardwareAcceleration[] = ['prefer-hardware', 'no-preference'];
  // Prefer `latencyMode: 'realtime'` first so Apple VideoToolbox disables B-frame reordering
  // (guarantees strictly monotonic PTS === DTS so mp4-muxer never throws on out-of-order frames!)
  const latencyModes: (LatencyMode | undefined)[] = ['realtime', undefined];

  for (const latencyMode of latencyModes) {
    for (const hardwareAcceleration of hwModes) {
      for (const codec of codecs) {
        const cfg: VideoEncoderConfig = {
          codec,
          width,
          height,
          bitrate,
          framerate: fps,
          hardwareAcceleration,
          ...(latencyMode ? { latencyMode } : {}),
          avc: { format: 'avc' },
        };
        try {
          const res = await VideoEncoder.isConfigSupported(cfg);
          if (res.supported) return { ...(res.config || cfg), avc: { format: 'avc' } };
        } catch {
          // try next
        }
      }
    }
  }
  return null;
}

const VALID_COLOR_PRIMARIES = new Set(['bt709', 'bt470bg', 'smpte170m']);
const VALID_COLOR_TRANSFERS = new Set(['bt709', 'smpte170m', 'iec61966-2-1']);
const VALID_COLOR_MATRICES = new Set(['rgb', 'bt709', 'bt470bg', 'smpte170m']);

/**
 * Sanitizes WebCodecs chunk metadata before handing it to mp4-muxer:
 * - Prevents Safari's later chunks (which may carry `{ description: undefined }`) from clobbering
 *   the valid `avcC` / `esds` description via `Object.assign` inside mp4-muxer (which causes `finalize()` to throw!).
 * - Strips unsupported `colorSpace` enum strings so `colr` box serialization never writes `undefined`.
 */
export function sanitizeVideoChunkMeta(
  meta: EncodedVideoChunkMetadata | undefined,
  savedDescRef: { current: Uint8Array | null },
): EncodedVideoChunkMetadata | undefined {
  if (!meta?.decoderConfig) return undefined;
  const dc = meta.decoderConfig;
  let desc: Uint8Array | undefined;
  if (dc.description) {
    const raw = ArrayBuffer.isView(dc.description)
      ? new Uint8Array(dc.description.buffer, dc.description.byteOffset, dc.description.byteLength)
      : new Uint8Array(dc.description);
    if (raw.byteLength > 0) {
      const cloned = new Uint8Array(raw.byteLength);
      cloned.set(raw);
      savedDescRef.current = cloned;
      desc = cloned;
    }
  } else if (savedDescRef.current) {
    desc = savedDescRef.current;
  }

  let safeColorSpace: VideoColorSpaceInit | undefined;
  if (
    dc.colorSpace &&
    dc.colorSpace.primaries &&
    dc.colorSpace.transfer &&
    dc.colorSpace.matrix &&
    VALID_COLOR_PRIMARIES.has(dc.colorSpace.primaries) &&
    VALID_COLOR_TRANSFERS.has(dc.colorSpace.transfer) &&
    VALID_COLOR_MATRICES.has(dc.colorSpace.matrix)
  ) {
    safeColorSpace = {
      primaries: dc.colorSpace.primaries,
      transfer: dc.colorSpace.transfer,
      matrix: dc.colorSpace.matrix,
      fullRange: Boolean(dc.colorSpace.fullRange),
    };
  }

  if (!desc) return undefined;
  return {
    decoderConfig: {
      codec: dc.codec,
      description: desc,
      ...(safeColorSpace ? { colorSpace: safeColorSpace } : {}),
    },
  };
}

async function selectSupportedAudioConfig(): Promise<{
  muxerCodec: 'aac' | 'opus';
  encoderConfig: AudioEncoderConfig;
} | null> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') return null;

  const candidates: { muxerCodec: 'aac' | 'opus'; encoderConfig: AudioEncoderConfig }[] = [
    {
      muxerCodec: 'aac',
      encoderConfig: {
        codec: 'mp4a.40.2',
        sampleRate: 48000,
        numberOfChannels: 2,
        bitrate: 192_000,
      },
    },
    {
      muxerCodec: 'opus',
      encoderConfig: {
        codec: 'opus',
        sampleRate: 48000,
        numberOfChannels: 2,
        bitrate: 160_000,
      },
    },
  ];

  for (const c of candidates) {
    try {
      const res = await AudioEncoder.isConfigSupported(c.encoderConfig);
      if (res.supported) {
        return { muxerCodec: c.muxerCodec, encoderConfig: res.config || c.encoderConfig };
      }
    } catch {
      // try next
    }
  }
  return null;
}

const MAX_DIRECT_AUDIO_ARRAYBUFFER_BYTES = 60 * 1024 * 1024;

async function renderMixedAudioBuffer(
  project: Project,
  mediaMap: Record<string, MediaAsset>,
  totalDuration: number,
  signal?: AbortSignal,
): Promise<AudioBuffer | null> {
  if (project.globalMuted) return null;
  const hasVideoAudio = project.clips.some((c) => !c.muted && !c.isFreezeFrame && c.volume > 0.001);
  const hasExternalAudio = (project.audioClips || []).some((c) => !c.muted && c.volume > 0.001);
  if (!hasVideoAudio && !hasExternalAudio) return null;

  const sampleRate = 48000;
  const totalSamples = Math.max(1, Math.ceil(totalDuration * sampleRate));
  const OfflineCtx =
    window.OfflineAudioContext ||
    (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext })
      .webkitOfflineAudioContext;
  if (!OfflineCtx) return null;

  const offlineCtx = new OfflineCtx(2, totalSamples, sampleRate);
  const decodedCache = new Map<string, AudioBuffer | null>();
  const mp4TrackCache = new Map<string, Mp4AudioTrackInfo | null>();

  const decodeSmallAsset = async (asset: MediaAsset): Promise<AudioBuffer | null> => {
    let decoded = decodedCache.get(asset.id);
    if (decoded === undefined) {
      if (asset.sizeBytes > MAX_DIRECT_AUDIO_ARRAYBUFFER_BYTES) {
        decoded = null;
      } else {
        try {
          const arrBuf = await asset.blob.arrayBuffer();
          decoded = await offlineCtx.decodeAudioData(arrBuf);
        } catch {
          decoded = null;
        }
      }
      decodedCache.set(asset.id, decoded);
    }
    return decoded;
  };

  /**
   * Decodes ONLY the `[trimStart, trimEnd]` audio window for huge (>60 MB, multi-GB 4K60 iPhone .MOV/.MP4)
   * videos via zero-RAM `blob.slice()` MP4/MOV demuxing so iOS Safari NEVER hits a Jetsam OOM crash!
   */
  const decodeClipAudioRangeSafe = async (
    asset: MediaAsset,
    trimStart: number,
    trimEnd: number,
  ): Promise<{ buffer: AudioBuffer; bufferOffsetSec: number } | null> => {
    if (asset.sizeBytes <= MAX_DIRECT_AUDIO_ARRAYBUFFER_BYTES) {
      const full = await decodeSmallAsset(asset);
      return full ? { buffer: full, bufferOffsetSec: 0 } : null;
    }

    let track = mp4TrackCache.get(asset.id);
    if (track === undefined) {
      track = await parseMp4AudioTrackFromBlob(asset.blob);
      mp4TrackCache.set(asset.id, track);
    }
    if (!track) return null;

    try {
      const extracted = await extractAudioRangeAsAdts(asset.blob, track, trimStart, trimEnd);
      if (!extracted) return null;
      const decoded = await offlineCtx.decodeAudioData(extracted.adtsBuffer);
      return { buffer: decoded, bufferOffsetSec: extracted.actualStartSec };
    } catch {
      return null;
    }
  };

  let scheduledAny = false;

  // 1. Video clip audio tracks with true CapCut varispeed pitch shift (constant speed, speed ramp pitch curve, and reverse!)
  for (const clip of project.clips) {
    if (signal?.aborted) {
      throw new DOMException('Exportação cancelada pelo usuário.', 'AbortError');
    }
    if (clip.muted || clip.isFreezeFrame || clip.volume <= 0.001) continue;
    const asset = mediaMap[clip.mediaId];
    if (!asset || asset.kind === 'image') continue;
    const rangeDecoded = await decodeClipAudioRangeSafe(asset, clip.trimStart, clip.trimEnd);
    if (!rangeDecoded) continue;

    const decoded = rangeDecoded.buffer;
    const relTrimStart = Math.max(0, clip.trimStart - rangeDecoded.bufferOffsetSec);
    const relTrimEnd = Math.min(
      decoded.duration,
      Math.max(relTrimStart + 0.01, clip.trimEnd - rangeDecoded.bufferOffsetSec),
    );
    if (relTrimEnd <= relTrimStart + 0.005) continue;

    const src = offlineCtx.createBufferSource();
    const clipDur = getClipDuration(clip);

    const needsVarispeedResample =
      clip.reversed ||
      Boolean(clip.speedRamp?.enabled) ||
      Math.abs((clip.speed || 1) - 1) > 0.001;

    const gainNode = offlineCtx.createGain();
    const baseGain = Math.max(0, Math.min(2, clip.volume));
    gainNode.gain.setValueAtTime(baseGain, clip.timelineStart);

    if (clip.animation.inType === 'fade' && clip.animation.inDuration > 0.02) {
      const fadeInEnd = clip.timelineStart + Math.min(clipDur, clip.animation.inDuration);
      gainNode.gain.setValueAtTime(0.0001, clip.timelineStart);
      gainNode.gain.linearRampToValueAtTime(baseGain, fadeInEnd);
    }
    if (clip.animation.outType === 'fade' && clip.animation.outDuration > 0.02) {
      const fadeOutStart = Math.max(
        clip.timelineStart,
        clip.timelineStart + clipDur - Math.min(clipDur, clip.animation.outDuration),
      );
      gainNode.gain.setValueAtTime(baseGain, fadeOutStart);
      gainNode.gain.linearRampToValueAtTime(0.0001, clip.timelineStart + clipDur);
    }

    src.connect(gainNode);
    gainNode.connect(offlineCtx.destination);

    if (needsVarispeedResample) {
      // Sample-accurate cubic varispeed buffer: exact pitch curve on speed ramps, slow=grave, fast=agudo, + reverse!
      const resampled = buildVarispeedAudioBuffer(
        offlineCtx,
        decoded,
        relTrimStart,
        relTrimEnd,
        clip.speed || 1,
        clip.speedRamp,
        clip.reversed,
      );
      src.buffer = resampled;
      src.playbackRate.value = 1.0;
      src.start(clip.timelineStart, 0, resampled.duration);
    } else {
      src.buffer = decoded;
      src.playbackRate.value = 1.0;
      src.start(clip.timelineStart, relTrimStart, Math.max(0.01, relTrimEnd - relTrimStart));
    }
    scheduledAny = true;
  }

  // 2. External Audio Tracks with Auto-Ducking & Volume Keyframes!
  const anyDucking = (project.audioClips || []).some((a) => a.ducking?.enabled);
  const speechEnv = anyDucking
    ? await analyzeProjectVideoSpeechEnvelope(project, mediaMap)
    : null;

  for (const aClip of project.audioClips || []) {
    if (signal?.aborted) {
      throw new DOMException('Exportação cancelada pelo usuário.', 'AbortError');
    }
    if (aClip.muted || aClip.volume <= 0.001) continue;
    const asset = mediaMap[aClip.mediaId];
    if (!asset) continue;
    const rangeDecoded = await decodeClipAudioRangeSafe(asset, aClip.trimStart, aClip.trimEnd);
    if (!rangeDecoded) continue;

    const decoded = rangeDecoded.buffer;
    const relTrimStart = Math.max(0, aClip.trimStart - rangeDecoded.bufferOffsetSec);
    const src = offlineCtx.createBufferSource();
    src.buffer = decoded;

    const gainNode = offlineCtx.createGain();
    const dur = Math.min(getAudioClipDuration(aClip), Math.max(0.01, decoded.duration - relTrimStart));
    const duckEnv = aClip.ducking?.enabled
      ? computeDuckingGainEnvelope(
          speechEnv,
          aClip.ducking.reductionPct,
          aClip.ducking.threshold,
          aClip.ducking.attackSec,
          aClip.ducking.releaseSec,
        )
      : null;

    // Schedule gain curve at 20Hz resolution (handles fades + volume keyframes + auto-ducking smoothly!)
    const stepSec = 0.05;
    const steps = Math.max(2, Math.ceil(dur / stepSec));
    for (let s = 0; s <= steps; s++) {
      const local = Math.min(dur, s * stepSec);
      const tGlobal = aClip.timelineStart + local;
      const g = Math.max(0.0001, evaluateAudioClipGainAtTime(aClip, tGlobal, duckEnv, 20));
      if (s === 0) gainNode.gain.setValueAtTime(g, tGlobal);
      else gainNode.gain.linearRampToValueAtTime(g, tGlobal);
    }

    src.connect(gainNode);
    gainNode.connect(offlineCtx.destination);
    src.start(aClip.timelineStart, relTrimStart, dur);
    scheduledAny = true;
  }

  decodedCache.clear();
  mp4TrackCache.clear();
  if (!scheduledAny) return null;
  return await offlineCtx.startRendering();
}

export async function exportProjectVideo(
  project: Project,
  mediaMap: Record<string, MediaAsset>,
  onProgress: (p: ExportProgress) => void,
  signal?: AbortSignal,
): Promise<ExportResult> {
  const totalDuration = getTotalProjectDuration(project);
  if (totalDuration <= 0 || project.clips.length === 0) {
    throw new Error('Adicione pelo menos um vídeo ao projeto antes de exportar.');
  }

  const aspect = resolveAspectNumber(project.aspectRatio, project, mediaMap);
  const { width, height } = computeExportDimensions(aspect, project.exportSettings.resolution);
  const fps = project.exportSettings.fps;
  const bitrate = getBitrateBps(project.exportSettings);
  const bitrateMbps = Number((bitrate / 1_000_000).toFixed(1));
  const totalFrames = Math.max(1, Math.ceil(totalDuration * fps));

  onProgress({
    percent: 0,
    currentFrame: 0,
    totalFrames,
    fpsSpeed: 0,
    stage: 'preparing',
  });

  const videoConfig = await selectSupportedVideoConfig(width, height, fps, bitrate);

  if (videoConfig) {
    return await exportWithWebCodecs({
      project,
      mediaMap,
      totalDuration,
      width,
      height,
      fps,
      bitrateMbps,
      totalFrames,
      videoConfig,
      onProgress,
      signal,
    });
  }

  return await exportWithMediaRecorder({
    project,
    mediaMap,
    totalDuration,
    width,
    height,
    fps,
    bitrate,
    bitrateMbps,
    totalFrames,
    onProgress,
    signal,
  });
}

interface ExportSceneResources {
  decoderA: HTMLVideoElement;
  loadedA: { current: string | null };
  decoderB: HTMLVideoElement | null;
  loadedB: { current: string | null };
  overlayDecoder: HTMLVideoElement | null;
  loadedOverlay: { current: string | null };
  imageCache: Map<string, HTMLImageElement | null>;
}

async function resolveClipParamsForExport(
  project: Project,
  mediaMap: Record<string, MediaAsset>,
  res: ExportSceneResources,
  clip: TimelineClip,
  localTime: number,
  sourceTime: number,
  t: number,
  useSlotB: boolean,
): Promise<RenderFrameParams | null> {
  const asset = mediaMap[clip.mediaId];
  if (!asset) return null;

  let source: TexImageSource;
  let sourceWidth: number;
  let sourceHeight: number;

  if (clip.isFreezeFrame || asset.kind === 'image') {
    let img = res.imageCache.get(asset.id);
    if (img === undefined) {
      img = await loadImageAsset(asset);
      res.imageCache.set(asset.id, img);
    }
    if (!img) return null;
    source = img;
    sourceWidth = img.naturalWidth;
    sourceHeight = img.naturalHeight;
  } else {
    let vid: HTMLVideoElement;
    let loadedRef: { current: string | null };
    if (useSlotB) {
      if (!res.decoderB) res.decoderB = createExportDecoderVideo();
      vid = res.decoderB;
      loadedRef = res.loadedB;
    } else {
      vid = res.decoderA;
      loadedRef = res.loadedA;
    }
    await ensureDecoderVideoLoaded(vid, loadedRef, asset);
    await seekVideoExact(vid, sourceTime);
    source = vid;
    sourceWidth = vid.videoWidth || asset.width;
    sourceHeight = vid.videoHeight || asset.height;
  }

  const { adjustments, effectPreset, mask } = getEffectiveAdjustmentsAtTime(clip, project, t);
  const pose = computeClipAnimationPose(clip, localTime);
  const keyframe = evaluateClipKeyframes(clip.keyframes, localTime);

  let bgImg: HTMLImageElement | null = null;
  if (project.canvasBackground?.mode === 'image' && project.canvasBackground.imageMediaId) {
    const bgId = project.canvasBackground.imageMediaId;
    const cached = res.imageCache.get(bgId);
    if (cached === undefined) {
      bgImg = await loadImageAsset(mediaMap[bgId]);
      res.imageCache.set(bgId, bgImg);
    } else {
      bgImg = cached;
    }
  }

  return {
    source,
    sourceWidth,
    sourceHeight,
    adjustments,
    effectPreset,
    mask,
    canvasBackground: project.canvasBackground,
    bgImageSource: bgImg,
    bypassAdjustments: false,
    rotation: clip.rotation,
    mirrorH: clip.mirrorH,
    mirrorV: clip.mirrorV,
    scaleMode: clip.scaleMode,
    crop: clip.crop,
    keyframe,
    pose,
    timeSec: t,
  };
}

async function resolveOverlaysForExport(
  project: Project,
  mediaMap: Record<string, MediaAsset>,
  res: ExportSceneResources,
  t: number,
): Promise<RenderOverlayParams[]> {
  const active = getActiveOverlaysAtTime(project.overlayClips, t);
  const list: RenderOverlayParams[] = [];

  for (const { clip, sourceTime } of active) {
    const asset = mediaMap[clip.mediaId];
    if (!asset) continue;

    if (clip.kind === 'image') {
      let img = res.imageCache.get(asset.id);
      if (img === undefined) {
        img = await loadImageAsset(asset);
        res.imageCache.set(asset.id, img);
      }
      if (!img) continue;
      list.push({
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
      if (!res.overlayDecoder) res.overlayDecoder = createExportDecoderVideo();
      await ensureDecoderVideoLoaded(res.overlayDecoder, res.loadedOverlay, asset);
      await seekVideoExact(res.overlayDecoder, sourceTime);
      list.push({
        source: res.overlayDecoder,
        sourceWidth: res.overlayDecoder.videoWidth || asset.width,
        sourceHeight: res.overlayDecoder.videoHeight || asset.height,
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
  return list;
}

async function renderExportFrameToComposite(
  project: Project,
  mediaMap: Record<string, MediaAsset>,
  res: ExportSceneResources,
  renderer: VideoRenderer,
  webglCanvas: HTMLCanvasElement,
  compositeCtx: CanvasRenderingContext2D | null,
  width: number,
  height: number,
  t: number,
) {
  const overlays = await resolveOverlaysForExport(project, mediaMap, res, t);
  const tr = findActiveTransitionAtTime(project.clips, t);

  if (tr) {
    const paramsA = await resolveClipParamsForExport(
      project,
      mediaMap,
      res,
      tr.outgoingClip,
      tr.outgoingLocalTime,
      tr.outgoingSourceTime,
      t,
      false,
    );
    const paramsB = await resolveClipParamsForExport(
      project,
      mediaMap,
      res,
      tr.incomingClip,
      tr.incomingLocalTime,
      tr.incomingSourceTime,
      t,
      true,
    );
    if (paramsA && paramsB) {
      renderer.renderTransitionFrame(paramsA, paramsB, tr.transition.type, tr.progress, overlays);
    } else if (paramsA) {
      renderer.renderFrame(paramsA, overlays);
    } else {
      renderer.clearBlack();
    }
  } else {
    const hit = findClipAtTime(project.clips, t);
    if (hit) {
      const params = await resolveClipParamsForExport(
        project,
        mediaMap,
        res,
        hit.clip,
        hit.localTime,
        hit.sourceTime,
        t,
        false,
      );
      if (params) renderer.renderFrame(params, overlays);
      else renderer.clearBlack();
    } else {
      renderer.clearBlack();
    }
  }

  if (compositeCtx) {
    compositeCtx.drawImage(webglCanvas, 0, 0, width, height);
    drawTextOverlays(compositeCtx, width, height, project.textClips, t);
  }
}

async function exportWithWebCodecs(opts: {
  project: Project;
  mediaMap: Record<string, MediaAsset>;
  totalDuration: number;
  width: number;
  height: number;
  fps: number;
  bitrateMbps: number;
  totalFrames: number;
  videoConfig: VideoEncoderConfig;
  onProgress: (p: ExportProgress) => void;
  signal?: AbortSignal;
}): Promise<ExportResult> {
  const {
    project,
    mediaMap,
    totalDuration,
    width,
    height,
    fps,
    bitrateMbps,
    totalFrames,
    videoConfig,
    onProgress,
    signal,
  } = opts;

  onProgress({
    percent: 2,
    currentFrame: 0,
    totalFrames,
    fpsSpeed: 0,
    stage: 'audio',
  });
  let audioBuffer = await renderMixedAudioBuffer(project, mediaMap, totalDuration, signal);
  const audioSupport = audioBuffer ? await selectSupportedAudioConfig() : null;

  // Phase 1: Encode audio FIRST into compact compressed AAC chunks (~1.4 MB/min),
  // then close AudioEncoder & release raw Float32 PCM BEFORE allocating GPU/Muxer resources!
  // Also guarantees we only declare an MP4 audio track if AudioEncoder actually produced valid chunks.
  interface EncodedAudioPacket {
    data: Uint8Array;
    type: 'key' | 'delta';
    timestamp: number;
    duration: number;
    description?: Uint8Array;
  }
  const encodedAudioPackets: EncodedAudioPacket[] = [];
  if (audioSupport && audioBuffer) {
    let audioEncErr: Error | null = null;
    let lastAudioTs = -1;
    const audioEncoder = new AudioEncoder({
      output: (chunk, meta) => {
        try {
          const buf = new Uint8Array(chunk.byteLength);
          chunk.copyTo(buf);
          let desc: Uint8Array | undefined;
          if (meta?.decoderConfig?.description) {
            const raw = meta.decoderConfig.description;
            const u8 = ArrayBuffer.isView(raw)
              ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
              : new Uint8Array(raw);
            if (u8.byteLength > 0) {
              desc = new Uint8Array(u8.byteLength);
              desc.set(u8);
            }
          }
          const rawTs = Math.max(0, Math.round(chunk.timestamp));
          const safeTs = lastAudioTs >= 0 ? Math.max(lastAudioTs + 1, rawTs) : rawTs;
          lastAudioTs = safeTs;
          encodedAudioPackets.push({
            data: buf,
            type: chunk.type,
            timestamp: safeTs,
            duration: Math.max(1, Math.round(chunk.duration ?? (1024 / 48000) * 1_000_000)),
            description: desc,
          });
        } catch (err) {
          audioEncErr = err instanceof Error ? err : new Error(String(err));
        }
      },
      error: (err) => {
        audioEncErr = err instanceof Error ? err : new Error(String(err));
      },
    });

    try {
      audioEncoder.configure(audioSupport.encoderConfig);
      const ch0 = audioBuffer.getChannelData(0);
      const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : ch0;
      const chunkFrames = 4096;
      const totalSamples = audioBuffer.length;

      for (let offset = 0; offset < totalSamples; offset += chunkFrames) {
        if (signal?.aborted) {
          throw new DOMException('Exportação cancelada pelo usuário.', 'AbortError');
        }
        if (audioEncErr) break;
        while (audioEncoder.encodeQueueSize > 4) {
          await new Promise((r) => setTimeout(r, 4));
          if (signal?.aborted) {
            throw new DOMException('Exportação cancelada pelo usuário.', 'AbortError');
          }
        }
        const count = Math.min(chunkFrames, totalSamples - offset);
        const planar = new Float32Array(count * 2);
        planar.set(ch0.subarray(offset, offset + count), 0);
        planar.set(ch1.subarray(offset, offset + count), count);

        const audioData = new AudioData({
          format: 'f32-planar',
          sampleRate: 48000,
          numberOfFrames: count,
          numberOfChannels: 2,
          timestamp: Math.round((offset / 48000) * 1_000_000),
          data: planar,
        });
        audioEncoder.encode(audioData);
        audioData.close();
      }
      if (!audioEncErr) {
        await audioEncoder.flush();
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      // Non-fatal audio encode quirk on exotic mobile hardware: discard partial audio packets rather than failing video export
      encodedAudioPackets.length = 0;
    } finally {
      try {
        if (audioEncoder.state !== 'closed') audioEncoder.close();
      } catch {
        // ignore
      }
      // Immediately release raw Float32 PCM audio buffer before allocating GPU video resources!
      audioBuffer = null;
    }
    if (audioEncErr) {
      encodedAudioPackets.length = 0;
    }
  }

  const hasValidAudio = Boolean(audioSupport && encodedAudioPackets.length > 0);
  // Stream MP4 directly to OPFS flash storage (or zero-doubling ChunkedBlob fallback) with fastStart: false
  // -> COMPLETELY eliminates ArrayBufferTarget's 3x-4x RAM spike at 98% finalize() on iPhone!
  const sink = await createMp4ExportSink();

  const muxer = new Muxer({
    target: sink.target,
    video: { codec: 'avc', width, height },
    ...(hasValidAudio && audioSupport
      ? {
          audio: {
            codec: audioSupport.muxerCodec,
            numberOfChannels: 2,
            sampleRate: 48000,
          },
        }
      : {}),
    fastStart: false,
    firstTimestampBehavior: 'offset',
  });

  // Pipe compressed audio packets directly to disk sink & immediately release them from RAM
  if (hasValidAudio && audioSupport) {
    let savedAudioDesc: Uint8Array | undefined;
    for (let i = 0; i < encodedAudioPackets.length; i++) {
      const pkt = encodedAudioPackets[i];
      if (pkt.description) savedAudioDesc = pkt.description;
      const meta: EncodedAudioChunkMetadata | undefined =
        i === 0 && savedAudioDesc
          ? {
              decoderConfig: {
                codec: audioSupport.encoderConfig.codec,
                sampleRate: 48000,
                numberOfChannels: 2,
                description: savedAudioDesc,
              },
            }
          : undefined;
      muxer.addAudioChunkRaw(pkt.data, pkt.type, pkt.timestamp, pkt.duration, meta);
    }
    encodedAudioPackets.length = 0;
    await sink.waitForBackpressure();
  }

  let encoderError: Error | null = null;
  const savedVideoDesc = { current: null as Uint8Array | null };
  let lastVideoTs = -1;
  const frameDurationUs = Math.round(1_000_000 / fps);

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => {
      try {
        const rawTs = Math.max(0, Math.round(chunk.timestamp));
        const safeTs = lastVideoTs >= 0 ? Math.max(lastVideoTs + 1, rawTs) : rawTs;
        lastVideoTs = safeTs;
        const safeMeta = sanitizeVideoChunkMeta(meta, savedVideoDesc);
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        const safeDur = Math.max(1, Math.round(chunk.duration ?? frameDurationUs));
        muxer.addVideoChunkRaw(data, chunk.type, safeTs, safeDur, safeMeta);
      } catch (err) {
        encoderError = err instanceof Error ? err : new Error(String(err));
      }
    },
    error: (err) => {
      encoderError = err instanceof Error ? err : new Error(String(err));
    },
  });
  videoEncoder.configure(videoConfig);

  const webglCanvas = document.createElement('canvas');
  webglCanvas.width = width;
  webglCanvas.height = height;
  const renderer = new VideoRenderer(webglCanvas, { isExport: true });

  const hasSubtitles = (project.textClips || []).length > 0;
  let compositeCanvas: HTMLCanvasElement | null = null;
  let compositeCtx: CanvasRenderingContext2D | null = null;
  if (hasSubtitles) {
    compositeCanvas = document.createElement('canvas');
    compositeCanvas.width = width;
    compositeCanvas.height = height;
    compositeCtx = compositeCanvas.getContext('2d');
  }
  const frameSourceCanvas = compositeCanvas ?? webglCanvas;

  // Allocate ONLY decoderA upfront; decoderB & overlayDecoder are created lazily only if transitions/overlays exist!
  const res: ExportSceneResources = {
    decoderA: createExportDecoderVideo(),
    loadedA: { current: null },
    decoderB: null,
    loadedB: { current: null },
    overlayDecoder: null,
    loadedOverlay: { current: null },
    imageCache: new Map(),
  };

  let gpuReleased = false;
  const releaseGpuAndDecoders = () => {
    if (gpuReleased) return;
    gpuReleased = true;
    for (const v of [res.decoderA, res.decoderB, res.overlayDecoder]) {
      if (!v) continue;
      v.pause();
      v.removeAttribute('src');
      v.load();
      v.remove();
    }
    res.imageCache.clear();
    renderer.dispose();
    webglCanvas.width = 1;
    webglCanvas.height = 1;
    if (compositeCanvas) {
      compositeCanvas.width = 1;
      compositeCanvas.height = 1;
    }
  };

  const startWall = performance.now();
  let sinkFinished = false;

  try {
    for (let frameIdx = 0; frameIdx < totalFrames; frameIdx++) {
      if (signal?.aborted) {
        throw new DOMException('Exportação cancelada pelo usuário.', 'AbortError');
      }
      if (encoderError) throw encoderError;

      const t = Math.min(totalDuration - 0.0005, frameIdx / fps);
      await renderExportFrameToComposite(
        project,
        mediaMap,
        res,
        renderer,
        webglCanvas,
        compositeCtx,
        width,
        height,
        t,
      );

      // Keep hardware encoder queue tightly bounded (<= 2 frames) to avoid 1080p GPU frame backlog on iOS!
      while (videoEncoder.encodeQueueSize > 2) {
        await new Promise((r) => setTimeout(r, 4));
        if (signal?.aborted) {
          throw new DOMException('Exportação cancelada pelo usuário.', 'AbortError');
        }
        if (encoderError) throw encoderError;
      }

      const timestampUs = Math.round((frameIdx * 1_000_000) / fps);
      const vf = new VideoFrame(frameSourceCanvas, {
        timestamp: timestampUs,
        duration: frameDurationUs,
      });
      videoEncoder.encode(vf, { keyFrame: frameIdx % (fps * 2) === 0 });
      vf.close();

      if (frameIdx % 4 === 0 || frameIdx === totalFrames - 1) {
        await sink.waitForBackpressure();
        const elapsedSec = Math.max(0.05, (performance.now() - startWall) / 1000);
        const videoProgress = (frameIdx + 1) / totalFrames;
        const percent = Math.min(97, Math.max(4, Math.round(4 + videoProgress * 93)));
        onProgress({
          percent,
          currentFrame: frameIdx + 1,
          totalFrames,
          fpsSpeed: Number(((frameIdx + 1) / elapsedSec).toFixed(1)),
          stage: 'rendering',
        });
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    onProgress({
      percent: 98,
      currentFrame: totalFrames,
      totalFrames,
      fpsSpeed: 0,
      stage: 'finalizing',
    });

    await videoEncoder.flush();
    videoEncoder.close();
    if (encoderError) throw encoderError;

    // Release 1080p WebGL2 FBOs & 4K hardware decoders BEFORE finalizing MP4 so peak RAM stays minimal on iOS!
    releaseGpuAndDecoders();

    muxer.finalize();
    const { blob, cleanup } = await sink.finish();
    sinkFinished = true;

    onProgress({
      percent: 100,
      currentFrame: totalFrames,
      totalFrames,
      fpsSpeed: 0,
      stage: 'finalizing',
    });

    return {
      blob,
      mimeType: 'video/mp4',
      extension: 'mp4',
      width,
      height,
      fps,
      bitrateMbps,
      usedFallback: false,
      cleanup,
    };
  } finally {
    try {
      if (videoEncoder.state !== 'closed') videoEncoder.close();
    } catch {
      // ignore
    }
    releaseGpuAndDecoders();
    if (!sinkFinished) {
      await sink.abort();
    }
  }
}

async function exportWithMediaRecorder(opts: {
  project: Project;
  mediaMap: Record<string, MediaAsset>;
  totalDuration: number;
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  bitrateMbps: number;
  totalFrames: number;
  onProgress: (p: ExportProgress) => void;
  signal?: AbortSignal;
}): Promise<ExportResult> {
  const {
    project,
    mediaMap,
    totalDuration,
    width,
    height,
    fps,
    bitrate,
    bitrateMbps,
    totalFrames,
    onProgress,
    signal,
  } = opts;

  const webglCanvas = document.createElement('canvas');
  webglCanvas.width = width;
  webglCanvas.height = height;
  const renderer = new VideoRenderer(webglCanvas, { isExport: true });

  const compositeCanvas = document.createElement('canvas');
  compositeCanvas.width = width;
  compositeCanvas.height = height;
  const compositeCtx = compositeCanvas.getContext('2d');

  const res: ExportSceneResources = {
    decoderA: createExportDecoderVideo(),
    loadedA: { current: null },
    decoderB: null,
    loadedB: { current: null },
    overlayDecoder: null,
    loadedOverlay: { current: null },
    imageCache: new Map(),
  };

  const mimeType = MediaRecorder.isTypeSupported('video/mp4')
    ? 'video/mp4'
    : MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
      ? 'video/webm;codecs=vp9'
      : 'video/webm';

  const stream = compositeCanvas.captureStream(fps);
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: bitrate });
  } catch {
    recorder = new MediaRecorder(stream);
  }
  const actualMime = recorder.mimeType || mimeType;

  const chunks: Blob[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data.size > 0) chunks.push(ev.data);
  };

  const stopPromise = new Promise<Blob>((resolve) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: actualMime }));
  });

  recorder.start(250);

  try {
    const frameIntervalMs = 1000 / fps;
    for (let frameIdx = 0; frameIdx < totalFrames; frameIdx++) {
      if (signal?.aborted) {
        recorder.stop();
        throw new DOMException('Exportação cancelada pelo usuário.', 'AbortError');
      }
      const t = Math.min(totalDuration - 0.0005, frameIdx / fps);
      await renderExportFrameToComposite(
        project,
        mediaMap,
        res,
        renderer,
        webglCanvas,
        compositeCtx,
        width,
        height,
        t,
      );
      onProgress({
        percent: Math.round(((frameIdx + 1) / totalFrames) * 98),
        currentFrame: frameIdx + 1,
        totalFrames,
        fpsSpeed: fps,
        stage: 'rendering',
      });
      await new Promise((r) => setTimeout(r, frameIntervalMs));
    }

    recorder.stop();
    const blob = await stopPromise;
    onProgress({
      percent: 100,
      currentFrame: totalFrames,
      totalFrames,
      fpsSpeed: fps,
      stage: 'finalizing',
    });

    return {
      blob,
      mimeType: actualMime,
      extension: actualMime.includes('mp4') ? 'mp4' : 'webm',
      width,
      height,
      fps,
      bitrateMbps,
      usedFallback: true,
    };
  } finally {
    for (const v of [res.decoderA, res.decoderB, res.overlayDecoder]) {
      if (!v) continue;
      v.pause();
      v.src = '';
      v.load();
      v.remove();
    }
    renderer.dispose();
  }
}
