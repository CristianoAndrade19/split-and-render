import { Muxer } from 'mp4-muxer';
import type {
  AspectRatioOption,
  ExportBitratePreset,
  ExportResolution,
  ExportSettings,
  FrameInterpolationMode,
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
  buildAudioSpecificConfig,
  buildSilentAacFrame,
  extractAudioRangeAsAdts,
  extractAudioRangeAsMp4,
  extractRawAudioPacketsInRange,
  parseMp4AudioTrackFromBlob,
  sampleRateToFreqIndex,
  type Mp4AudioTrackInfo,
} from '../audio/mp4AudioExtractor';
import { buildVarispeedAudioBuffer } from '../audio/varispeedResampler';
import {
  clampSafeSourceSeekTime,
  computeClipAnimationPose,
  evaluateClipKeyframes,
  findActiveTransitionAtTime,
  findClipAtTime,
  getActiveOverlaysAtTime,
  getAudioClipDuration,
  getClipDuration,
  getEffectiveAdjustmentsAtTime,
  getOverlayClipDuration,
  getTotalProjectDuration,
  resolveEffectiveFrameInterpolation,
} from '../math/timelineOps';
import { drawTextOverlays } from '../render/textOverlayRenderer';
import {
  VideoRenderer,
  type RenderFrameParams,
  type RenderOverlayParams,
} from '../webgl/VideoRenderer';
import { Mp4HardwareVideoStepper } from './mp4VideoDemuxer';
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
  diagnostics?: string;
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

function seekVideoExact(video: HTMLVideoElement, timeSec: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (video.error) {
      resolve(false);
      return;
    }
    const maxSafe =
      Number.isFinite(video.duration) && video.duration > 0.06
        ? Math.max(0.001, video.duration - 0.02)
        : Number.MAX_SAFE_INTEGER;
    const rawTarget = Math.max(0, Math.min(maxSafe, timeSec));
    const target = rawTarget === 0 && video.readyState < 2 ? 0.001 : rawTarget;
    if (video.readyState >= 2 && video.videoWidth > 0 && Math.abs(video.currentTime - target) < 0.002) {
      resolve(true);
      return;
    }
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      clearTimeout(timer);
      resolve(ok);
    };
    const onSeeked = () => {
      if (video.error) {
        finish(false);
        return;
      }
      if (video.readyState >= 2 && video.videoWidth > 0) {
        finish(true);
        return;
      }
      // Wait briefly for first decoded pixel buffer so WebGL never samples an empty pre-frame
      let subSettled = false;
      const onLoadedData = () => {
        if (subSettled) return;
        subSettled = true;
        finish(video.readyState >= 2 && video.videoWidth > 0);
      };
      video.addEventListener('loadeddata', onLoadedData, { once: true });
      window.setTimeout(onLoadedData, 120);
    };
    const onError = () => finish(false);
    const timer = window.setTimeout(() => finish(false), 1200);
    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });
    try {
      video.currentTime = target;
    } catch {
      finish(false);
    }
  });
}

function disposeExportDecoderVideo(video: HTMLVideoElement | null) {
  if (!video) return;
  try {
    video.pause();
    video.removeAttribute('src');
    video.load();
    video.remove();
  } catch {
    // ignore
  }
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
  // Prefer Constrained Baseline / Baseline H.264 FIRST with `latencyMode: 'quality'`:
  // 1. NEVER use `latencyMode: 'realtime'` for offline export! On Apple VideoToolbox, `'realtime'`
  //    enables hardware frame-dropping whenever 1080p60 encoding takes >16.6ms wall-clock, turning
  //    smooth 60fps into choppy 25-30fps!
  // 2. Baseline H.264 (0x42) forbids B-frames by spec -> strictly monotonic PTS===DTS (no reordering
  //    jitter, no mp4-muxer errors, and immune to iOS Safari's High-profile encoder stall bug!)
  const codecs = [
    'avc1.42e032', // Constrained Baseline Level 5.0 (1080p60+ up to 135 Mbps)
    'avc1.420032', // Baseline Level 5.0
    'avc1.42e02a', // Constrained Baseline Level 4.2 (1080p60 up to 50 Mbps)
    'avc1.42002a', // Baseline Level 4.2
    'avc1.4d0032', // Main Level 5.0
    'avc1.640032', // High Level 5.0
    'avc1.64002a', // High Level 4.2
    'avc1.4d002a', // Main Level 4.2
    'avc1.640028', // High Level 4.0
  ];
  const hwModes: HardwareAcceleration[] = ['prefer-hardware', 'no-preference'];
  const latencyModes: (LatencyMode | undefined)[] = ['quality', undefined];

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
  muxerCodec: 'aac';
  encoderConfig: AudioEncoderConfig;
} | null> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') return null;

  // Strictly request AAC-LC (`mp4a.40.2`, raw 'aac' format — NEVER Opus inside MP4 because
  // Apple iOS Photos / QuickTime / AVPlayer plays Opus-in-MP4 completely silent!).
  // If AAC AudioEncoder is unavailable, we fall straight through to lossless Direct AAC Pass-Through!
  const candidates: (AudioEncoderConfig & { aac?: { format: 'aac' | 'adts' } })[] = [
    { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 192_000, aac: { format: 'aac' } },
    { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 128_000, aac: { format: 'aac' } },
    { codec: 'mp4a.40.2', sampleRate: 44100, numberOfChannels: 2, bitrate: 128_000, aac: { format: 'aac' } },
    { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 192_000 },
    { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 128_000 },
    { codec: 'mp4a.40.2', sampleRate: 44100, numberOfChannels: 2, bitrate: 128_000 },
  ];

  for (const cfg of candidates) {
    try {
      const res = await AudioEncoder.isConfigSupported(cfg);
      if (res.supported) {
        return { muxerCodec: 'aac', encoderConfig: res.config || cfg };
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
  sampleRate = 48000,
): Promise<AudioBuffer | null> {
  if (project.globalMuted) return null;
  const hasVideoAudio = project.clips.some((c) => !c.muted && !c.isFreezeFrame && c.volume > 0.001);
  const hasExternalAudio = (project.audioClips || []).some((c) => !c.muted && c.volume > 0.001);
  if (!hasVideoAudio && !hasExternalAudio) return null;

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
      if (extracted) {
        try {
          const decoded = await offlineCtx.decodeAudioData(extracted.adtsBuffer);
          return { buffer: decoded, bufferOffsetSec: extracted.actualStartSec };
        } catch {
          const mp4 = await extractAudioRangeAsMp4(asset.blob, track, trimStart, trimEnd);
          if (mp4) {
            const decoded = await offlineCtx.decodeAudioData(mp4.mp4Buffer);
            return { buffer: decoded, bufferOffsetSec: mp4.actualStartSec };
          }
        }
      }
      return null;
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

  // 3. Video Overlay (PiP / Multi-Layer Video) audio tracks!
  for (const ov of project.overlayClips || []) {
    if (signal?.aborted) {
      throw new DOMException('Exportação cancelada pelo usuário.', 'AbortError');
    }
    if (ov.kind !== 'video' || ov.muted || ov.volume <= 0.001) continue;
    const asset = mediaMap[ov.mediaId];
    if (!asset || asset.kind === 'image') continue;
    const rangeDecoded = await decodeClipAudioRangeSafe(asset, ov.trimStart, ov.trimEnd);
    if (!rangeDecoded) continue;

    const decoded = rangeDecoded.buffer;
    const relTrimStart = Math.max(0, ov.trimStart - rangeDecoded.bufferOffsetSec);
    const dur = Math.min(getOverlayClipDuration(ov), Math.max(0.01, decoded.duration - relTrimStart));
    if (dur <= 0.01) continue;

    const src = offlineCtx.createBufferSource();
    src.buffer = decoded;
    const gainNode = offlineCtx.createGain();
    gainNode.gain.setValueAtTime(Math.max(0, Math.min(2, ov.volume)), ov.timelineStart);
    src.connect(gainNode);
    gainNode.connect(offlineCtx.destination);
    src.start(ov.timelineStart, relTrimStart, dur);
    scheduledAny = true;
  }

  decodedCache.clear();
  mp4TrackCache.clear();
  if (!scheduledAny) return null;
  return await offlineCtx.startRendering();
}

export interface EncodedAudioPacket {
  data: Uint8Array;
  type: 'key' | 'delta';
  timestamp: number;
  duration: number;
  description?: Uint8Array;
}

export interface PreparedAudioTrack {
  muxerCodec: 'aac' | 'opus';
  codecString: string;
  sampleRate: number;
  numberOfChannels: number;
  packets: EncodedAudioPacket[];
  usedPassThrough: boolean;
}

/**
 * Zero-reencode Direct Raw AAC Pass-Through Timeline Builder.
 *
 * Why this is essential on iPhone (iOS 16–18 Safari / Chrome iOS):
 * Apple WebKit provides `VideoEncoder` + `VideoDecoder` WITHOUT `AudioEncoder` (`typeof AudioEncoder === 'undefined'`).
 * By extracting raw compressed AAC packets directly from the source MP4/MOV via `blob.slice()` and padding
 * muted/gap/speed-changed spans with valid ISO/IEC 14496-3 silent AAC-LC frames, exported videos ALWAYS keep
 * crisp, frame-locked original audio with ~2 MB RAM and ZERO audio re-encoding!
 */
export async function buildPassThroughAacTimeline(
  project: Project,
  mediaMap: Record<string, MediaAsset>,
  totalDuration: number,
  signal?: AbortSignal,
  diagOut?: { reason: string },
): Promise<PreparedAudioTrack | null> {
  if (project.globalMuted || totalDuration <= 0) {
    if (diagOut) diagOut.reason = 'projeto mudo';
    return null;
  }

  const trackCache = new Map<string, Mp4AudioTrackInfo | null>();
  const getTrack = async (asset: MediaAsset | undefined): Promise<Mp4AudioTrackInfo | null> => {
    if (!asset || asset.kind === 'image') return null;
    let cached = trackCache.get(asset.id);
    if (cached === undefined) {
      cached = await parseMp4AudioTrackFromBlob(asset.blob);
      trackCache.set(asset.id, cached);
    }
    return cached;
  };

  interface PassThroughSpan {
    mediaId: string;
    timelineStart: number;
    durationSec: number;
    trimStart: number;
    trimEnd: number;
    canRemux: boolean;
  }

  const buildFromSpans = async (spans: PassThroughSpan[]): Promise<PreparedAudioTrack | null> => {
    // Pick target AAC format from the first remuxable clip with a valid MP4/MOV AAC track
    let targetTrack: Mp4AudioTrackInfo | null = null;
    for (const span of spans) {
      if (!span.canRemux) continue;
      const tr = await getTrack(mediaMap[span.mediaId]);
      if (tr && tr.samples.length > 0) {
        targetTrack = tr;
        break;
      }
    }
    if (!targetTrack) return null;

    const totalDurUs = Math.max(1, Math.round(totalDuration * 1_000_000));
    const silentFrame = buildSilentAacFrame(targetTrack.channelConfig);
    const silentDurUs = Math.max(1, Math.round((1024 / targetTrack.sampleRate) * 1_000_000));
    const packets: EncodedAudioPacket[] = [];
    let cursorUs = 0;
    let lastTsUs = -1;
    let realPacketCount = 0;

    const pushPacket = (data: Uint8Array, durationUs: number) => {
      const ts = lastTsUs >= 0 ? Math.max(lastTsUs + 1, cursorUs) : cursorUs;
      lastTsUs = ts;
      packets.push({
        data,
        type: 'key',
        timestamp: ts,
        duration: Math.max(1, durationUs),
      });
      cursorUs = ts + Math.max(1, durationUs);
    };

    const appendSilenceUntil = (targetEndUs: number) => {
      let guard = 0;
      while (cursorUs + Math.round(silentDurUs * 0.5) < targetEndUs && guard++ < 500_000) {
        pushPacket(silentFrame, silentDurUs);
      }
    };

    const sorted = [...spans].sort((a, b) => a.timelineStart - b.timelineStart);
    for (const span of sorted) {
      if (signal?.aborted) {
        throw new DOMException('Exportação cancelada pelo usuário.', 'AbortError');
      }
      const clipStartUs = Math.max(0, Math.round(span.timelineStart * 1_000_000));
      const clipEndUs = Math.min(
        totalDurUs,
        Math.round((span.timelineStart + span.durationSec) * 1_000_000),
      );
      if (clipEndUs <= clipStartUs) continue;

      if (clipStartUs > cursorUs + Math.round(silentDurUs * 0.5)) {
        appendSilenceUntil(clipStartUs);
      }

      const asset = mediaMap[span.mediaId];
      const track = span.canRemux ? await getTrack(asset) : null;
      const compatible = Boolean(
        asset &&
          track &&
          track.sampleRate === targetTrack.sampleRate &&
          track.channelConfig === targetTrack.channelConfig,
      );

      if (compatible && asset && track) {
        // Drift compensation keeps A/V sync within +/- half an AAC frame (~10.6ms) even across hundreds of cuts!
        const driftSec = Math.max(0, (cursorUs - clipStartUs) / 1_000_000);
        const extractStart = span.trimStart + driftSec;
        if (extractStart < span.trimEnd - 0.002) {
          const rawPkts = await extractRawAudioPacketsInRange(
            asset.blob,
            track,
            extractStart,
            span.trimEnd,
          );
          for (const pkt of rawPkts) {
            const pktDurUs = Math.max(1, Math.round(pkt.durationSec * 1_000_000));
            if (cursorUs + Math.round(pktDurUs * 0.5) > clipEndUs) break;
            pushPacket(pkt.data, pktDurUs);
            realPacketCount++;
          }
        }
      }

      if (cursorUs < clipEndUs) {
        appendSilenceUntil(clipEndUs);
      }
    }

    if (realPacketCount === 0 || packets.length === 0) return null;
    appendSilenceUntil(totalDurUs);
    packets[0].description = new Uint8Array(targetTrack.ascBytes);

    return {
      muxerCodec: 'aac',
      codecString: 'mp4a.40.2',
      sampleRate: targetTrack.sampleRate,
      numberOfChannels: targetTrack.channelCount,
      packets,
      usedPassThrough: true,
    };
  };

  // Prefer primary video timeline audio first
  const videoSpans: PassThroughSpan[] = project.clips.map((c) => ({
    mediaId: c.mediaId,
    timelineStart: c.timelineStart,
    durationSec: getClipDuration(c),
    trimStart: c.trimStart,
    trimEnd: c.trimEnd,
    canRemux:
      !c.muted &&
      !c.isFreezeFrame &&
      c.volume > 0.001 &&
      !c.reversed &&
      !c.speedRamp?.enabled &&
      Math.abs((c.speed || 1) - 1) <= 0.01,
  }));

  const fromVideo = await buildFromSpans(videoSpans);
  if (fromVideo) {
    trackCache.clear();
    return fromVideo;
  }

  // Fallback to external MP4/M4A audio clips if video clips are muted or speed-changed
  const extSpans: PassThroughSpan[] = (project.audioClips || []).map((a) => ({
    mediaId: a.mediaId,
    timelineStart: a.timelineStart,
    durationSec: getAudioClipDuration(a),
    trimStart: a.trimStart,
    trimEnd: a.trimEnd,
    canRemux: !a.muted && a.volume > 0.001,
  }));

  const fromExternal = await buildFromSpans(extSpans);
  trackCache.clear();
  if (!fromExternal && diagOut) {
    const anyRemuxable = videoSpans.some((s) => s.canRemux) || extSpans.some((s) => s.canRemux);
    diagOut.reason = anyRemuxable
      ? 'sem trilha AAC/mp4a no arquivo'
      : 'clipes mudos ou velocidade != 1x';
  }
  return fromExternal;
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
  decoderA: HTMLVideoElement | null;
  loadedA: { current: string | null };
  decoderB: HTMLVideoElement | null;
  loadedB: { current: string | null };
  overlayDecoders: Map<string, { video: HTMLVideoElement; loadedRef: { current: string | null } }>;
  stepperA: Mp4HardwareVideoStepper | null;
  stepperAId: string | null;
  stepperB: Mp4HardwareVideoStepper | null;
  stepperBId: string | null;
  overlaySteppers: Map<string, { stepper: Mp4HardwareVideoStepper; mediaId: string }>;
  stepperUnsupportedAssets: Set<string>;
  vdFramesUsed: number;
  fallbackFramesUsed: number;
  uniqueSourcePtsCount: number;
  interpolatedFramesCount: number;
  interpModeLabel: string;
  lastSlotAPtsUs: number;
  lastSlotAMediaId: string | null;
  lastStepperReason: string;
  hasRenderedValidFrame: boolean;
  imageCache: Map<string, HTMLImageElement | null>;
}

function createEmptyExportResources(): ExportSceneResources {
  return {
    decoderA: null,
    loadedA: { current: null },
    decoderB: null,
    loadedB: { current: null },
    overlayDecoders: new Map(),
    stepperA: null,
    stepperAId: null,
    stepperB: null,
    stepperBId: null,
    overlaySteppers: new Map(),
    stepperUnsupportedAssets: new Set<string>(),
    vdFramesUsed: 0,
    fallbackFramesUsed: 0,
    uniqueSourcePtsCount: 0,
    interpolatedFramesCount: 0,
    interpModeLabel: '',
    lastSlotAPtsUs: -1,
    lastSlotAMediaId: null,
    lastStepperReason: '',
    hasRenderedValidFrame: false,
    imageCache: new Map(),
  };
}

function disposeExportResources(res: ExportSceneResources) {
  res.stepperA?.dispose();
  res.stepperA = null;
  res.stepperAId = null;
  res.stepperB?.dispose();
  res.stepperB = null;
  res.stepperBId = null;
  for (const item of res.overlaySteppers.values()) {
    item.stepper.dispose();
  }
  res.overlaySteppers.clear();

  disposeExportDecoderVideo(res.decoderA);
  res.decoderA = null;
  res.loadedA.current = null;
  disposeExportDecoderVideo(res.decoderB);
  res.decoderB = null;
  res.loadedB.current = null;
  for (const item of res.overlayDecoders.values()) {
    disposeExportDecoderVideo(item.video);
  }
  res.overlayDecoders.clear();
  res.imageCache.clear();
}

async function getOrCreateOverlayStepper(
  res: ExportSceneResources,
  overlayClipId: string,
  asset: MediaAsset,
): Promise<Mp4HardwareVideoStepper | null> {
  if (res.stepperUnsupportedAssets.has(asset.id)) return null;
  const existing = res.overlaySteppers.get(overlayClipId);
  if (existing && existing.mediaId === asset.id) return existing.stepper;
  if (existing) {
    existing.stepper.dispose();
    res.overlaySteppers.delete(overlayClipId);
  }
  const created = await Mp4HardwareVideoStepper.create(asset.blob, (reason) => {
    res.lastStepperReason = reason;
  });
  if (!created) {
    res.stepperUnsupportedAssets.add(asset.id);
    return null;
  }
  res.overlaySteppers.set(overlayClipId, { stepper: created, mediaId: asset.id });
  return created;
}

async function seekOverlayFallbackVideo(
  res: ExportSceneResources,
  overlayClipId: string,
  asset: MediaAsset,
  sourceTime: number,
): Promise<HTMLVideoElement> {
  let entry = res.overlayDecoders.get(overlayClipId);
  if (!entry) {
    entry = { video: createExportDecoderVideo(), loadedRef: { current: null } };
    res.overlayDecoders.set(overlayClipId, entry);
  }
  await ensureDecoderVideoLoaded(entry.video, entry.loadedRef, asset);
  const ok = await seekVideoExact(entry.video, sourceTime);
  if (ok) return entry.video;

  disposeExportDecoderVideo(entry.video);
  entry.loadedRef.current = null;
  entry.video = createExportDecoderVideo();
  await ensureDecoderVideoLoaded(entry.video, entry.loadedRef, asset);
  await seekVideoExact(entry.video, sourceTime);
  return entry.video;
}

function pruneFinishedOverlayResources(
  project: Project,
  res: ExportSceneResources,
  t: number,
) {
  const activeOrUpcomingIds = new Set(
    (project.overlayClips || [])
      .filter((ov) => t <= ov.timelineStart + getOverlayClipDuration(ov) + 0.25)
      .map((ov) => ov.id),
  );
  for (const [id, item] of res.overlaySteppers.entries()) {
    if (!activeOrUpcomingIds.has(id)) {
      item.stepper.dispose();
      res.overlaySteppers.delete(id);
    }
  }
  for (const [id, item] of res.overlayDecoders.entries()) {
    if (!activeOrUpcomingIds.has(id)) {
      disposeExportDecoderVideo(item.video);
      res.overlayDecoders.delete(id);
    }
  }
}

async function getOrCreateSlotStepper(
  res: ExportSceneResources,
  slot: 'A' | 'B',
  asset: MediaAsset,
): Promise<Mp4HardwareVideoStepper | null> {
  if (res.stepperUnsupportedAssets.has(asset.id)) return null;

  if (slot === 'A' && res.stepperA && res.stepperAId === asset.id) return res.stepperA;
  if (slot === 'A' && res.stepperB && res.stepperBId === asset.id) {
    // Seamless hand-off right after a transition finishes: promote already-warmed stepperB -> stepperA!
    res.stepperA?.dispose();
    res.stepperA = res.stepperB;
    res.stepperAId = res.stepperBId;
    res.stepperB = null;
    res.stepperBId = null;
    return res.stepperA;
  }
  if (slot === 'B' && res.stepperB && res.stepperBId === asset.id) return res.stepperB;

  // Dispose previous asset's stepper in this slot before opening a new one
  if (slot === 'A') {
    res.stepperA?.dispose();
    res.stepperA = null;
    res.stepperAId = null;
  } else {
    res.stepperB?.dispose();
    res.stepperB = null;
    res.stepperBId = null;
  }

  const created = await Mp4HardwareVideoStepper.create(asset.blob, (reason) => {
    res.lastStepperReason = reason;
  });
  if (!created) {
    res.stepperUnsupportedAssets.add(asset.id);
    return null;
  }

  if (slot === 'A') {
    res.stepperA = created;
    res.stepperAId = asset.id;
  } else {
    res.stepperB = created;
    res.stepperBId = asset.id;
  }
  return created;
}

function invalidateSlotStepper(
  res: ExportSceneResources,
  slot: 'A' | 'B',
  assetId: string,
) {
  res.stepperUnsupportedAssets.add(assetId);
  if (slot === 'A') {
    res.stepperA?.dispose();
    res.stepperA = null;
    res.stepperAId = null;
  } else {
    res.stepperB?.dispose();
    res.stepperB = null;
    res.stepperBId = null;
  }
}

/**
 * Fallback HTMLVideoElement seek with stuck-frame watchdog:
 * if iOS AVPlayer hits its seek deadlock (`seeked` times out or `video.error` fires), destroys & recreates
 * the `<video>` element cleanly and retries once so export NEVER freezes on one frame until the end!
 */
async function seekFallbackVideoWithWatchdog(
  res: ExportSceneResources,
  slot: 'A' | 'B',
  asset: MediaAsset,
  sourceTime: number,
): Promise<HTMLVideoElement> {
  const getVideo = (): HTMLVideoElement => {
    if (slot === 'A') {
      if (!res.decoderA) res.decoderA = createExportDecoderVideo();
      return res.decoderA;
    }
    if (!res.decoderB) res.decoderB = createExportDecoderVideo();
    return res.decoderB;
  };
  const getLoadedRef = () => (slot === 'A' ? res.loadedA : res.loadedB);

  const vid = getVideo();
  const loadedRef = getLoadedRef();
  await ensureDecoderVideoLoaded(vid, loadedRef, asset);
  const ok = await seekVideoExact(vid, sourceTime);
  if (ok) return vid;

  // Watchdog triggered: AVPlayer seek timed out or errored -> recreate decoder element cleanly!
  disposeExportDecoderVideo(vid);
  loadedRef.current = null;
  const fresh = createExportDecoderVideo();
  if (slot === 'A') res.decoderA = fresh;
  else res.decoderB = fresh;

  await ensureDecoderVideoLoaded(fresh, loadedRef, asset);
  await seekVideoExact(fresh, sourceTime);
  return fresh;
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
  let sourceNext: TexImageSource | null = null;
  let interpolationMode: FrameInterpolationMode = 'none';
  let interpolationAlpha = 0;
  let sourceWidth: number;
  let sourceHeight: number;
  let sourceRotation: 0 | 90 | 180 | 270 = 0;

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
    const slot = useSlotB ? 'B' : 'A';
    const safeDecoderTime = clampSafeSourceSeekTime(sourceTime, asset.duration || clip.sourceDuration);
    const effectiveInterp = resolveEffectiveFrameInterpolation(
      clip.frameInterpolation,
      project.exportSettings.frameInterpolation,
    );
    let decodedFrame: VideoFrame | null = null;
    if (!clip.reversed) {
      const stepper = await getOrCreateSlotStepper(res, slot, asset);
      if (stepper) {
        const pair = await stepper.getFramePairAt(safeDecoderTime, effectiveInterp !== 'none');
        if (pair && pair.frameA.codedWidth > 0 && pair.frameA.codedHeight > 0) {
          decodedFrame = pair.frameA;
          sourceRotation = stepper.track.displayRotationDeg;
          if (!useSlotB) {
            if (
              pair.sourcePtsUs !== res.lastSlotAPtsUs ||
              asset.id !== res.lastSlotAMediaId ||
              Boolean(pair.frameB)
            ) {
              res.uniqueSourcePtsCount++;
            }
            res.lastSlotAPtsUs = pair.sourcePtsUs;
            res.lastSlotAMediaId = asset.id;
          }
          if (pair.frameB && effectiveInterp !== 'none') {
            sourceNext = pair.frameB;
            interpolationMode = effectiveInterp;
            interpolationAlpha = pair.alpha;
            res.interpolatedFramesCount++;
            res.interpModeLabel =
              effectiveInterp === 'optical-flow' ? 'Fluxo óptico' : 'Mesclar';
          }
        } else {
          decodedFrame = null;
          invalidateSlotStepper(res, slot, asset.id);
        }
      }
    }

    if (decodedFrame) {
      res.vdFramesUsed++;
      source = decodedFrame;
      sourceWidth = decodedFrame.displayWidth || decodedFrame.codedWidth;
      sourceHeight = decodedFrame.displayHeight || decodedFrame.codedHeight;
    } else {
      res.fallbackFramesUsed++;
      const vid = await seekFallbackVideoWithWatchdog(res, slot, asset, safeDecoderTime);
      source = vid;
      sourceWidth = vid.videoWidth || asset.width;
      sourceHeight = vid.videoHeight || asset.height;
      sourceRotation = 0;
    }
  }

  const { adjustments, effectPreset, effectPresets, mask } = getEffectiveAdjustmentsAtTime(
    clip,
    project,
    t,
  );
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
    sourceNext,
    interpolationMode,
    interpolationAlpha,
    sourceWidth,
    sourceHeight,
    sourceRotation,
    adjustments,
    effectPreset,
    effectPresets,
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
  pruneFinishedOverlayResources(project, res, t);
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
        adjustments: clip.adjustments,
      });
    } else {
      let decodedFrame: VideoFrame | null = null;
      let extraRotDeg = 0;
      const hasOverlayMask = Boolean(clip.mask && clip.mask.type !== 'none');
      const stepper = await getOrCreateOverlayStepper(res, clip.id, asset);
      if (stepper && (stepper.track.displayRotationDeg === 0 || !hasOverlayMask)) {
        decodedFrame = await stepper.getFrameAt(sourceTime);
        if (decodedFrame && decodedFrame.codedWidth > 0 && decodedFrame.codedHeight > 0) {
          extraRotDeg = stepper.track.displayRotationDeg;
        } else {
          decodedFrame = null;
          stepper.dispose();
          res.overlaySteppers.delete(clip.id);
        }
      }

      if (decodedFrame) {
        list.push({
          source: decodedFrame,
          sourceWidth: decodedFrame.displayWidth || decodedFrame.codedWidth,
          sourceHeight: decodedFrame.displayHeight || decodedFrame.codedHeight,
          x: clip.x,
          y: clip.y,
          scale: clip.scale,
          rotationDeg: clip.rotationDeg + extraRotDeg,
          opacity: clip.opacity,
          blendMode: clip.blendMode,
          mask: clip.mask,
          adjustments: clip.adjustments,
        });
      } else {
        const vid = await seekOverlayFallbackVideo(res, clip.id, asset, sourceTime);
        list.push({
          source: vid,
          sourceWidth: vid.videoWidth || asset.width,
          sourceHeight: vid.videoHeight || asset.height,
          x: clip.x,
          y: clip.y,
          scale: clip.scale,
          rotationDeg: clip.rotationDeg,
          opacity: clip.opacity,
          blendMode: clip.blendMode,
          mask: clip.mask,
          adjustments: clip.adjustments,
        });
      }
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
      res.hasRenderedValidFrame = true;
    } else if (paramsA) {
      renderer.renderFrame(paramsA, overlays);
      res.hasRenderedValidFrame = true;
    } else if (paramsB) {
      renderer.renderFrame(paramsB, overlays);
      res.hasRenderedValidFrame = true;
    } else if (!res.hasRenderedValidFrame) {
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
      if (params) {
        renderer.renderFrame(params, overlays);
        res.hasRenderedValidFrame = true;
      } else if (!res.hasRenderedValidFrame) {
        renderer.clearBlack();
      }
    } else if (!res.hasRenderedValidFrame) {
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

  // Check AudioEncoder availability FIRST:
  // - Tier 1 (Chrome / Desktop / iOS 26+): full OfflineAudioContext mix + varispeed + AAC AudioEncoder
  // - Tier 2 (iOS 16–18 Safari / Chrome iOS where AudioEncoder is undefined!): SKIP OfflineAudioContext
  //   completely (saves ~100MB RAM!) and remux original compressed AAC packets directly from MP4/MOV!
  let preparedAudio: PreparedAudioTrack | null = null;
  const audioSupport = await selectSupportedAudioConfig();
  let audioDiag = '';

  if (audioSupport) {
    const targetSr = audioSupport.encoderConfig.sampleRate || 48000;
    const targetCh = audioSupport.encoderConfig.numberOfChannels || 2;
    let audioBuffer = await renderMixedAudioBuffer(project, mediaMap, totalDuration, signal, targetSr);
    if (audioBuffer) {
      const encodedAudioPackets: EncodedAudioPacket[] = [];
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
              if (u8.byteLength >= 2 && u8.byteLength <= 16) {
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
              duration: Math.max(1, Math.round(chunk.duration ?? (1024 / targetSr) * 1_000_000)),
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
          const planar = new Float32Array(count * targetCh);
          planar.set(ch0.subarray(offset, offset + count), 0);
          if (targetCh > 1) {
            planar.set(ch1.subarray(offset, offset + count), count);
          }

          const audioData = new AudioData({
            format: 'f32-planar',
            sampleRate: targetSr,
            numberOfFrames: count,
            numberOfChannels: targetCh,
            timestamp: Math.round((offset / targetSr) * 1_000_000),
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
      if (!audioEncErr && encodedAudioPackets.length > 0) {
        if (!encodedAudioPackets[0].description) {
          encodedAudioPackets[0].description = buildAudioSpecificConfig(
            2,
            sampleRateToFreqIndex(targetSr),
            targetCh,
          );
        }
        preparedAudio = {
          muxerCodec: 'aac',
          codecString: 'mp4a.40.2',
          sampleRate: targetSr,
          numberOfChannels: targetCh,
          packets: encodedAudioPackets,
          usedPassThrough: false,
        };
        audioDiag = `AAC Enc ${(targetSr / 1000).toFixed(1)}kHz ${targetCh}ch (${encodedAudioPackets.length}p)`;
      }
    }
  }

  // Tier 2 Fallback (always used on iOS 16–18 without AudioEncoder, or if AudioEncoder yielded 0 packets):
  // Direct lossless raw AAC packet remux from source MP4/MOV via zero-RAM blob.slice()!
  if (!preparedAudio) {
    const ptDiag = { reason: '' };
    preparedAudio = await buildPassThroughAacTimeline(project, mediaMap, totalDuration, signal, ptDiag);
    if (preparedAudio) {
      audioDiag = `AAC Remux ${(preparedAudio.sampleRate / 1000).toFixed(1)}kHz ${preparedAudio.numberOfChannels}ch (${preparedAudio.packets.length}p)`;
    } else {
      audioDiag = `Sem áudio (${ptDiag.reason || 'n/a'})`;
    }
  }

  const hasValidAudio = Boolean(preparedAudio && preparedAudio.packets.length > 0);
  const totalAudioPackets = hasValidAudio && preparedAudio ? preparedAudio.packets.length : 0;

  // Stream MP4 directly to OPFS flash storage (or zero-doubling ChunkedBlob fallback) with:
  // - Reserved `+faststart` header (`moov` written right after `ftyp` with ZERO RAM spike -> instant iOS Photos/AVPlayer playback!)
  // - Exact `frameRate: fps` CFR video timescale (true 60.000 fps without VFR jitter!)
  // - True A/V interleaving inside `mdat` (alternating ~0.5s video/audio chunks required by Apple AVPlayer!)
  const sink = await createMp4ExportSink();

  const muxer = new Muxer({
    target: sink.target,
    video: { codec: 'avc', width, height, frameRate: fps },
    ...(hasValidAudio && preparedAudio
      ? {
          audio: {
            codec: preparedAudio.muxerCodec,
            numberOfChannels: preparedAudio.numberOfChannels,
            sampleRate: preparedAudio.sampleRate,
          },
        }
      : {}),
    fastStart: {
      expectedVideoChunks: totalFrames + 128,
      ...(hasValidAudio && preparedAudio
        ? { expectedAudioChunks: totalAudioPackets + 128 }
        : {}),
    },
    firstTimestampBehavior: 'offset',
  });

  // Interleaved audio cursor: emits audio packets right alongside matching video frames inside `mdat`
  // and immediately releases each packet from JS heap!
  let nextAudioIdx = 0;
  let savedAudioDesc: Uint8Array | undefined;
  const flushInterleavedAudioUpTo = (limitUs: number) => {
    if (!hasValidAudio || !preparedAudio) return;
    while (nextAudioIdx < preparedAudio.packets.length) {
      const pkt = preparedAudio.packets[nextAudioIdx];
      if (!pkt || pkt.timestamp > limitUs) break;
      if (pkt.description) savedAudioDesc = pkt.description;
      const meta: EncodedAudioChunkMetadata | undefined =
        nextAudioIdx === 0 && savedAudioDesc
          ? {
              decoderConfig: {
                codec: preparedAudio.codecString,
                sampleRate: preparedAudio.sampleRate,
                numberOfChannels: preparedAudio.numberOfChannels,
                description: savedAudioDesc,
              },
            }
          : undefined;
      muxer.addAudioChunkRaw(pkt.data, pkt.type, pkt.timestamp, pkt.duration, meta);
      // Free packet reference immediately after streaming to disk sink
      preparedAudio.packets[nextAudioIdx] = undefined as unknown as EncodedAudioPacket;
      nextAudioIdx++;
    }
  };

  let encoderError: Error | null = null;
  const savedVideoDesc = { current: null as Uint8Array | null };
  let lastVideoTs = -1;
  let encodedVideoFrames = 0;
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
        encodedVideoFrames++;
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

  // Hardware VideoDecoder steppers & fallback <video> elements are allocated lazily on demand!
  const res = createEmptyExportResources();

  let gpuReleased = false;
  const releaseGpuAndDecoders = () => {
    if (gpuReleased) return;
    gpuReleased = true;
    disposeExportResources(res);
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
      // Interleave matching audio packets right alongside video frames inside mdat!
      flushInterleavedAudioUpTo(timestampUs);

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

    // Emit any remaining tail audio packets before finalizing moov!
    flushInterleavedAudioUpTo(Number.MAX_SAFE_INTEGER);
    if (preparedAudio) preparedAudio.packets.length = 0;

    const interpDiag =
      res.interpolatedFramesCount > 0
        ? ` · ${res.interpModeLabel} (${res.interpolatedFramesCount}f)`
        : '';
    const decDiag =
      res.vdFramesUsed > 0 && res.fallbackFramesUsed === 0
        ? `VideoDecoder (${res.vdFramesUsed}f · ${res.uniqueSourcePtsCount} únicos)`
        : res.vdFramesUsed > 0
          ? `Híbrido (VD ${res.vdFramesUsed}f / FB ${res.fallbackFramesUsed}f)`
          : `HTMLVideo (${res.lastStepperReason || 'fallback'})`;
    const diagnostics = `${decDiag}${interpDiag} · Enc ${encodedVideoFrames}/${totalFrames}f (${videoConfig.codec}) · ${audioDiag}`;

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
      diagnostics,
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

  const res = createEmptyExportResources();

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
    disposeExportResources(res);
    renderer.dispose();
  }
}
