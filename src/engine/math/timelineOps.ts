import { cloneAdjustments } from '../../constants/adjustments';
import type {
  ClipAdjustments,
  CurvePoint,
  HslChannelKey,
  TimelineClip,
} from '../../types/editor';
import { HSL_CHANNELS } from '../../constants/adjustments';

export const MIN_CLIP_DURATION_SEC = 0.1;

export function getClipDuration(clip: Pick<TimelineClip, 'trimStart' | 'trimEnd' | 'speed'>): number {
  const speed = Math.max(0.1, clip.speed || 1);
  return Math.max(MIN_CLIP_DURATION_SEC, (clip.trimEnd - clip.trimStart) / speed);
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
 * Splits a clip at the current playhead time, preserving adjustments and splitting In/Out animations.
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

  const leftClip = clampAnimationDurations({
    ...target,
    trimEnd: splitSourceTime,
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

  // When both clip and global curves are modified, evaluate composite at 9 samples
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
 * Merges clip-level adjustments with the project's global adjustment layer.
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
