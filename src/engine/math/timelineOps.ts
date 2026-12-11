import { HSL_CHANNELS, cloneAdjustments, createDefaultAdjustments } from '../../constants/adjustments';
import type {
  AdjustmentLayerClip,
  AudioDuckingConfig,
  AudioTrackClip,
  CanvasBackground,
  ClipboardLayerItem,
  ClipAdjustments,
  ClipCrop,
  ClipTransition,
  CropPreset,
  CurvePoint,
  EffectPresetId,
  FrameInterpolationMode,
  HslChannelKey,
  KeyframeEasing,
  KeyframePoseClipboard,
  MaskConfig,
  MediaAsset,
  MediaReferenceMeta,
  OverlayClip,
  Project,
  SelectedLayer,
  SelectedLayerItem,
  TextOverlayClip,
  TimelineClip,
  TransformKeyframe,
  VolumeKeyframe,
} from '../../types/editor';
import {
  computeSpeedRampDuration,
  createDefaultSpeedRamp,
  mapLocalTimeToSourceOffset,
  sliceSpeedRamp,
} from './speedRamp';

export const MIN_CLIP_DURATION_SEC = 0.1;
export const MIN_TIMELINE_PX_PER_SEC = 0.25;
export const MAX_TIMELINE_PX_PER_SEC = 300;

export function clampTimelinePxPerSec(pxPerSec: number): number {
  if (!Number.isFinite(pxPerSec)) return 64;
  return Math.max(MIN_TIMELINE_PX_PER_SEC, Math.min(MAX_TIMELINE_PX_PER_SEC, pxPerSec));
}

export function computeFitTimelinePxPerSec(
  totalDurationSec: number,
  containerWidth: number,
): number {
  const safeWidth = Math.max(120, containerWidth || 390);
  const safeDur = Math.max(1, totalDurationSec || 1);
  return clampTimelinePxPerSec(Math.min(90, (safeWidth * 0.78) / safeDur));
}

const RULER_TICK_STEPS_SEC = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 180, 300, 600];

export function computeTimelineTickStepSec(pxPerSec: number): number {
  const safePx = Math.max(MIN_TIMELINE_PX_PER_SEC, pxPerSec || MIN_TIMELINE_PX_PER_SEC);
  for (let i = 0; i < RULER_TICK_STEPS_SEC.length; i++) {
    const step = RULER_TICK_STEPS_SEC[i];
    if (step * safePx >= 34) return step;
  }
  return 600;
}

export function createDefaultCrop(): ClipCrop {
  return {
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    fineRotationDeg: 0,
    preset: 'original',
  };
}

export function createDefaultMask(mode: 'adjustment' | 'cutout' = 'adjustment'): MaskConfig {
  return {
    type: 'none',
    x: 0.5,
    y: 0.5,
    width: 0.35,
    height: 0.35,
    angleDeg: 0,
    feather: 28,
    invert: false,
    mode,
  };
}

export function createDefaultCanvasBackground(): CanvasBackground {
  return {
    mode: 'black',
    color: '#0f172a',
    gradientColor2: '#1e1b4b',
    gradientAngleDeg: 135,
    blurStrength: 65,
  };
}

export function createDefaultAudioDucking(): AudioDuckingConfig {
  return {
    enabled: false,
    reductionPct: 70,
    threshold: 0.08,
    attackSec: 0.15,
    releaseSec: 0.45,
  };
}

export function normalizeFrameInterpolationMode(v: unknown): FrameInterpolationMode {
  if (v === 'blend' || v === 'optical-flow') return v;
  return 'none';
}

export function resolveEffectiveFrameInterpolation(
  clipMode?: FrameInterpolationMode,
  exportMode?: FrameInterpolationMode,
): FrameInterpolationMode {
  if (exportMode === 'optical-flow' || clipMode === 'optical-flow') return 'optical-flow';
  if (exportMode === 'blend' || clipMode === 'blend') return 'blend';
  return 'none';
}

export function computeUniformTileStripLayout(
  clipCount: number,
  containerWidth: number,
  tileWidth = 64,
  gap = 10,
  padX = 24,
): { stride: number; contentWidth: number; baseOffsetX: number; maxScrollX: number } {
  const stride = tileWidth + gap;
  const contentWidth = clipCount > 0 ? clipCount * tileWidth + (clipCount - 1) * gap : 0;
  if (contentWidth + padX * 2 <= containerWidth) {
    return {
      stride,
      contentWidth,
      baseOffsetX: (containerWidth - contentWidth) / 2,
      maxScrollX: 0,
    };
  }
  return {
    stride,
    contentWidth,
    baseOffsetX: padX,
    maxScrollX: Math.max(0, contentWidth + padX * 2 - containerWidth),
  };
}

export function computeUniformTileDropIndex(
  pointerLocalX: number,
  baseOffsetX: number,
  scrollX: number,
  tileWidth: number,
  gap: number,
  clipCount: number,
): number {
  if (clipCount <= 1) return 0;
  const stride = tileWidth + gap;
  const relX = pointerLocalX - (baseOffsetX - scrollX);
  const rawIdx = Math.floor((relX + gap * 0.5) / stride);
  return Math.max(0, Math.min(clipCount - 1, rawIdx));
}

export function computeUniformTileShiftPx(
  tileIdx: number,
  fromIndex: number,
  toIndex: number,
  stridePx: number,
): number {
  if (tileIdx === fromIndex || fromIndex === toIndex) return 0;
  if (fromIndex < toIndex && tileIdx > fromIndex && tileIdx <= toIndex) return -stridePx;
  if (fromIndex > toIndex && tileIdx >= toIndex && tileIdx < fromIndex) return stridePx;
  return 0;
}

export function isClipWithBakedEffects(clip: TimelineClip): boolean {
  if (typeof clip.hasBakedEffects === 'boolean') return clip.hasBakedEffects;
  return Boolean(clip.effectPresets && clip.effectPresets.length > 0);
}

export function normalizeClip(
  clip: Partial<TimelineClip> &
    Pick<
      TimelineClip,
      'id' | 'mediaId' | 'name' | 'sourceDuration' | 'trimStart' | 'trimEnd' | 'timelineStart'
    >,
): TimelineClip {
  const normalizedPresets = Array.isArray(clip.effectPresets)
    ? Array.from(
        new Set(
          clip.effectPresets.filter((p): p is EffectPresetId => Boolean(p) && p !== 'none'),
        ),
      )
    : [];
  return {
    speed: 1,
    reversed: false,
    isFreezeFrame: false,
    volume: 1,
    muted: false,
    mirrorH: false,
    mirrorV: false,
    rotation: 0,
    scaleMode: 'fit',
    keyframes: [],
    adjustments: createDefaultAdjustments(),
    animation: {
      inType: 'none',
      inDuration: 0.5,
      outType: 'none',
      outDuration: 0.5,
    },
    ...clip,
    effectPresets: normalizedPresets,
    hasBakedEffects:
      typeof clip.hasBakedEffects === 'boolean'
        ? clip.hasBakedEffects
        : normalizedPresets.length > 0,
    frameInterpolation: normalizeFrameInterpolationMode(clip.frameInterpolation),
    speedRamp: clip.speedRamp
      ? { ...createDefaultSpeedRamp(), ...clip.speedRamp }
      : createDefaultSpeedRamp(),
    mask: clip.mask
      ? { ...createDefaultMask('adjustment'), ...clip.mask }
      : createDefaultMask('adjustment'),
    crop: clip.crop ? { ...createDefaultCrop(), ...clip.crop } : createDefaultCrop(),
  };
}

export function normalizeAudioClip(a: AudioTrackClip): AudioTrackClip {
  return {
    ...a,
    beats: Array.isArray(a.beats) ? a.beats : [],
    ducking: a.ducking ? { ...createDefaultAudioDucking(), ...a.ducking } : createDefaultAudioDucking(),
    volumeKeyframes: Array.isArray(a.volumeKeyframes) ? a.volumeKeyframes : [],
  };
}

export function normalizeAdjustmentClip(adj: AdjustmentLayerClip): AdjustmentLayerClip {
  return {
    ...adj,
    ignoreBakedClips: Boolean(adj.ignoreBakedClips),
    mask: adj.mask ? { ...createDefaultMask('adjustment'), ...adj.mask } : createDefaultMask('adjustment'),
  };
}

export function normalizeOverlayClip(ov: OverlayClip): OverlayClip {
  return {
    ...ov,
    mask: ov.mask ? { ...createDefaultMask('cutout'), ...ov.mask } : createDefaultMask('cutout'),
    ...(ov.adjustments
      ? { adjustments: cloneAdjustments({ ...createDefaultAdjustments(), ...ov.adjustments }) }
      : {}),
  };
}

export function normalizeProject(project: Project): Project {
  return {
    ...project,
    exportSettings: {
      resolution: project.exportSettings?.resolution || '1080p',
      fps: project.exportSettings?.fps || 60,
      bitratePreset: project.exportSettings?.bitratePreset || 'high',
      customBitrateMbps: project.exportSettings?.customBitrateMbps ?? 32,
      frameInterpolation: normalizeFrameInterpolationMode(project.exportSettings?.frameInterpolation),
    },
    canvasBackground: project.canvasBackground
      ? { ...createDefaultCanvasBackground(), ...project.canvasBackground }
      : createDefaultCanvasBackground(),
    globalMask: project.globalMask
      ? { ...createDefaultMask('adjustment'), ...project.globalMask }
      : createDefaultMask('adjustment'),
    clips: (project.clips || []).map((c) => normalizeClip(c)),
    overlayClips: Array.isArray(project.overlayClips)
      ? project.overlayClips.map(normalizeOverlayClip)
      : [],
    adjustmentClips: Array.isArray(project.adjustmentClips)
      ? project.adjustmentClips.map(normalizeAdjustmentClip)
      : [],
    audioClips: Array.isArray(project.audioClips)
      ? project.audioClips.map(normalizeAudioClip)
      : [],
    textClips: Array.isArray(project.textClips) ? project.textClips : [],
    mediaCatalog: project.mediaCatalog ? { ...project.mediaCatalog } : {},
  };
}

export interface MissingMediaItem {
  meta: MediaReferenceMeta;
  usageCount: number;
  usageLabels: string[];
}

/**
 * Finds all mediaIds referenced by a Project that are missing from the loaded mediaMap
 * (e.g. >180MB 4K60 streaming videos after page refresh, or restored JSON backups).
 * Always returns rich metadata (title, fileName, duration, sizeBytes, lastModified, thumbnail)
 * so the user can effortlessly find and relink the exact file.
 */
export function getMissingMediaRefs(
  project: Project,
  mediaMap: Record<string, MediaAsset>,
): MissingMediaItem[] {
  const catalog = project.mediaCatalog || {};
  const map = new Map<string, MissingMediaItem>();

  const register = (
    mediaId: string | undefined,
    fallbackKind: 'video' | 'audio' | 'image',
    fallbackName: string,
    fallbackDuration: number,
    usageLabel: string,
  ) => {
    if (!mediaId || mediaMap[mediaId]) return;
    const existing = map.get(mediaId);
    if (existing) {
      existing.usageCount++;
      if (!existing.usageLabels.includes(usageLabel)) {
        existing.usageLabels.push(usageLabel);
      }
      return;
    }
    const cat = catalog[mediaId];
    const meta: MediaReferenceMeta = cat
      ? { ...cat }
      : {
          id: mediaId,
          kind: fallbackKind,
          name: fallbackName,
          fileName: fallbackName,
          duration: fallbackDuration,
          sizeBytes: 0,
          lastModified: project.updatedAt || project.createdAt || Date.now(),
          width: 0,
          height: 0,
          persistedInDb: false,
        };
    map.set(mediaId, {
      meta,
      usageCount: 1,
      usageLabels: [usageLabel],
    });
  };

  for (const c of project.clips || []) {
    register(
      c.mediaId,
      c.isFreezeFrame ? 'image' : 'video',
      c.name,
      c.sourceDuration,
      c.isFreezeFrame ? 'Quadro congelado' : 'Vídeo',
    );
  }
  for (const ov of project.overlayClips || []) {
    register(ov.mediaId, ov.kind, ov.name, ov.sourceDuration, 'Sobreposição');
  }
  for (const a of project.audioClips || []) {
    register(a.mediaId, 'audio', a.name, a.sourceDuration, 'Áudio');
  }
  if (project.canvasBackground?.mode === 'image' && project.canvasBackground.imageMediaId) {
    register(project.canvasBackground.imageMediaId, 'image', 'Imagem de Fundo', 3, 'Fundo');
  }

  return Array.from(map.values());
}

/**
 * Matches a batch of user-selected Files to missing media items by exact fileName, exact sizeBytes,
 * or normalized base name (so relinking multiple files in 1 batch works effortlessly).
 */
export function matchFilesToMissingMedia(
  files: Pick<File, 'name' | 'size' | 'lastModified'>[],
  missing: MissingMediaItem[],
): { mediaId: string; fileIndex: number }[] {
  const matches: { mediaId: string; fileIndex: number }[] = [];
  const usedFiles = new Set<number>();
  const usedMedia = new Set<string>();

  const norm = (s: string) => s.toLowerCase().replace(/\.[^.]+$/, '').trim();

  // Pass 1: exact fileName + exact sizeBytes (when known)
  for (const item of missing) {
    const idx = files.findIndex(
      (f, i) =>
        !usedFiles.has(i) &&
        f.name.toLowerCase() === item.meta.fileName.toLowerCase() &&
        (item.meta.sizeBytes <= 0 || f.size === item.meta.sizeBytes),
    );
    if (idx !== -1) {
      usedFiles.add(idx);
      usedMedia.add(item.meta.id);
      matches.push({ mediaId: item.meta.id, fileIndex: idx });
    }
  }

  // Pass 2: exact sizeBytes (great on iOS where Photos sometimes renames IMG_1234.MOV)
  for (const item of missing) {
    if (usedMedia.has(item.meta.id) || item.meta.sizeBytes <= 0) continue;
    const idx = files.findIndex((f, i) => !usedFiles.has(i) && f.size === item.meta.sizeBytes);
    if (idx !== -1) {
      usedFiles.add(idx);
      usedMedia.add(item.meta.id);
      matches.push({ mediaId: item.meta.id, fileIndex: idx });
    }
  }

  // Pass 3: base name match
  for (const item of missing) {
    if (usedMedia.has(item.meta.id)) continue;
    const targetBase = norm(item.meta.name || item.meta.fileName);
    const idx = files.findIndex((f, i) => !usedFiles.has(i) && norm(f.name) === targetBase);
    if (idx !== -1) {
      usedFiles.add(idx);
      usedMedia.add(item.meta.id);
      matches.push({ mediaId: item.meta.id, fileIndex: idx });
    }
  }

  // Pass 4: if only 1 unmatched file and 1 unmatched missing item remain, link them directly
  const remMissing = missing.filter((m) => !usedMedia.has(m.meta.id));
  const remFiles = files.map((_, i) => i).filter((i) => !usedFiles.has(i));
  if (remMissing.length === 1 && remFiles.length === 1) {
    matches.push({ mediaId: remMissing[0].meta.id, fileIndex: remFiles[0] });
  }

  return matches;
}

export function getClipDuration(
  clip: Pick<TimelineClip, 'trimStart' | 'trimEnd' | 'speed' | 'speedRamp'>,
): number {
  const sourceSpan = Math.max(1e-6, clip.trimEnd - clip.trimStart);
  return Math.max(
    MIN_CLIP_DURATION_SEC,
    computeSpeedRampDuration(sourceSpan, clip.speed || 1, clip.speedRamp),
  );
}

export function getAudioClipDuration(clip: Pick<AudioTrackClip, 'trimStart' | 'trimEnd'>): number {
  return Math.max(MIN_CLIP_DURATION_SEC, clip.trimEnd - clip.trimStart);
}

export function getOverlayClipDuration(clip: Pick<OverlayClip, 'trimStart' | 'trimEnd'>): number {
  return Math.max(MIN_CLIP_DURATION_SEC, clip.trimEnd - clip.trimStart);
}

/**
 * Recomputes magnetic sequential timelineStart values with zero gaps (CapCut primary track behavior).
 */
export function recomputeTimelineStarts(clips: TimelineClip[]): TimelineClip[] {
  let cursor = 0;
  return clips.map((clip) => {
    const next: TimelineClip = {
      ...clip,
      timelineStart: cursor,
    };
    cursor += getClipDuration(next);
    return next;
  });
}

export function getTotalTimelineDuration(clips: TimelineClip[]): number {
  if (clips.length === 0) return 0;
  const last = clips[clips.length - 1];
  return last.timelineStart + getClipDuration(last);
}

export function getTotalProjectDuration(
  project: Pick<Project, 'clips' | 'overlayClips' | 'adjustmentClips' | 'audioClips' | 'textClips'>,
): number {
  let maxEnd = getTotalTimelineDuration(project.clips);
  for (const ov of project.overlayClips || []) {
    maxEnd = Math.max(maxEnd, ov.timelineStart + getOverlayClipDuration(ov));
  }
  for (const a of project.audioClips || []) {
    maxEnd = Math.max(maxEnd, a.timelineStart + getAudioClipDuration(a));
  }
  for (const adj of project.adjustmentClips || []) {
    maxEnd = Math.max(maxEnd, adj.timelineStart + adj.duration);
  }
  for (const t of project.textClips || []) {
    maxEnd = Math.max(maxEnd, t.timelineStart + t.duration);
  }
  return maxEnd;
}

/**
 * Computes sourceTime & instantaneous speed for a clip at localTime, supporting speed ramps, freeze frame, and reverse.
 */
export function resolveClipSourceTime(
  clip: TimelineClip,
  localTime: number,
): { sourceTime: number; instantSpeed: number } {
  if (clip.isFreezeFrame) {
    return { sourceTime: 0, instantSpeed: 1 };
  }
  const sourceSpan = Math.max(1e-6, clip.trimEnd - clip.trimStart);
  const { sourceOffset, instantSpeed } = mapLocalTimeToSourceOffset(
    localTime,
    sourceSpan,
    clip.speed || 1,
    clip.speedRamp,
  );
  const rawTime = clip.reversed
    ? clip.trimEnd - sourceOffset
    : clip.trimStart + sourceOffset;
  return {
    sourceTime: Math.max(clip.trimStart, Math.min(clip.trimEnd, rawTime)),
    instantSpeed,
  };
}

/**
 * Clamps a decoder seek timestamp strictly below `sourceDuration - 0.015s` so hardware decoders
 * (VideoDecoder / HTMLVideoElement) never hit an EOF black frame at the very end of a clip.
 */
export function clampSafeSourceSeekTime(sourceTime: number, sourceDuration: number): number {
  const safeMax = sourceDuration > 0.08 ? Math.max(0, sourceDuration - 0.015) : sourceDuration;
  return Math.max(0, Math.min(safeMax, sourceTime));
}

export function findClipAtTime(
  clips: TimelineClip[],
  timeSec: number,
): {
  clip: TimelineClip;
  index: number;
  localTime: number;
  sourceTime: number;
  instantSpeed: number;
} | null {
  if (clips.length === 0) return null;
  const clamped = Math.max(0, timeSec);
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    const dur = getClipDuration(clip);
    const end = clip.timelineStart + dur;
    const isLast = i === clips.length - 1;
    if (
      clamped >= clip.timelineStart &&
      (clamped < end || (isLast && clamped <= end + 0.05))
    ) {
      const localTime = Math.max(0, Math.min(dur, clamped - clip.timelineStart));
      const { sourceTime, instantSpeed } = resolveClipSourceTime(clip, localTime);
      return { clip, index: i, localTime, sourceTime, instantSpeed };
    }
  }
  const last = clips[clips.length - 1];
  const lastDur = getClipDuration(last);
  if (clamped <= last.timelineStart + lastDur + 0.05) {
    const { sourceTime, instantSpeed } = resolveClipSourceTime(last, lastDur);
    return {
      clip: last,
      index: clips.length - 1,
      localTime: lastDur,
      sourceTime,
      instantSpeed,
    };
  }
  return null;
}

/**
 * Checks whether timeSec falls inside an active transition window between clip[i] and clip[i+1].
 * Transition spans [cutTime - halfDur, cutTime + halfDur] centered cleanly on the cut point!
 */
export interface ActiveTransitionState {
  outgoingClip: TimelineClip;
  outgoingLocalTime: number;
  outgoingSourceTime: number;
  incomingClip: TimelineClip;
  incomingLocalTime: number;
  incomingSourceTime: number;
  transition: ClipTransition;
  progress: number; // 0..1
}

export function findActiveTransitionAtTime(
  clips: TimelineClip[],
  timeSec: number,
): ActiveTransitionState | null {
  for (let i = 0; i < clips.length - 1; i++) {
    const outClip = clips[i];
    const tr = outClip.transitionOut;
    if (!tr || tr.type === 'none' || tr.duration <= 0.02) continue;

    const inClip = clips[i + 1];
    const outDur = getClipDuration(outClip);
    const inDur = getClipDuration(inClip);
    const maxSafeDur = Math.min(tr.duration, outDur * 0.9, inDur * 0.9);
    if (maxSafeDur <= 0.04) continue;

    const cutTime = outClip.timelineStart + outDur;
    const startT = cutTime - maxSafeDur * 0.5;
    const endT = cutTime + maxSafeDur * 0.5;

    if (timeSec >= startT && timeSec <= endT) {
      const progress = Math.max(0, Math.min(1, (timeSec - startT) / maxSafeDur));
      const outLocal = Math.max(0, Math.min(outDur, timeSec - outClip.timelineStart));
      // Hold near end of outgoing clip once past cutTime, and near start of incoming before cutTime
      const inLocal = Math.max(0, Math.min(inDur, timeSec - inClip.timelineStart));
      return {
        outgoingClip: outClip,
        outgoingLocalTime: outLocal,
        outgoingSourceTime: resolveClipSourceTime(outClip, outLocal).sourceTime,
        incomingClip: inClip,
        incomingLocalTime: inLocal,
        incomingSourceTime: resolveClipSourceTime(inClip, inLocal).sourceTime,
        transition: { ...tr, duration: maxSafeDur },
        progress,
      };
    }
  }
  return null;
}

/**
 * Reorders main track video clips cleanly and recomputes magnetic timelineStart positions.
 */
export function reorderVideoClips(
  clips: TimelineClip[],
  fromIndex: number,
  toIndex: number,
): TimelineClip[] {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= clips.length ||
    toIndex >= clips.length
  ) {
    return clips;
  }
  const next = [...clips];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return recomputeTimelineStarts(next);
}

/**
 * Moves a block of main-track video clips (contiguous or non-contiguous) together to `targetSlotIndex`
 * among the remaining non-selected clips and recomputes magnetic timeline starts.
 */
export function reorderVideoClipBlock(
  clips: TimelineClip[],
  selectedIds: string[],
  targetSlotIndex: number,
): {
  clips: TimelineClip[];
  deltaStartSec: number;
  anchorClipId: string | null;
  moved: boolean;
} {
  const selSet = new Set(selectedIds);
  const moving = clips.filter((c) => selSet.has(c.id));
  const remaining = clips.filter((c) => !selSet.has(c.id));
  const anchorClip = moving[0] ?? null;

  if (!anchorClip || remaining.length === 0) {
    return {
      clips,
      deltaStartSec: 0,
      anchorClipId: anchorClip?.id ?? null,
      moved: false,
    };
  }

  const slot = Math.max(0, Math.min(remaining.length, targetSlotIndex));
  const next = [...remaining.slice(0, slot), ...moving, ...remaining.slice(slot)];
  const unchanged = next.every((c, i) => c.id === clips[i].id);
  if (unchanged) {
    return { clips, deltaStartSec: 0, anchorClipId: anchorClip.id, moved: false };
  }

  const recomputed = recomputeTimelineStarts(next).map((c, i, arr) =>
    i === arr.length - 1 && c.transitionOut ? { ...c, transitionOut: undefined } : c,
  );
  const updatedAnchor = recomputed.find((c) => c.id === anchorClip.id);
  const deltaStartSec = updatedAnchor
    ? Number((updatedAnchor.timelineStart - anchorClip.timelineStart).toFixed(3))
    : 0;

  return {
    clips: recomputed,
    deltaStartSec,
    anchorClipId: anchorClip.id,
    moved: true,
  };
}

/**
 * Steps a selected block of main-track video clips one position left (-1) or right (+1).
 * Non-contiguous selections are gathered together first in the step direction.
 */
export function shiftVideoClipBlockByStep(
  clips: TimelineClip[],
  selectedIds: string[],
  direction: -1 | 1,
): {
  clips: TimelineClip[];
  deltaStartSec: number;
  anchorClipId: string | null;
  moved: boolean;
} {
  const selSet = new Set(selectedIds);
  let firstIdx = -1;
  let lastIdx = -1;
  let movingCount = 0;

  for (let i = 0; i < clips.length; i++) {
    if (selSet.has(clips[i].id)) {
      if (firstIdx === -1) firstIdx = i;
      lastIdx = i;
      movingCount++;
    }
  }
  if (firstIdx === -1 || movingCount >= clips.length) {
    return {
      clips,
      deltaStartSec: 0,
      anchorClipId: firstIdx >= 0 ? clips[firstIdx].id : null,
      moved: false,
    };
  }

  let remainingBeforeFirst = 0;
  let remainingBeforeLast = 0;
  for (let i = 0; i < lastIdx; i++) {
    if (!selSet.has(clips[i].id)) {
      if (i < firstIdx) remainingBeforeFirst++;
      remainingBeforeLast++;
    }
  }

  const remainingCount = clips.length - movingCount;
  const isContiguous = lastIdx - firstIdx + 1 === movingCount;
  const targetSlot = isContiguous
    ? Math.max(0, Math.min(remainingCount, remainingBeforeFirst + direction))
    : direction < 0
      ? remainingBeforeFirst
      : remainingBeforeLast;

  return reorderVideoClipBlock(clips, selectedIds, targetSlot);
}

/**
 * Computes the combined timeline span [minStart, maxEnd] and initial starts for selected free layers
 * (`overlay`, `adjustment`, `audio`, `text`).
 */
export function computeFreeLayerBlockBounds(
  project: Pick<Project, 'overlayClips' | 'adjustmentClips' | 'audioClips' | 'textClips'>,
  items: SelectedLayerItem[],
): {
  minStart: number;
  maxEnd: number;
  initStarts: Record<string, number>;
  freeItems: SelectedLayerItem[];
} | null {
  let minStart = Infinity;
  let maxEnd = -Infinity;
  const initStarts: Record<string, number> = {};
  const freeItems: SelectedLayerItem[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    if (item.kind === 'video') continue;
    const key = `${item.kind}:${item.id}`;
    if (seen.has(key)) continue;

    let start: number | undefined;
    let dur = 0;
    if (item.kind === 'overlay') {
      const ov = (project.overlayClips || []).find((o) => o.id === item.id);
      if (ov) {
        start = ov.timelineStart;
        dur = getOverlayClipDuration(ov);
      }
    } else if (item.kind === 'adjustment') {
      const adj = (project.adjustmentClips || []).find((a) => a.id === item.id);
      if (adj) {
        start = adj.timelineStart;
        dur = adj.duration;
      }
    } else if (item.kind === 'audio') {
      const aud = (project.audioClips || []).find((a) => a.id === item.id);
      if (aud) {
        start = aud.timelineStart;
        dur = getAudioClipDuration(aud);
      }
    } else if (item.kind === 'text') {
      const txt = (project.textClips || []).find((t) => t.id === item.id);
      if (txt) {
        start = txt.timelineStart;
        dur = txt.duration;
      }
    }

    if (start !== undefined) {
      seen.add(key);
      freeItems.push(item);
      initStarts[item.id] = start;
      if (start < minStart) minStart = start;
      if (start + dur > maxEnd) maxEnd = start + dur;
    }
  }

  if (freeItems.length === 0 || !Number.isFinite(minStart)) return null;
  return {
    minStart: Number(minStart.toFixed(3)),
    maxEnd: Number(maxEnd.toFixed(3)),
    initStarts,
    freeItems,
  };
}

/**
 * Rigidly shifts a block of free timeline layers (`overlay`, `adjustment`, `audio`, `text`)
 * by `rawDeltaSec`, clamping the block at `t = 0` so internal spacing never collapses.
 */
export function shiftFreeLayersByDelta(
  project: Project,
  items: SelectedLayerItem[],
  initStarts: Record<string, number>,
  rawDeltaSec: number,
): { project: Project; appliedDeltaSec: number } {
  const ovIds = new Set<string>();
  const adjIds = new Set<string>();
  const audIds = new Set<string>();
  const txtIds = new Set<string>();
  let minStart = Infinity;

  for (const item of items) {
    if (item.kind === 'video') continue;
    const base = initStarts[item.id];
    if (typeof base !== 'number' || !Number.isFinite(base)) continue;
    if (base < minStart) minStart = base;
    if (item.kind === 'overlay') ovIds.add(item.id);
    else if (item.kind === 'adjustment') adjIds.add(item.id);
    else if (item.kind === 'audio') audIds.add(item.id);
    else if (item.kind === 'text') txtIds.add(item.id);
  }

  if (!Number.isFinite(minStart)) {
    return { project, appliedDeltaSec: 0 };
  }

  const appliedDeltaSec = Number(Math.max(-minStart, rawDeltaSec).toFixed(3));
  const nextStart = (id: string) =>
    Math.max(0, Number(((initStarts[id] ?? 0) + appliedDeltaSec).toFixed(3)));

  const updated: Project = {
    ...project,
    ...(ovIds.size > 0
      ? {
          overlayClips: (project.overlayClips || []).map((o) =>
            ovIds.has(o.id) ? { ...o, timelineStart: nextStart(o.id) } : o,
          ),
        }
      : {}),
    ...(adjIds.size > 0
      ? {
          adjustmentClips: (project.adjustmentClips || []).map((a) =>
            adjIds.has(a.id) ? { ...a, timelineStart: nextStart(a.id) } : a,
          ),
        }
      : {}),
    ...(audIds.size > 0
      ? {
          audioClips: (project.audioClips || []).map((a) =>
            audIds.has(a.id) ? { ...a, timelineStart: nextStart(a.id) } : a,
          ),
        }
      : {}),
    ...(txtIds.size > 0
      ? {
          textClips: (project.textClips || []).map((t) =>
            txtIds.has(t.id) ? { ...t, timelineStart: nextStart(t.id) } : t,
          ),
        }
      : {}),
  };

  return { project: updated, appliedDeltaSec };
}

function clampAnimationDurations(clip: TimelineClip): TimelineClip {
  const dur = getClipDuration(clip);
  const inDur = Math.min(clip.animation.inDuration, dur);
  const outDur = Math.min(clip.animation.outDuration, dur);
  return {
    ...clip,
    animation: {
      ...clip.animation,
      inDuration: Math.max(0.1, Number(inDur.toFixed(2))),
      outDuration: Math.max(0.1, Number(outDur.toFixed(2))),
    },
  };
}

export interface KeyframeTransformState {
  zoom: number;
  panX: number;
  panY: number;
  rotationDeg: number;
}

function applyEasing(t: number, easing: KeyframeEasing): number {
  const x = Math.max(0, Math.min(1, t));
  switch (easing) {
    case 'ease-in':
      return x * x * x;
    case 'ease-out': {
      const inv = 1 - x;
      return 1 - inv * inv * inv;
    }
    case 'ease-in-out':
      return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
    case 'linear':
    default:
      return x;
  }
}

export function evaluateClipKeyframes(
  keyframes: TransformKeyframe[] | undefined,
  localTime: number,
): KeyframeTransformState {
  if (!keyframes || keyframes.length === 0) {
    return { zoom: 1, panX: 0, panY: 0, rotationDeg: 0 };
  }
  const sorted = [...keyframes].sort((a, b) => a.time - b.time);
  if (sorted.length === 1 || localTime <= sorted[0].time) {
    const k = sorted[0];
    return { zoom: k.zoom, panX: k.panX, panY: k.panY, rotationDeg: k.rotationDeg || 0 };
  }
  const last = sorted[sorted.length - 1];
  if (localTime >= last.time) {
    return { zoom: last.zoom, panX: last.panX, panY: last.panY, rotationDeg: last.rotationDeg || 0 };
  }

  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (localTime >= a.time && localTime <= b.time) {
      const span = Math.max(1e-5, b.time - a.time);
      const rawT = (localTime - a.time) / span;
      const e = applyEasing(rawT, b.easing || a.easing || 'ease-in-out');
      return {
        zoom: a.zoom + (b.zoom - a.zoom) * e,
        panX: a.panX + (b.panX - a.panX) * e,
        panY: a.panY + (b.panY - a.panY) * e,
        rotationDeg: (a.rotationDeg || 0) + ((b.rotationDeg || 0) - (a.rotationDeg || 0)) * e,
      };
    }
  }
  return { zoom: 1, panX: 0, panY: 0, rotationDeg: 0 };
}

export const MAX_KEYFRAME_ZOOM = 6;
export const KEYFRAME_MATCH_TOLERANCE_SEC = 0.08;

export interface KeyframeViewportRect {
  left: number;
  top: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
  zoom: number;
}

/**
 * Finds the nearest transform keyframe within `toleranceSec` of `localTime` (matching by smallest distance).
 */
export function findActiveKeyframeAtTime(
  keyframes: TransformKeyframe[] | undefined,
  localTime: number,
  toleranceSec = KEYFRAME_MATCH_TOLERANCE_SEC,
): TransformKeyframe | null {
  if (!keyframes || keyframes.length === 0) return null;
  let best: TransformKeyframe | null = null;
  let bestDiff = toleranceSec;
  for (let i = 0; i < keyframes.length; i++) {
    const k = keyframes[i];
    const diff = Math.abs(k.time - localTime);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = k;
    }
  }
  return best;
}

/**
 * Resolves the base pose & easing when editing at `localTime`.
 * When snapped to an existing keyframe (`activeKf`), reads directly from `activeKf` instead of
 * re-evaluating at `localTime` so Linear/Easing transitions never cause zoom or axis drift!
 */
export function resolveEditableKeyframePose(
  keyframes: TransformKeyframe[] | undefined,
  localTime: number,
): { activeKf: TransformKeyframe | null; pose: KeyframeTransformState; easing: KeyframeEasing } {
  const activeKf = findActiveKeyframeAtTime(keyframes, localTime);
  if (activeKf) {
    return {
      activeKf,
      pose: {
        zoom: activeKf.zoom,
        panX: activeKf.panX,
        panY: activeKf.panY,
        rotationDeg: activeKf.rotationDeg || 0,
      },
      easing: activeKf.easing || 'ease-in-out',
    };
  }
  return {
    activeKf: null,
    pose: evaluateClipKeyframes(keyframes, localTime),
    easing: 'ease-in-out',
  };
}

/**
 * Converts a keyframe `(zoom, panX, panY)` pose to a normalized `[0..1]` viewport framing rectangle
 * (`left, top` top-left origin matching CSS & pointer coordinates).
 */
export function keyframePoseToViewportRect(
  pose: Pick<KeyframeTransformState, 'zoom' | 'panX' | 'panY'>,
): KeyframeViewportRect {
  const zoom = Math.max(1, Math.min(MAX_KEYFRAME_ZOOM, pose.zoom || 1));
  const size = 1 / zoom;
  const half = size * 0.5;
  const cx = Math.max(half, Math.min(1 - half, 0.5 - (pose.panX || 0) / (2 * zoom)));
  const cy = Math.max(half, Math.min(1 - half, 0.5 + (pose.panY || 0) / (2 * zoom)));
  return {
    left: cx - half,
    top: cy - half,
    width: size,
    height: size,
    cx,
    cy,
    zoom,
  };
}

/**
 * Converts a normalized viewport framing rectangle `(cx, cy, zoom)` back to `(zoom, panX, panY)`
 * covering 100% of the source video from edge to edge (`|pan| <= zoom - 1`) with zero black bars.
 */
export function viewportRectToKeyframePose(
  cx: number,
  cy: number,
  zoom: number,
  clampInsideFrame = true,
): { zoom: number; panX: number; panY: number } {
  const z = Math.max(1, Math.min(MAX_KEYFRAME_ZOOM, Number(zoom.toFixed(3))));
  const half = 0.5 / z;
  const clampedCx = clampInsideFrame
    ? Math.max(half, Math.min(1 - half, cx))
    : cx;
  const clampedCy = clampInsideFrame
    ? Math.max(half, Math.min(1 - half, cy))
    : cy;
  return {
    zoom: z,
    panX: Number((z * (1 - 2 * clampedCx)).toFixed(4)),
    panY: Number((z * (2 * clampedCy - 1)).toFixed(4)),
  };
}

/**
 * Extracts a clamped, drift-free copy of a zoom keyframe pose + easing for copy/paste across pins or clips.
 */
export function extractKeyframePoseSnapshot(
  pose: Pick<KeyframeTransformState, 'zoom' | 'panX' | 'panY' | 'rotationDeg'>,
  easing: KeyframeEasing = 'ease-in-out',
  sourcePinId?: string,
  sourceTime?: number,
): KeyframePoseClipboard {
  const zoom = Math.max(1, Math.min(MAX_KEYFRAME_ZOOM, Number((pose.zoom || 1).toFixed(3))));
  const maxPan = Math.max(0, Number((zoom - 1).toFixed(4)));
  const panX = Math.max(-maxPan, Math.min(maxPan, Number((pose.panX || 0).toFixed(4))));
  const panY = Math.max(-maxPan, Math.min(maxPan, Number((pose.panY || 0).toFixed(4))));
  const rotationDeg = Math.max(-180, Math.min(180, Math.round(pose.rotationDeg || 0)));
  return {
    zoom,
    panX,
    panY,
    rotationDeg,
    easing: easing || 'ease-in-out',
    sourcePinId,
    sourceTime,
  };
}

/**
 * Resizes a viewport framing rectangle from one of its four corners while keeping the opposite corner
 * anchored and clamping strictly inside `[0, 1] x [0, 1]`.
 */
export function resizeViewportRectFromCorner(
  initRect: KeyframeViewportRect,
  corner: 'nw' | 'ne' | 'sw' | 'se',
  pointerNormX: number,
  pointerNormY: number,
): { zoom: number; panX: number; panY: number } {
  const ax = corner === 'nw' || corner === 'sw' ? initRect.left + initRect.width : initRect.left;
  const ay = corner === 'nw' || corner === 'ne' ? initRect.top + initRect.height : initRect.top;

  const dx = corner === 'nw' || corner === 'sw' ? ax - pointerNormX : pointerNormX - ax;
  const dy = corner === 'nw' || corner === 'ne' ? ay - pointerNormY : pointerNormY - ay;

  const maxW = corner === 'nw' || corner === 'sw' ? ax : 1 - ax;
  const maxH = corner === 'nw' || corner === 'ne' ? ay : 1 - ay;
  const maxSize = Math.max(1 / MAX_KEYFRAME_ZOOM, Math.min(1, maxW, maxH));
  const minSize = 1 / MAX_KEYFRAME_ZOOM;
  const size = Math.max(minSize, Math.min(maxSize, (dx + dy) * 0.5));

  const cx = corner === 'nw' || corner === 'sw' ? ax - size * 0.5 : ax + size * 0.5;
  const cy = corner === 'nw' || corner === 'ne' ? ay - size * 0.5 : ay + size * 0.5;
  return viewportRectToKeyframePose(cx, cy, 1 / size, true);
}

export function evaluateVolumeKeyframes(
  baseVolume: number,
  keyframes: VolumeKeyframe[] | undefined,
  localTime: number,
): number {
  if (!keyframes || keyframes.length === 0) return baseVolume;
  const sorted = [...keyframes].sort((a, b) => a.time - b.time);
  if (sorted.length === 1 || localTime <= sorted[0].time) return sorted[0].volume;
  const last = sorted[sorted.length - 1];
  if (localTime >= last.time) return last.volume;
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (localTime >= a.time && localTime <= b.time) {
      const t = (localTime - a.time) / Math.max(1e-5, b.time - a.time);
      return a.volume + (b.volume - a.volume) * t;
    }
  }
  return baseVolume;
}

export function computeCropForPreset(
  videoAspect: number,
  preset: CropPreset,
  fineRotationDeg = 0,
): ClipCrop {
  if (preset === 'original' || preset === 'free' || videoAspect <= 0) {
    return {
      left: 0,
      right: 0,
      top: 0,
      bottom: 0,
      fineRotationDeg,
      preset,
    };
  }
  const map: Record<Exclude<CropPreset, 'free' | 'original'>, number> = {
    '9:16': 9 / 16,
    '16:9': 16 / 9,
    '1:1': 1,
    '4:5': 4 / 5,
    '4:3': 4 / 3,
    '3:4': 3 / 4,
  };
  const target = map[preset];
  if (Math.abs(target - videoAspect) < 0.01) {
    return { left: 0, right: 0, top: 0, bottom: 0, fineRotationDeg, preset };
  }
  if (target < videoAspect) {
    const keepWidthRatio = target / videoAspect;
    const margin = Math.min(0.45, Math.max(0, (1 - keepWidthRatio) / 2));
    return { left: margin, right: margin, top: 0, bottom: 0, fineRotationDeg, preset };
  }
  const keepHeightRatio = videoAspect / target;
  const margin = Math.min(0.45, Math.max(0, (1 - keepHeightRatio) / 2));
  return { left: 0, right: 0, top: margin, bottom: margin, fineRotationDeg, preset };
}

export function deleteClipWithJunction(
  clips: TimelineClip[],
  clipId: string,
): { clips: TimelineClip[]; junctionTime: number } | null {
  const idx = clips.findIndex((c) => c.id === clipId);
  if (idx === -1) return null;
  const deletedStart = clips[idx].timelineStart;
  const filtered = clips.filter((c) => c.id !== clipId);
  const nextClips = recomputeTimelineStarts(filtered).map((c, i, arr) =>
    i === arr.length - 1 && c.transitionOut ? { ...c, transitionOut: undefined } : c,
  );
  const newTotal = getTotalTimelineDuration(nextClips);
  const junctionTime = Math.max(0, Math.min(newTotal, deletedStart));
  return { clips: nextClips, junctionTime };
}

export function splitClipAtPlayhead(
  clips: TimelineClip[],
  clipId: string,
  playheadTime: number,
  generateId: () => string,
): { clips: TimelineClip[]; rightClipId: string } | null {
  const idx = clips.findIndex((c) => c.id === clipId);
  if (idx === -1) return null;

  const target = clips[idx];
  const dur = getClipDuration(target);
  const localTime = playheadTime - target.timelineStart;

  if (localTime < MIN_CLIP_DURATION_SEC || dur - localTime < MIN_CLIP_DURATION_SEC) {
    return null;
  }

  // Still images use a virtual source span for their duration. Their render
  // source stays at frame zero, but their cut must honor the same time map.
  const splitSourceTime = resolveClipSourceTime(
    target.isFreezeFrame ? { ...target, isFreezeFrame: false } : target,
    localTime,
  ).sourceTime;
  const rightId = generateId();

  // Ramp coordinates advance in playback direction, including reversed clips.
  // Reusing the full curve on each half changes both the cut time and motion.
  const sourceSpan = Math.max(1e-6, target.trimEnd - target.trimStart);
  const splitProgress = target.reversed
    ? (target.trimEnd - splitSourceTime) / sourceSpan
    : (splitSourceTime - target.trimStart) / sourceSpan;

  const kfs = target.keyframes || [];
  let leftKeyframes: TransformKeyframe[] = [];
  let rightKeyframes: TransformKeyframe[] = [];
  if (kfs.length > 0) {
    const boundaryPose = evaluateClipKeyframes(kfs, localTime);
    leftKeyframes = kfs.filter((k) => k.time <= localTime + 0.001).map((k) => ({ ...k }));
    rightKeyframes = kfs
      .filter((k) => k.time >= localTime - 0.001)
      .map((k) => ({
        ...k,
        id: generateId(),
        time: Math.max(0, Number((k.time - localTime).toFixed(3))),
      }));

    if (kfs.some((k) => k.time < localTime) && kfs.some((k) => k.time > localTime)) {
      if (!leftKeyframes.some((k) => Math.abs(k.time - localTime) < 0.01)) {
        leftKeyframes.push({
          id: generateId(),
          time: Number(localTime.toFixed(3)),
          ...boundaryPose,
          easing: 'linear',
        });
      }
      if (!rightKeyframes.some((k) => k.time < 0.01)) {
        rightKeyframes.unshift({
          id: generateId(),
          time: 0,
          ...boundaryPose,
          easing: 'linear',
        });
      }
    }
  }

  const leftTrimStart = target.reversed ? splitSourceTime : target.trimStart;
  const leftTrimEnd = target.reversed ? target.trimEnd : splitSourceTime;
  const rightTrimStart = target.reversed ? target.trimStart : splitSourceTime;
  const rightTrimEnd = target.reversed ? splitSourceTime : target.trimEnd;

  const leftClip = clampAnimationDurations({
    ...target,
    trimStart: leftTrimStart,
    trimEnd: leftTrimEnd,
    crop: { ...(target.crop || createDefaultCrop()) },
    mask: { ...(target.mask || createDefaultMask('adjustment')) },
    speedRamp: sliceSpeedRamp(target.speedRamp, 0, splitProgress),
    keyframes: leftKeyframes,
    adjustments: cloneAdjustments(target.adjustments),
    effectPresets: [...(target.effectPresets || [])],
    hasBakedEffects: isClipWithBakedEffects(target),
    transitionOut: undefined,
    animation: {
      inType: target.animation.inType,
      inDuration: target.animation.inDuration,
      outType: 'none',
      outDuration: 0.5,
    },
  });

  const rightClip = clampAnimationDurations({
    ...target,
    id: rightId,
    trimStart: rightTrimStart,
    trimEnd: rightTrimEnd,
    crop: { ...(target.crop || createDefaultCrop()) },
    mask: { ...(target.mask || createDefaultMask('adjustment')) },
    speedRamp: sliceSpeedRamp(target.speedRamp, splitProgress, 1),
    keyframes: rightKeyframes,
    adjustments: cloneAdjustments(target.adjustments),
    effectPresets: [...(target.effectPresets || [])],
    hasBakedEffects: isClipWithBakedEffects(target),
    animation: {
      inType: 'none',
      inDuration: 0.5,
      outType: target.animation.outType,
      outDuration: target.animation.outDuration,
    },
  });

  const next = [...clips];
  next.splice(idx, 1, leftClip, rightClip);
  return {
    clips: recomputeTimelineStarts(next),
    rightClipId: rightId,
  };
}

export function trimClipEdge(
  clips: TimelineClip[],
  clipId: string,
  edge: 'start' | 'end',
  deltaTimelineSec: number,
): TimelineClip[] {
  const idx = clips.findIndex((c) => c.id === clipId);
  if (idx === -1) return clips;

  const clip = clips[idx];
  const speed = Math.max(0.1, clip.speed);
  const minSourceSpan = MIN_CLIP_DURATION_SEC * speed;
  const deltaSource = deltaTimelineSec * speed;

  let nextTrimStart = clip.trimStart;
  let nextTrimEnd = clip.trimEnd;

  if (clip.isFreezeFrame) {
    if (edge === 'end') {
      nextTrimEnd = Math.max(0.2, Math.min(30, clip.trimEnd + deltaTimelineSec));
    } else {
      const nextDur = Math.max(0.2, Math.min(30, clip.trimEnd - deltaTimelineSec));
      nextTrimEnd = nextDur;
    }
  } else if (edge === 'start') {
    nextTrimStart = Math.max(
      0,
      Math.min(clip.trimEnd - minSourceSpan, clip.trimStart + deltaSource),
    );
  } else {
    nextTrimEnd = Math.min(
      clip.sourceDuration,
      Math.max(clip.trimStart + minSourceSpan, clip.trimEnd + deltaSource),
    );
  }

  const next = [...clips];
  next[idx] = clampAnimationDurations({
    ...clip,
    trimStart: nextTrimStart,
    trimEnd: nextTrimEnd,
  });
  return recomputeTimelineStarts(next);
}

export function trimClipFromSnapshot(
  clips: TimelineClip[],
  clipId: string,
  edge: 'start' | 'end',
  initialTrimStart: number,
  initialTrimEnd: number,
  totalDeltaTimelineSec: number,
): TimelineClip[] {
  const idx = clips.findIndex((c) => c.id === clipId);
  if (idx === -1) return clips;
  const clip = clips[idx];
  const speed = Math.max(0.1, clip.speed);
  const minSourceSpan = MIN_CLIP_DURATION_SEC * speed;
  const deltaSource = totalDeltaTimelineSec * speed;

  let nextTrimStart = initialTrimStart;
  let nextTrimEnd = initialTrimEnd;

  if (clip.isFreezeFrame) {
    if (edge === 'end') {
      nextTrimEnd = Math.max(0.2, Math.min(30, initialTrimEnd + totalDeltaTimelineSec));
    } else {
      nextTrimEnd = Math.max(0.2, Math.min(30, initialTrimEnd - totalDeltaTimelineSec));
    }
  } else if (edge === 'start') {
    nextTrimStart = Math.max(
      0,
      Math.min(initialTrimEnd - minSourceSpan, initialTrimStart + deltaSource),
    );
  } else {
    nextTrimEnd = Math.min(
      clip.sourceDuration,
      Math.max(initialTrimStart + minSourceSpan, initialTrimEnd + deltaSource),
    );
  }

  const next = [...clips];
  next[idx] = clampAnimationDurations({
    ...clip,
    trimStart: nextTrimStart,
    trimEnd: nextTrimEnd,
  });
  return recomputeTimelineStarts(next);
}

export function trimOverlaySpan(
  initialStart: number,
  initialDuration: number,
  edge: 'start' | 'end',
  totalDeltaSec: number,
  minDuration = 0.2,
): { timelineStart: number; duration: number } {
  if (edge === 'start') {
    const initialEnd = initialStart + initialDuration;
    const nextStart = Math.max(0, Math.min(initialEnd - minDuration, initialStart + totalDeltaSec));
    return {
      timelineStart: Number(nextStart.toFixed(3)),
      duration: Number((initialEnd - nextStart).toFixed(3)),
    };
  }
  const nextDur = Math.max(minDuration, initialDuration + totalDeltaSec);
  return {
    timelineStart: initialStart,
    duration: Number(nextDur.toFixed(3)),
  };
}

export function trimOverlayClipFromSnapshot(
  clip: OverlayClip,
  edge: 'start' | 'end',
  initialTimelineStart: number,
  initialTrimStart: number,
  initialTrimEnd: number,
  totalDeltaSec: number,
): OverlayClip {
  if (clip.kind === 'image') {
    const initialDur = initialTrimEnd - initialTrimStart;
    const span = trimOverlaySpan(initialTimelineStart, initialDur, edge, totalDeltaSec, 0.2);
    return {
      ...clip,
      timelineStart: span.timelineStart,
      trimStart: 0,
      trimEnd: span.duration,
    };
  }
  if (edge === 'start') {
    const maxDelta = initialTrimEnd - initialTrimStart - MIN_CLIP_DURATION_SEC;
    const minDelta = Math.max(-initialTrimStart, -initialTimelineStart);
    const clamped = Math.max(minDelta, Math.min(maxDelta, totalDeltaSec));
    return {
      ...clip,
      timelineStart: Number((initialTimelineStart + clamped).toFixed(3)),
      trimStart: Number((initialTrimStart + clamped).toFixed(3)),
    };
  }
  const nextTrimEnd = Math.max(
    initialTrimStart + MIN_CLIP_DURATION_SEC,
    Math.min(clip.sourceDuration, initialTrimEnd + totalDeltaSec),
  );
  return {
    ...clip,
    trimEnd: Number(nextTrimEnd.toFixed(3)),
  };
}

export function trimAudioClipFromSnapshot(
  clip: AudioTrackClip,
  edge: 'start' | 'end',
  initialTimelineStart: number,
  initialTrimStart: number,
  initialTrimEnd: number,
  totalDeltaSec: number,
): AudioTrackClip {
  if (edge === 'start') {
    const maxDelta = initialTrimEnd - initialTrimStart - MIN_CLIP_DURATION_SEC;
    const minDelta = Math.max(-initialTrimStart, -initialTimelineStart);
    const clamped = Math.max(minDelta, Math.min(maxDelta, totalDeltaSec));
    return {
      ...clip,
      timelineStart: Number((initialTimelineStart + clamped).toFixed(3)),
      trimStart: Number((initialTrimStart + clamped).toFixed(3)),
    };
  }
  const maxTrimEnd = clip.sourceDuration;
  const nextTrimEnd = Math.max(
    initialTrimStart + MIN_CLIP_DURATION_SEC,
    Math.min(maxTrimEnd, initialTrimEnd + totalDeltaSec),
  );
  return {
    ...clip,
    trimEnd: Number(nextTrimEnd.toFixed(3)),
  };
}

export function splitAudioClipAtTime(
  clips: AudioTrackClip[],
  clipId: string,
  playheadTime: number,
  generateId: () => string,
): { clips: AudioTrackClip[]; rightId: string } | null {
  const idx = clips.findIndex((c) => c.id === clipId);
  if (idx === -1) return null;
  const target = clips[idx];
  const dur = getAudioClipDuration(target);
  const local = playheadTime - target.timelineStart;
  if (local < MIN_CLIP_DURATION_SEC || dur - local < MIN_CLIP_DURATION_SEC) return null;

  const splitSource = target.trimStart + local;
  const rightId = generateId();
  const left: AudioTrackClip = {
    ...target,
    trimEnd: splitSource,
    fadeOut: 0,
  };
  const right: AudioTrackClip = {
    ...target,
    id: rightId,
    timelineStart: target.timelineStart + local,
    trimStart: splitSource,
    fadeIn: 0,
  };
  const next = [...clips];
  next.splice(idx, 1, left, right);
  return { clips: next, rightId };
}

export function splitOverlayClipAtTime(
  clips: OverlayClip[],
  clipId: string,
  playheadTime: number,
  generateId: () => string,
): { clips: OverlayClip[]; rightId: string } | null {
  const idx = clips.findIndex((c) => c.id === clipId);
  if (idx === -1) return null;
  const target = clips[idx];
  const dur = getOverlayClipDuration(target);
  const local = playheadTime - target.timelineStart;
  if (local < MIN_CLIP_DURATION_SEC || dur - local < MIN_CLIP_DURATION_SEC) return null;

  const rightId = generateId();
  const splitSource =
    target.kind === 'image' ? target.trimStart + local : target.trimStart + local;
  const cloneOv = (ov: OverlayClip, patch: Partial<OverlayClip>): OverlayClip => ({
    ...ov,
    mask: { ...(ov.mask || createDefaultMask('cutout')) },
    ...(ov.adjustments ? { adjustments: cloneAdjustments(ov.adjustments) } : {}),
    ...patch,
  });

  const left = cloneOv(target, {
    trimEnd: Number(splitSource.toFixed(3)),
  });
  const right = cloneOv(target, {
    id: rightId,
    timelineStart: Number((target.timelineStart + local).toFixed(3)),
    trimStart: target.kind === 'image' ? 0 : Number(splitSource.toFixed(3)),
    trimEnd:
      target.kind === 'image'
        ? Number((dur - local).toFixed(3))
        : target.trimEnd,
  });

  const next = [...clips];
  next.splice(idx, 1, left, right);
  return { clips: next, rightId };
}

export interface AnimationPose {
  opacity: number;
  scale: number;
  translateX: number;
  translateY: number;
  blur: number;
  flashColor: [number, number, number];
  flashAlpha: number;
  audioGain: number;
}

function easeOutCubic(t: number): number {
  const inv = 1 - Math.max(0, Math.min(1, t));
  return 1 - inv * inv * inv;
}

function easeInCubic(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * c;
}

export function computeClipAnimationPose(clip: TimelineClip, localTime: number): AnimationPose {
  const dur = getClipDuration(clip);
  let opacity = 1;
  let scale = 1;
  let translateX = 0;
  let translateY = 0;
  let blur = 0;
  let flashColor: [number, number, number] = [0, 0, 0];
  let flashAlpha = 0;
  let audioGain = 1;

  const { inType, inDuration, outType, outDuration } = clip.animation;

  if (inType !== 'none' && inDuration > 0 && localTime < inDuration) {
    const p = Math.max(0, Math.min(1, localTime / inDuration));
    const e = easeOutCubic(p);
    switch (inType) {
      case 'fade':
        opacity *= p;
        audioGain *= p;
        break;
      case 'zoom-in':
        scale *= 0.65 + 0.35 * e;
        opacity *= Math.min(1, p * 2.2);
        break;
      case 'zoom-out':
        scale *= 1.45 - 0.45 * e;
        opacity *= Math.min(1, p * 2.2);
        break;
      case 'slide-left':
        translateX += (1 - e) * 1.0;
        break;
      case 'slide-right':
        translateX -= (1 - e) * 1.0;
        break;
      case 'slide-up':
        translateY += (1 - e) * 1.0;
        break;
      case 'slide-down':
        translateY -= (1 - e) * 1.0;
        break;
      case 'blur':
        blur = Math.max(blur, 1 - e);
        opacity *= Math.min(1, p * 1.6);
        break;
      case 'flash-black':
        flashColor = [0, 0, 0];
        flashAlpha = Math.max(flashAlpha, 1 - e);
        break;
      case 'flash-white':
        flashColor = [1, 1, 1];
        flashAlpha = Math.max(flashAlpha, 1 - e);
        break;
    }
  }

  const timeRemaining = dur - localTime;
  if (outType !== 'none' && outDuration > 0 && timeRemaining < outDuration) {
    const p = Math.max(0, Math.min(1, timeRemaining / outDuration));
    const outProgress = 1 - p;
    const e = easeInCubic(outProgress);
    switch (outType) {
      case 'fade':
        opacity *= p;
        audioGain *= p;
        break;
      case 'zoom-in':
        scale *= 1 + 0.45 * e;
        opacity *= Math.max(0, p * 1.2);
        break;
      case 'zoom-out':
        scale *= 1 - 0.38 * e;
        opacity *= Math.max(0, p * 1.2);
        break;
      case 'slide-left':
        translateX -= e * 1.0;
        break;
      case 'slide-right':
        translateX += e * 1.0;
        break;
      case 'slide-up':
        translateY -= e * 1.0;
        break;
      case 'slide-down':
        translateY += e * 1.0;
        break;
      case 'blur':
        blur = Math.max(blur, e);
        opacity *= Math.max(0, p * 1.4);
        break;
      case 'flash-black':
        flashColor = [0, 0, 0];
        flashAlpha = Math.max(flashAlpha, e);
        break;
      case 'flash-white':
        flashColor = [1, 1, 1];
        flashAlpha = Math.max(flashAlpha, e);
        break;
    }
  }

  return {
    opacity: Math.max(0, Math.min(1, opacity)),
    scale,
    translateX,
    translateY,
    blur,
    flashColor,
    flashAlpha: Math.max(0, Math.min(1, flashAlpha)),
    audioGain: Math.max(0, Math.min(1, audioGain)),
  };
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function mergeCurvePoints(base: CurvePoint[], global: CurvePoint[]): CurvePoint[] {
  const isBaseId =
    base.length === 2 &&
    Math.abs(base[0].x) < 1e-3 &&
    Math.abs(base[0].y) < 1e-3 &&
    Math.abs(base[1].x - 1) < 1e-3 &&
    Math.abs(base[1].y - 1) < 1e-3;
  const isGlobalId =
    global.length === 2 &&
    Math.abs(global[0].x) < 1e-3 &&
    Math.abs(global[0].y) < 1e-3 &&
    Math.abs(global[1].x - 1) < 1e-3 &&
    Math.abs(global[1].y - 1) < 1e-3;

  if (isGlobalId) return base;
  if (isBaseId) return global;

  const sampleX = [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1];
  const interp = (pts: CurvePoint[], x: number) => {
    const s = [...pts].sort((a, b) => a.x - b.x);
    if (x <= s[0].x) return s[0].y;
    if (x >= s[s.length - 1].x) return s[s.length - 1].y;
    for (let i = 0; i < s.length - 1; i++) {
      if (x >= s[i].x && x <= s[i + 1].x) {
        const t = (x - s[i].x) / Math.max(1e-5, s[i + 1].x - s[i].x);
        return s[i].y + (s[i + 1].y - s[i].y) * t;
      }
    }
    return x;
  };
  return sampleX.map((x) => ({
    x,
    y: clamp(interp(global, interp(base, x)), 0, 1),
  }));
}

export function mergeAdjustments(
  clipAdj: ClipAdjustments,
  globalAdj: ClipAdjustments,
  hasGlobal: boolean,
): ClipAdjustments {
  if (!hasGlobal) return clipAdj;

  const hsl = { ...clipAdj.hsl };
  for (const { key } of HSL_CHANNELS) {
    const a = clipAdj.hsl[key as HslChannelKey];
    const b = globalAdj.hsl[key as HslChannelKey];
    hsl[key] = {
      hue: clamp(a.hue + b.hue, -100, 100),
      saturation: clamp(a.saturation + b.saturation, -100, 100),
      luminance: clamp(a.luminance + b.luminance, -100, 100),
    };
  }

  const mergeWheel = (
    w1: ClipAdjustments['colorWheels']['shadows'],
    w2: ClipAdjustments['colorWheels']['shadows'],
  ) => {
    const x = w1.x + w2.x;
    const y = w1.y + w2.y;
    const mag = Math.hypot(x, y);
    const scale = mag > 1 ? 1 / mag : 1;
    return {
      x: x * scale,
      y: y * scale,
      luma: clamp(w1.luma + w2.luma, -50, 50),
    };
  };

  return {
    brightness: clamp(clipAdj.brightness + globalAdj.brightness, -50, 50),
    contrast: clamp(clipAdj.contrast + globalAdj.contrast, -50, 50),
    saturation: clamp(clipAdj.saturation + globalAdj.saturation, -50, 50),
    brilliance: clamp(clipAdj.brilliance + globalAdj.brilliance, -50, 50),
    exposure: clamp(clipAdj.exposure + globalAdj.exposure, -50, 50),
    highlights: clamp(clipAdj.highlights + globalAdj.highlights, -50, 50),
    shadows: clamp(clipAdj.shadows + globalAdj.shadows, -50, 50),
    temp: clamp(clipAdj.temp + globalAdj.temp, -50, 50),
    tint: clamp(clipAdj.tint + globalAdj.tint, -50, 50),
    fade: clamp(clipAdj.fade + globalAdj.fade, 0, 100),
    sharpen: clamp(clipAdj.sharpen + globalAdj.sharpen, 0, 100),
    clarity: clamp(clipAdj.clarity + globalAdj.clarity, 0, 100),
    vignette: clamp(clipAdj.vignette + globalAdj.vignette, -50, 50),
    grain: clamp(clipAdj.grain + globalAdj.grain, 0, 100),
    aberration: clamp(clipAdj.aberration + globalAdj.aberration, 0, 100),
    hsl,
    curves: {
      master: mergeCurvePoints(clipAdj.curves.master, globalAdj.curves.master),
      red: mergeCurvePoints(clipAdj.curves.red, globalAdj.curves.red),
      green: mergeCurvePoints(clipAdj.curves.green, globalAdj.curves.green),
      blue: mergeCurvePoints(clipAdj.curves.blue, globalAdj.curves.blue),
    },
    colorWheels: {
      shadows: mergeWheel(clipAdj.colorWheels.shadows, globalAdj.colorWheels.shadows),
      midtones: mergeWheel(clipAdj.colorWheels.midtones, globalAdj.colorWheels.midtones),
      highlights: mergeWheel(clipAdj.colorWheels.highlights, globalAdj.colorWheels.highlights),
      global: mergeWheel(clipAdj.colorWheels.global, globalAdj.colorWheels.global),
    },
  };
}

/**
 * Evaluates effective color adjustments, stacked effect presets, AND Lightroom-style mask
 * (per clip, N overlapping adjustment/effect layers, or whole video).
 */
export const EFFECT_PRESET_BIT: Record<EffectPresetId, number> = {
  none: 0,
  'cinema-glow': 1,
  'retro-vhs': 2,
  'rgb-glitch': 4,
  'blur-dream': 8,
  'noir-grain': 16,
};

export function encodeEffectPresetsBitmask(presets: EffectPresetId[] | undefined): number {
  if (!presets || presets.length === 0) return 0;
  let mask = 0;
  for (let i = 0; i < presets.length; i++) {
    mask |= EFFECT_PRESET_BIT[presets[i]] ?? 0;
  }
  return mask;
}

export interface TimelineLaneItem {
  id: string;
  start: number;
  end: number;
}

/**
 * Assigns non-overlapping vertical sub-track lanes (`0..N-1`) for CapCut-style multi-layer stacks.
 */
export function assignTimelineLanes(items: TimelineLaneItem[]): {
  laneById: Record<string, number>;
  laneCount: number;
} {
  const laneById: Record<string, number> = {};
  if (items.length === 0) return { laneById, laneCount: 1 };

  const ordered = items
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => a.item.start - b.item.start || a.idx - b.idx);
  const laneEnds: number[] = [];

  for (const { item } of ordered) {
    let assigned = -1;
    for (let l = 0; l < laneEnds.length; l++) {
      if (laneEnds[l] <= item.start + 0.015) {
        assigned = l;
        laneEnds[l] = Math.max(laneEnds[l], item.end);
        break;
      }
    }
    if (assigned === -1) {
      assigned = laneEnds.length;
      laneEnds.push(item.end);
    }
    laneById[item.id] = assigned;
  }

  return { laneById, laneCount: Math.max(1, laneEnds.length) };
}

/**
 * Collects magnetic snap targets from the current playhead line and all clip/cut/layer boundaries.
 */
export function collectTimelineSnapTargets(
  project: Project,
  playheadSec: number,
  excludeId?: string | Set<string>,
): number[] {
  const isExcluded = (id: string) =>
    excludeId instanceof Set ? excludeId.has(id) : id === excludeId;
  const raw: number[] = [0, Math.max(0, playheadSec)];
  for (const c of project.clips || []) {
    if (isExcluded(c.id)) continue;
    raw.push(c.timelineStart, c.timelineStart + getClipDuration(c));
  }
  for (const adj of project.adjustmentClips || []) {
    if (isExcluded(adj.id)) continue;
    raw.push(adj.timelineStart, adj.timelineStart + adj.duration);
  }
  for (const txt of project.textClips || []) {
    if (isExcluded(txt.id)) continue;
    raw.push(txt.timelineStart, txt.timelineStart + txt.duration);
  }
  for (const ov of project.overlayClips || []) {
    if (isExcluded(ov.id)) continue;
    raw.push(ov.timelineStart, ov.timelineStart + getOverlayClipDuration(ov));
  }
  for (const aud of project.audioClips || []) {
    if (isExcluded(aud.id)) continue;
    raw.push(aud.timelineStart, aud.timelineStart + getAudioClipDuration(aud));
  }

  raw.sort((a, b) => a - b);
  const unique: number[] = [];
  for (const t of raw) {
    if (unique.length === 0 || Math.abs(t - unique[unique.length - 1]) > 0.002) {
      unique.push(Number(t.toFixed(3)));
    }
  }
  return unique;
}

export function snapTimeToTargets(
  rawTimeSec: number,
  targets: number[],
  pxPerSec: number,
  snapRadiusPx = 11,
): { time: number; snappedTo: number | null } {
  const safePx = Math.max(MIN_TIMELINE_PX_PER_SEC, pxPerSec || MIN_TIMELINE_PX_PER_SEC);
  const threshold = Math.max(0.04, snapRadiusPx / safePx);
  let bestTarget: number | null = null;
  let bestDist = threshold;
  for (let i = 0; i < targets.length; i++) {
    const d = Math.abs(rawTimeSec - targets[i]);
    if (d <= bestDist) {
      bestDist = d;
      bestTarget = targets[i];
    }
  }
  return {
    time: bestTarget !== null ? bestTarget : Math.max(0, Number(rawTimeSec.toFixed(3))),
    snappedTo: bestTarget,
  };
}

export function snapMoveSpanToTargets(
  rawStartSec: number,
  durationSec: number,
  targets: number[],
  pxPerSec: number,
  snapRadiusPx = 11,
): { start: number; snappedTo: number | null } {
  const clampedRaw = Math.max(0, rawStartSec);
  const safePx = Math.max(MIN_TIMELINE_PX_PER_SEC, pxPerSec || MIN_TIMELINE_PX_PER_SEC);
  const threshold = Math.max(0.04, snapRadiusPx / safePx);
  let bestStart = clampedRaw;
  let snappedTo: number | null = null;
  let bestDist = threshold;

  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    const distStart = Math.abs(clampedRaw - t);
    if (distStart <= bestDist) {
      bestDist = distStart;
      bestStart = Math.max(0, t);
      snappedTo = t;
    }
    const distEnd = Math.abs(clampedRaw + durationSec - t);
    if (distEnd <= bestDist && t - durationSec >= -0.001) {
      bestDist = distEnd;
      bestStart = Math.max(0, Number((t - durationSec).toFixed(3)));
      snappedTo = t;
    }
  }
  return { start: Number(bestStart.toFixed(3)), snappedTo };
}

export function snapTrimSpanToTargets(
  initialStart: number,
  initialDuration: number,
  edge: 'start' | 'end',
  rawDeltaSec: number,
  targets: number[],
  pxPerSec: number,
  minDuration = 0.25,
): { timelineStart: number; duration: number; snappedTo: number | null } {
  const end = initialStart + initialDuration;
  if (edge === 'start') {
    const rawStart = Math.max(0, Math.min(end - minDuration, initialStart + rawDeltaSec));
    const snap = snapTimeToTargets(rawStart, targets, pxPerSec);
    const nextStart = Math.max(0, Math.min(end - minDuration, snap.time));
    const snapped = snap.snappedTo !== null && Math.abs(nextStart - snap.snappedTo) < 0.005;
    return {
      timelineStart: Number(nextStart.toFixed(3)),
      duration: Number((end - nextStart).toFixed(3)),
      snappedTo: snapped ? snap.snappedTo : null,
    };
  }
  const rawEnd = Math.max(initialStart + minDuration, end + rawDeltaSec);
  const snap = snapTimeToTargets(rawEnd, targets, pxPerSec);
  const nextEnd = Math.max(initialStart + minDuration, snap.time);
  const snapped = snap.snappedTo !== null && Math.abs(nextEnd - snap.snappedTo) < 0.005;
  return {
    timelineStart: Number(initialStart.toFixed(3)),
    duration: Number((nextEnd - initialStart).toFixed(3)),
    snappedTo: snapped ? snap.snappedTo : null,
  };
}

export function getEffectiveAdjustmentsAtTime(
  clip: TimelineClip,
  project: Project,
  timeSec: number,
): {
  adjustments: ClipAdjustments;
  effectPreset: EffectPresetId;
  effectPresets: EffectPresetId[];
  mask: MaskConfig;
} {
  let combined = mergeAdjustments(
    clip.adjustments,
    project.globalAdjustments,
    project.hasGlobalAdjustmentLayer,
  );
  let effectPreset: EffectPresetId = 'none';
  const effectPresets: EffectPresetId[] = [];
  for (const preset of clip.effectPresets || []) {
    if (preset && preset !== 'none' && !effectPresets.includes(preset)) {
      effectPreset = preset;
      effectPresets.push(preset);
    }
  }
  let activeMask: MaskConfig =
    clip.mask && clip.mask.type !== 'none'
      ? clip.mask
      : project.globalMask && project.globalMask.type !== 'none'
        ? project.globalMask
        : createDefaultMask('adjustment');

  const clipIsBaked = isClipWithBakedEffects(clip);
  const layers: AdjustmentLayerClip[] = project.adjustmentClips || [];
  for (const layer of layers) {
    if (layer.ignoreBakedClips && clipIsBaked) continue;
    if (
      timeSec >= layer.timelineStart - 1e-4 &&
      timeSec <= layer.timelineStart + layer.duration + 1e-4
    ) {
      combined = mergeAdjustments(combined, layer.adjustments, true);
      if (layer.effectPreset && layer.effectPreset !== 'none') {
        effectPreset = layer.effectPreset;
        if (!effectPresets.includes(layer.effectPreset)) {
          effectPresets.push(layer.effectPreset);
        }
      }
      if (layer.mask && layer.mask.type !== 'none') {
        activeMask = layer.mask;
      }
    }
  }

  return { adjustments: combined, effectPreset, effectPresets, mask: activeMask };
}

/**
 * Returns every main-track clip strictly overlapped by `layer` (> `minOverlapSec`).
 * When `respectIgnoreBaked` is true and `layer.ignoreBakedClips` is enabled, clips that already
 * carry incorporated effects are excluded.
 */
export function findClipsAffectedByAdjustmentLayer(
  clips: TimelineClip[],
  layer: AdjustmentLayerClip,
  minOverlapSec = 0.02,
  respectIgnoreBaked = true,
): TimelineClip[] {
  const layerStart = layer.timelineStart;
  const layerEnd = layer.timelineStart + Math.max(0, layer.duration);
  if (layerEnd - layerStart <= minOverlapSec) return [];
  return clips.filter((clip) => {
    if (respectIgnoreBaked && layer.ignoreBakedClips && isClipWithBakedEffects(clip)) {
      return false;
    }
    const clipStart = clip.timelineStart;
    const clipEnd = clipStart + getClipDuration(clip);
    return Math.min(clipEnd, layerEnd) - Math.max(clipStart, layerStart) > minOverlapSec;
  });
}

/**
 * Bakes a specific Adjustment / Effect Layer (`layerId`) directly into each overlapped main-track
 * clip (merging color adjustments, preserving visual effect presets and selective mask), and removes
 * ONLY that layer from `project.adjustmentClips` so affected clips keep the exact look anywhere.
 */
export function bakeAdjustmentLayerIntoClips(
  project: Project,
  layerId: string,
  minOverlapSec = 0.02,
): { updatedProject: Project; affectedClipIds: string[] } | null {
  const layers = project.adjustmentClips || [];
  const layer = layers.find((a) => a.id === layerId);
  if (!layer) return null;

  const affected = findClipsAffectedByAdjustmentLayer(project.clips, layer, minOverlapSec, true);
  if (affected.length === 0) return null;

  const affectedIds = new Set(affected.map((c) => c.id));
  const hasLayerPreset = Boolean(layer.effectPreset && layer.effectPreset !== 'none');
  const hasLayerMask = Boolean(layer.mask && layer.mask.type !== 'none');

  const updatedClips = project.clips.map((clip) => {
    if (!affectedIds.has(clip.id)) return clip;
    const existingPresets = (clip.effectPresets || []).filter(
      (p): p is EffectPresetId => Boolean(p) && p !== 'none',
    );
    const nextPresets =
      hasLayerPreset && !existingPresets.includes(layer.effectPreset)
        ? [...existingPresets, layer.effectPreset]
        : [...existingPresets];

    return {
      ...clip,
      adjustments: mergeAdjustments(clip.adjustments, layer.adjustments, true),
      effectPresets: nextPresets,
      hasBakedEffects: true,
      mask: hasLayerMask ? structuredClone(layer.mask) : clip.mask,
    };
  });

  return {
    updatedProject: {
      ...project,
      clips: updatedClips,
      adjustmentClips: layers.filter((a) => a.id !== layerId),
    },
    affectedClipIds: affected.map((c) => c.id),
  };
}

export function getActiveOverlaysAtTime(
  overlays: OverlayClip[] | undefined,
  timeSec: number,
): { clip: OverlayClip; localTime: number; sourceTime: number }[] {
  if (!overlays || overlays.length === 0) return [];
  const list: { clip: OverlayClip; localTime: number; sourceTime: number }[] = [];
  for (const clip of overlays) {
    const dur = getOverlayClipDuration(clip);
    const end = clip.timelineStart + dur;
    if (timeSec >= clip.timelineStart - 1e-4 && timeSec <= end + 1e-4) {
      const localTime = Math.max(0, Math.min(dur, timeSec - clip.timelineStart));
      const sourceTime =
        clip.kind === 'image' ? 0 : Math.min(clip.trimEnd, clip.trimStart + localTime);
      list.push({ clip, localTime, sourceTime });
    }
  }
  return list;
}

export function getActiveTextClipsAtTime(
  textClips: TextOverlayClip[] | undefined,
  timeSec: number,
): { clip: TextOverlayClip; opacity: number }[] {
  if (!textClips || textClips.length === 0) return [];
  const active: { clip: TextOverlayClip; opacity: number }[] = [];
  for (const clip of textClips) {
    const end = clip.timelineStart + clip.duration;
    if (timeSec >= clip.timelineStart - 1e-4 && timeSec <= end + 1e-4) {
      const local = timeSec - clip.timelineStart;
      const rem = end - timeSec;
      let opacity = 1;
      if (clip.fadeIn > 0 && local < clip.fadeIn) {
        opacity *= Math.max(0, Math.min(1, local / clip.fadeIn));
      }
      if (clip.fadeOut > 0 && rem < clip.fadeOut) {
        opacity *= Math.max(0, Math.min(1, rem / clip.fadeOut));
      }
      active.push({ clip, opacity });
    }
  }
  return active;
}

/**
 * Deep-clones and pastes a copied layer (effect, subtitle, overlay, audio, or video clip) at `timeSec`.
 */
export function pasteClipboardItemIntoProject(
  project: Project,
  item: ClipboardLayerItem,
  timeSec: number,
  newId: string,
): { updatedProject: Project; pastedLayer: SelectedLayer } {
  const safeTime = Math.max(0, Number(timeSec.toFixed(3)));

  switch (item.kind) {
    case 'adjustment': {
      const cloned = structuredClone(item.clip);
      cloned.id = newId;
      cloned.timelineStart = safeTime;
      return {
        updatedProject: {
          ...project,
          adjustmentClips: [...(project.adjustmentClips || []), cloned],
        },
        pastedLayer: { kind: 'adjustment', id: newId },
      };
    }
    case 'text': {
      const cloned = structuredClone(item.clip);
      cloned.id = newId;
      cloned.timelineStart = safeTime;
      return {
        updatedProject: {
          ...project,
          textClips: [...(project.textClips || []), cloned],
        },
        pastedLayer: { kind: 'text', id: newId },
      };
    }
    case 'overlay': {
      const cloned = structuredClone(item.clip);
      cloned.id = newId;
      cloned.timelineStart = safeTime;
      return {
        updatedProject: {
          ...project,
          overlayClips: [...(project.overlayClips || []), cloned],
        },
        pastedLayer: { kind: 'overlay', id: newId },
      };
    }
    case 'audio': {
      const cloned = structuredClone(item.clip);
      cloned.id = newId;
      cloned.timelineStart = safeTime;
      return {
        updatedProject: {
          ...project,
          audioClips: [...(project.audioClips || []), cloned],
        },
        pastedLayer: { kind: 'audio', id: newId },
      };
    }
    case 'video': {
      const cloned = structuredClone(item.clip);
      cloned.id = newId;
      const hit = findClipAtTime(project.clips, safeTime);
      const next = [...project.clips];
      if (hit) {
        next.splice(hit.index + 1, 0, cloned);
      } else {
        next.push(cloned);
      }
      return {
        updatedProject: {
          ...project,
          clips: recomputeTimelineStarts(next),
        },
        pastedLayer: { kind: 'video', id: newId },
      };
    }
  }
}
