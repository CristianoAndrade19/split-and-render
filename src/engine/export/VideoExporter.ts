import { resolveAspectNumber, computeExportDimensions, getBitrateBps } from './exportSettings';
export { resolveAspectNumber, computeExportDimensions, getBitrateBps, estimateExportSizeMB } from './exportSettings';
import { Muxer } from 'mp4-muxer';
import type {
  FrameInterpolationMode,
  MediaAsset,
  Project,
  TimelineClip,
} from '../../types/editor';
import { prepareExportAudio, renderMixedAudioBuffer, type PreparedAudioTrack, type EncodedAudioPacket } from './audio/exportAudio';
import { recordCanvasExport, type AudioActivationRequest } from './audio/mediaRecorderExport';
import { throwIfExportAborted, waitForExportOperation } from './audio/exportAbort';
import { verifyMp4AudioTrack } from './audio/exportAudioValidation';
import { exportFrameTiming, requireOfflineFrameExport, verifyMp4VideoFrames } from './exportFrameTiming';
export { buildPassThroughAacTimeline } from './audio/exportAudio';
export type { PreparedAudioTrack, EncodedAudioPacket } from './audio/exportAudio';
import {
  clampSafeSourceSeekTime,
  computeClipAnimationPose,
  evaluateClipKeyframes,
  findActiveTransitionAtTime,
  findClipAtTime,
  getActiveOverlaysAtTime,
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
  signal?: AbortSignal,
) {
  throwIfExportAborted(signal);
  if (loadedRef.current === asset.id) return;
  if (asset.objectUrl.startsWith('http')) video.crossOrigin = 'anonymous';
  else video.removeAttribute('crossorigin');
  await new Promise<void>((resolve, reject) => {
    const done = (error?: Error) => {
      clearTimeout(timer);
      video.removeEventListener('loadedmetadata', onLoaded);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve();
    };
    const onLoaded = () => done();
    const onError = () => done(new Error(`Não foi possível abrir "${asset.name}" para exportar.`));
    const onAbort = () => done(new DOMException('Exportação cancelada pelo usuário.', 'AbortError'));
    const timer = setTimeout(() => done(new Error(`O navegador não abriu "${asset.name}" a tempo.`)), 8000);
    video.addEventListener('loadedmetadata', onLoaded, { once: true });
    video.addEventListener('error', onError, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    video.src = asset.objectUrl;
    video.load();
    if (video.readyState >= 1) onLoaded();
  });
  throwIfExportAborted(signal);
  loadedRef.current = asset.id;
}

async function loadImageAsset(asset: MediaAsset | undefined, signal?: AbortSignal): Promise<HTMLImageElement | null> {
  if (!asset) return null;
  const img = new Image();
  try {
    return await waitForExportOperation(new Promise<HTMLImageElement | null>((resolve) => {
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = asset.objectUrl;
    }), signal, 8000);
  } finally {
    img.onload = null;
    img.onerror = null;
    if (signal?.aborted) img.src = '';
  }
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

export async function exportProjectVideo(
  project: Project,
  mediaMap: Record<string, MediaAsset>,
  onProgress: (p: ExportProgress) => void,
  signal?: AbortSignal,
  onAudioActivationRequired?: AudioActivationRequest,
): Promise<ExportResult> {
  throwIfExportAborted(signal);
  const totalDuration = getTotalProjectDuration(project);
  if (totalDuration <= 0 || project.clips.length === 0) {
    throw new Error('Adicione pelo menos um vídeo ao projeto antes de exportar.');
  }

  const aspect = resolveAspectNumber(project.aspectRatio, project, mediaMap);
  const { width, height } = computeExportDimensions(aspect, project.exportSettings.resolution);
  const fps = project.exportSettings.fps;
  const bitrate = getBitrateBps(project.exportSettings);
  const bitrateMbps = Number((bitrate / 1_000_000).toFixed(1));
  const totalFrames = Math.max(1, Math.ceil(totalDuration * fps - 1e-7));

  onProgress({
    percent: 0,
    currentFrame: 0,
    totalFrames,
    fpsSpeed: 0,
    stage: 'preparing',
  });

  const videoConfig = await selectSupportedVideoConfig(width, height, fps, bitrate);

  if (videoConfig) {
    onProgress({ percent: 2, currentFrame: 0, totalFrames, fpsSpeed: 0, stage: 'audio' });
    const audioPlan = await prepareExportAudio(project, mediaMap, totalDuration, signal);
    if (audioPlan.mode === 'record') {
      requireOfflineFrameExport(fps, 'o codificador de áudio exige gravação em tempo real');
      return await exportWithMediaRecorder({ project, mediaMap, totalDuration, width, height, fps,
        bitrate, bitrateMbps, totalFrames, audioBuffer: audioPlan.audioBuffer,
        audioDiag: audioPlan.diagnostics, onProgress, signal, onAudioActivationRequired });
    }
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
      preparedAudio: audioPlan.track,
      audioDiag: audioPlan.diagnostics,
      onProgress,
      signal,
    });
  }

  requireOfflineFrameExport(fps, 'o codificador de vídeo quadro a quadro não está disponível');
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
    onAudioActivationRequired,
  });
}

interface ExportSceneResources {
  lifecycle: AbortController;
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
    lifecycle: new AbortController(),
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
  res.lifecycle.abort();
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
  throwIfExportAborted(res.lifecycle.signal);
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
  if (res.lifecycle.signal.aborted) {
    created?.dispose();
    throwIfExportAborted(res.lifecycle.signal);
  }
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
  throwIfExportAborted(res.lifecycle.signal);
  let entry = res.overlayDecoders.get(overlayClipId);
  if (!entry) {
    entry = { video: createExportDecoderVideo(), loadedRef: { current: null } };
    res.overlayDecoders.set(overlayClipId, entry);
  }
  await ensureDecoderVideoLoaded(entry.video, entry.loadedRef, asset, res.lifecycle.signal);
  const ok = await seekVideoExact(entry.video, sourceTime);
  throwIfExportAborted(res.lifecycle.signal);
  if (ok) return entry.video;

  disposeExportDecoderVideo(entry.video);
  entry.loadedRef.current = null;
  entry.video = createExportDecoderVideo();
  await ensureDecoderVideoLoaded(entry.video, entry.loadedRef, asset, res.lifecycle.signal);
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
  throwIfExportAborted(res.lifecycle.signal);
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
  if (res.lifecycle.signal.aborted) {
    created?.dispose();
    throwIfExportAborted(res.lifecycle.signal);
  }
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
  throwIfExportAborted(res.lifecycle.signal);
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
  await ensureDecoderVideoLoaded(vid, loadedRef, asset, res.lifecycle.signal);
  const ok = await seekVideoExact(vid, sourceTime);
  throwIfExportAborted(res.lifecycle.signal);
  if (ok) return vid;

  // Watchdog triggered: AVPlayer seek timed out or errored -> recreate decoder element cleanly!
  disposeExportDecoderVideo(vid);
  loadedRef.current = null;
  const fresh = createExportDecoderVideo();
  if (slot === 'A') res.decoderA = fresh;
  else res.decoderB = fresh;

  await ensureDecoderVideoLoaded(fresh, loadedRef, asset, res.lifecycle.signal);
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
      img = await loadImageAsset(asset, res.lifecycle.signal);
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
    {
      const stepper = await getOrCreateSlotStepper(res, slot, asset);
      if (stepper) {
        // trimEnd is exclusive. Reverse begins with its preceding source frame.
        // The packet decoder does not need the HTMLVideo EOF seek margin.
        const packetTime = clip.reversed
          ? Math.max(clip.trimStart, sourceTime - stepper.track.avgFrameDurationUs / 1_000_000)
          : sourceTime;
        const pair = await stepper.getFramePairAt(packetTime, effectiveInterp !== 'none');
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
      requireOfflineFrameExport(project.exportSettings.fps, `não foi possível decodificar os quadros de "${asset.name}"`);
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
      bgImg = await loadImageAsset(mediaMap[bgId], res.lifecycle.signal);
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
        img = await loadImageAsset(asset, res.lifecycle.signal);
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
        requireOfflineFrameExport(project.exportSettings.fps, `não foi possível decodificar os quadros de "${asset.name}"`);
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
  signal?: AbortSignal,
) {
  throwIfExportAborted(signal);
  const overlays = await resolveOverlaysForExport(project, mediaMap, res, t);
  throwIfExportAborted(signal);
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
    throwIfExportAborted(signal);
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
      throwIfExportAborted(signal);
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
  preparedAudio: PreparedAudioTrack | null;
  audioDiag: string;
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
    preparedAudio,
    audioDiag,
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
  let encodedVideoFrames = 0;

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => {
      try {
        const timing = exportFrameTiming(encodedVideoFrames, fps);
        if (Math.abs(chunk.timestamp - timing.timestamp) > 1 || chunk.byteLength === 0) {
          throw new Error('O codificador perdeu ou reordenou quadros. Tente exportar novamente.');
        }
        const safeMeta = sanitizeVideoChunkMeta(meta, savedVideoDesc);
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        muxer.addVideoChunkRaw(data, chunk.type, timing.timestamp, timing.duration, safeMeta);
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
        signal,
      );

      // Keep hardware encoder queue tightly bounded (<= 2 frames) to avoid 1080p GPU frame backlog on iOS!
      const queueWaitStart = performance.now();
      while (videoEncoder.encodeQueueSize > 2) {
        await new Promise((r) => setTimeout(r, 4));
        if (signal?.aborted) {
          throw new DOMException('Exportação cancelada pelo usuário.', 'AbortError');
        }
        if (encoderError) throw encoderError;
        if (performance.now() - queueWaitStart > 30_000) throw new Error('O codificador de vídeo parou de processar os quadros.');
      }

      const timing = exportFrameTiming(frameIdx, fps);
      const timestampUs = timing.timestamp;
      const vf = new VideoFrame(frameSourceCanvas, {
        ...timing,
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

    await waitForExportOperation(videoEncoder.flush(), signal);
    videoEncoder.close();
    if (encoderError) throw encoderError;
    if (encodedVideoFrames !== totalFrames) {
      throw new Error(`O codificador entregou ${encodedVideoFrames} de ${totalFrames} quadros. Tente exportar novamente.`);
    }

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
    try {
      await waitForExportOperation(verifyMp4VideoFrames(blob, totalFrames, fps), signal);
      if (hasValidAudio && preparedAudio) {
        await waitForExportOperation(verifyMp4AudioTrack(blob, {
          packets: totalAudioPackets, sampleRate: preparedAudio.sampleRate,
          numberOfChannels: preparedAudio.numberOfChannels, duration: totalDuration,
        }), signal);
      }
    } catch (error) {
      cleanup?.();
      throw error;
    }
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
  audioBuffer?: AudioBuffer | null;
  audioDiag?: string;
  onProgress: (p: ExportProgress) => void;
  signal?: AbortSignal;
  onAudioActivationRequired?: AudioActivationRequest;
}): Promise<ExportResult> {
  const { project, mediaMap, totalDuration, width, height, fps, bitrate, bitrateMbps,
    totalFrames, onProgress, signal } = opts;
  onProgress({ percent: 2, currentFrame: 0, totalFrames, fpsSpeed: 0, stage: 'audio' });
  const audioBuffer = opts.audioBuffer === undefined
    ? await renderMixedAudioBuffer(project, mediaMap, totalDuration, signal)
    : opts.audioBuffer;
  const webglCanvas = document.createElement('canvas');
  webglCanvas.width = width;
  webglCanvas.height = height;
  const renderer = new VideoRenderer(webglCanvas, { isExport: true });
  const compositeCanvas = document.createElement('canvas');
  compositeCanvas.width = width;
  compositeCanvas.height = height;
  const compositeCtx = compositeCanvas.getContext('2d');
  const res = createEmptyExportResources();
  try {
    if (!compositeCtx) throw new Error('O navegador não criou a imagem da exportação.');
    const result = await recordCanvasExport({
      canvas: compositeCanvas, audioBuffer, duration: totalDuration, fps, bitrate, signal,
      onAudioActivationRequired: opts.onAudioActivationRequired,
      renderFrame: (time, frameSignal) => renderExportFrameToComposite(project, mediaMap, res, renderer,
        webglCanvas, compositeCtx, width, height, time, frameSignal),
      onProgress: (time, renderedFrames) => onProgress({
        percent: Math.min(98, Math.round(time / totalDuration * 98)),
        currentFrame: Math.min(totalFrames, Math.round(time * fps)), totalFrames,
        fpsSpeed: Number((renderedFrames / Math.max(0.05, time)).toFixed(1)), stage: 'rendering',
      }),
    });
    onProgress({ percent: 100, currentFrame: totalFrames, totalFrames, fpsSpeed: 0, stage: 'finalizing' });
    return { blob: result.blob, mimeType: result.mimeType,
      extension: result.mimeType.includes('mp4') ? 'mp4' : 'webm', width, height, fps, bitrateMbps,
      usedFallback: true,
      diagnostics: `${opts.audioDiag || 'Exportação pelo gravador do navegador.'} ${audioBuffer ? 'Mixagem de áudio incluída.' : 'Sem áudio ativo.'} Gravação em tempo real; a fluidez depende do desempenho do dispositivo.`,
    };
  } finally {
    disposeExportResources(res);
    renderer.dispose();
    webglCanvas.width = webglCanvas.height = 1;
    compositeCanvas.width = compositeCanvas.height = 1;
  }
}
