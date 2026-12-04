import { HSL_CHANNELS, cloneAdjustments, createDefaultAdjustments } from '../../constants/adjustments';
import type {
  AdjustmentLayerClip,
  AudioTrackClip,
  ClipAdjustments,
  ClipCrop,
  CropPreset,
  CurvePoint,
  EffectPresetId,
  HslChannelKey,
  KeyframeEasing,
  Project,
  TextOverlayClip,
  TimelineClip,
  TransformKeyframe,
} from '../../types/editor';

export const MIN_CLIP_DURATION_SEC = 0.1;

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

export function normalizeClip(clip: Partial<TimelineClip> & Pick<TimelineClip, 'id' | 'mediaId' | 'name' | 'sourceDuration' | 'trimStart' | 'trimEnd' | 'timelineStart'>): TimelineClip {
  return {
    speed: 1,
    volume: 1,
    muted: false,
    mirrorH: false,
    mirrorV: false,
    rotation: 0,
    scaleMode: 'fit',
    crop: createDefaultCrop(),
    keyframes: [],
    adjustments: createDefaultAdjustments(),
    animation: {
      inType: 'none',
      inDuration: 0.5,
      outType: 'none',
      outDuration: 0.5,
    },
    ...clip,
  };
}

export function normalizeProject(project: Project): Project {
  return {
    ...project,
    clips: (project.clips || []).map((c) => normalizeClip(c)),
    adjustmentClips: Array.isArray(project.adjustmentClips) ? project.adjustmentClips : [],
    audioClips: Array.isArray(project.audioClips) ? project.audioClips : [],
    textClips: Array.isArray(project.textClips) ? project.textClips : [],
  };
}

export function getClipDuration(clip: Pick<TimelineClip, 'trimStart' | 'trimEnd' | 'speed'>): number {
  const speed = Math.max(0.1, clip.speed || 1);
  return Math.max(MIN_CLIP_DURATION_SEC, (clip.trimEnd - clip.trimStart) / speed);
}

export function getAudioClipDuration(clip: Pick<AudioTrackClip, 'trimStart' | 'trimEnd'>): number {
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

export function getTotalProjectDuration(project: Pick<Project, 'clips' | 'adjustmentClips' | 'audioClips' | 'textClips'>): number {
  let maxEnd = getTotalTimelineDuration(project.clips);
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

export function findClipAtTime(
  clips: TimelineClip[],
  timeSec: number,
): { clip: TimelineClip; index: number; localTime: number; sourceTime: number } | null {
  if (clips.length === 0) return null;
  const clamped = Math.max(0, timeSec);
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    const dur = getClipDuration(clip);
    const end = clip.timelineStart + dur;
    const isLast = i === clips.length - 1;
    if (clamped >= clip.timelineStart - 1e-4 && (clamped < end - 1e-4 || (isLast && clamped <= end + 1e-4))) {
      const localTime = Math.max(0, Math.min(dur, clamped - clip.timelineStart));
      const sourceTime = Math.min(
        clip.trimEnd,
        Math.max(clip.trimStart, clip.trimStart + localTime * Math.max(0.1, clip.speed)),
      );
      return { clip, index: i, localTime, sourceTime };
    }
  }
  return null;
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

/**
 * Evaluates Vegas/CapCut-style manual zoom/pan/rotation keyframes at local clip time.
 */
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

/**
 * Computes centered crop margins (left/right/top/bottom) for a desired crop aspect ratio.
 */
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
    // Crop left & right
    const keepWidthRatio = target / videoAspect;
    const margin = Math.min(0.45, Math.max(0, (1 - keepWidthRatio) / 2));
    return { left: margin, right: margin, top: 0, bottom: 0, fineRotationDeg, preset };
  }
  // Crop top & bottom
  const keepHeightRatio = videoAspect / target;
  const margin = Math.min(0.45, Math.max(0, (1 - keepHeightRatio) / 2));
  return { left: 0, right: 0, top: margin, bottom: margin, fineRotationDeg, preset };
}

/**
 * Splits a clip at the current playhead time, preserving adjustments, crop, and remapping keyframes.
 */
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

  const splitSourceTime = target.trimStart + localTime * target.speed;
  const rightId = generateId();

  // Split & remap keyframes seamlessly (evaluating boundary state if keyframes straddle the cut)
  const kfs = target.keyframes || [];
  let leftKeyframes: TransformKeyframe[] = [];
  let rightKeyframes: TransformKeyframe[] = [];
  if (kfs.length > 0) {
    const boundaryPose = evaluateClipKeyframes(kfs, localTime);
    leftKeyframes = kfs
      .filter((k) => k.time <= localTime + 0.001)
      .map((k) => ({ ...k }));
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

  const leftClip = clampAnimationDurations({
    ...target,
    trimEnd: splitSourceTime,
    crop: { ...(target.crop || createDefaultCrop()) },
    keyframes: leftKeyframes,
    adjustments: cloneAdjustments(target.adjustments),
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
    trimStart: splitSourceTime,
    crop: { ...(target.crop || createDefaultCrop()) },
    keyframes: rightKeyframes,
    adjustments: cloneAdjustments(target.adjustments),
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

/**
 * Trims either the start or end handle of a clip in timeline seconds, keeping magnetic alignment.
 */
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

  if (edge === 'start') {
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

  const updated = clampAnimationDurations({
    ...clip,
    trimStart: nextTrimStart,
    trimEnd: nextTrimEnd,
  });

  const next = [...clips];
  next[idx] = updated;
  return recomputeTimelineStarts(next);
}

/**
 * Deterministic trim based on initial clip bounds + total accumulated timeline delta (zero drift while dragging).
 */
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

  if (edge === 'start') {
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

/**
 * Trims start or end of any overlay span (Adjustment/Effect Layer or Text/Subtitle Layer).
 */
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

/**
 * Trims start or end of an audio track clip using initial snapshot values.
 */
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

export interface AnimationPose {
  opacity: number;
  scale: number;
  translateX: number; // normalized [-1..1]
  translateY: number; // normalized [-1..1]
  blur: number; // 0..1
  flashColor: [number, number, number];
  flashAlpha: number; // 0..1
  audioGain: number; // 0..1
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
    const p = Math.max(0, Math.min(1, timeRemaining / outDuration)); // 1 -> 0
    const outProgress = 1 - p; // 0 -> 1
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

/**
 * Merges clip-level adjustments with an overlay/global adjustment.
 */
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
 * Evaluates effective color adjustments + active visual effect preset at a given timeline timestamp.
 */
export function getEffectiveAdjustmentsAtTime(
  clip: TimelineClip,
  project: Project,
  timeSec: number,
): { adjustments: ClipAdjustments; effectPreset: EffectPresetId } {
  let combined = mergeAdjustments(
    clip.adjustments,
    project.globalAdjustments,
    project.hasGlobalAdjustmentLayer,
  );
  let effectPreset: EffectPresetId = 'none';

  const layers: AdjustmentLayerClip[] = project.adjustmentClips || [];
  for (const layer of layers) {
    if (timeSec >= layer.timelineStart - 1e-4 && timeSec <= layer.timelineStart + layer.duration + 1e-4) {
      combined = mergeAdjustments(combined, layer.adjustments, true);
      if (layer.effectPreset && layer.effectPreset !== 'none') {
        effectPreset = layer.effectPreset;
      }
    }
  }

  return { adjustments: combined, effectPreset };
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
