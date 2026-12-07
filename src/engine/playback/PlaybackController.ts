import { HSL_CHANNELS, hasAnyAdjustment, isCurvesModified } from '../../constants/adjustments';
import type {
  AudioTrackClip,
  ClipAdjustments,
  EffectPresetId,
  MaskConfig,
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
  extractAudioRangeAsAdts,
  parseMp4AudioTrackFromBlob,
  type Mp4AudioTrackInfo,
} from '../audio/mp4AudioExtractor';
import {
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
  type AnimationPose,
} from '../math/timelineOps';
import { drawTextOverlays } from '../render/textOverlayRenderer';
import type { RenderFrameParams, RenderOverlayParams, VideoRenderer } from '../webgl/VideoRenderer';

type TimeListener = (timeSec: number, isPlaying: boolean) => void;

const MAX_VARISPEED_DECODE_BYTES = 120 * 1024 * 1024;
const MAX_DECOUPLED_CLIP_AUDIO_SEC = 45;
const MAX_DECOUPLED_AUDIO_CACHE = 6;
const MAX_DECOUPLED_FALLBACK_BYTES = 25 * 1024 * 1024;

const IS_APPLE_MOBILE =
  typeof navigator !== 'undefined' &&
  (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

function configurePlaybackAudioSession() {
  try {
    const nav = navigator as Navigator & { audioSession?: { type: string } };
    if (nav.audioSession && nav.audioSession.type !== 'playback') {
      nav.audioSession.type = 'playback';
    }
  } catch {
    // ignore on browsers without Navigator.audioSession
  }
}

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

/**
 * Returns true if `nextClip` is a seamless contiguous continuation of `prevClip` in the exact same
 * source video file (e.g. user split a clip to add zoom/speed/color on part 2 without deleting a gap).
 * In that case, keeping the active <video> rolling without pausing or swapping gives a 0ms cut!
 */
export function isContiguousVideoCut(
  prevClip: TimelineClip | null | undefined,
  nextClip: TimelineClip | null | undefined,
): boolean {
  if (!prevClip || !nextClip) return false;
  if (prevClip.isFreezeFrame || nextClip.isFreezeFrame) return false;
  if (prevClip.reversed || nextClip.reversed) return false;
  if (prevClip.mediaId !== nextClip.mediaId) return false;
  return Math.abs(prevClip.trimEnd - nextClip.trimStart) < 0.06;
}

/**
 * Finds the next clip after `currentIndex` that will actually require swapping to the standby decoder
 * (skipping over contiguous same-file splits so standbyVideo is already pre-positioned for the next real jump!).
 */
export function findNextJumpClip(
  clips: TimelineClip[],
  currentIndex: number,
): { clip: TimelineClip; index: number } | null {
  let prev = clips[currentIndex];
  if (!prev) return null;
  for (let i = currentIndex + 1; i < clips.length; i++) {
    const candidate = clips[i];
    if (candidate.isFreezeFrame) {
      prev = candidate;
      continue;
    }
    if (!isContiguousVideoCut(prev, candidate)) {
      return { clip: candidate, index: i };
    }
    prev = candidate;
  }
  return null;
}

/**
 * Computes where to pre-stage standbyVideo before a non-contiguous jump cut and how early to begin
 * silent hardware pre-roll. Uses a 450ms–550ms lead so iOS 4K60 HEVC AVPlayer has ample runway to
 * decode the preceding IDR GOP and lock onto 60fps BEFORE the cut millisecond arrives!
 */
export function computePrerollStageTime(
  trimStart: number,
  nextSpeed: number,
  reversed: boolean,
  trimEnd: number,
): { stageTime: number; prerollWindowSec: number; hasLongLead: boolean } {
  const targetStart = reversed ? trimEnd : trimStart;
  if (reversed) {
    return { stageTime: Math.max(0.001, targetStart), prerollWindowSec: 0, hasLongLead: false };
  }
  const rate = Math.max(0.25, Math.min(4, nextSpeed || 1));
  const desiredLead = 0.16 * rate;
  if (targetStart >= 0.2 * rate) {
    return {
      stageTime: Math.max(0.001, targetStart - desiredLead),
      prerollWindowSec: 0.22,
      hasLongLead: true,
    };
  }
  if (targetStart >= 0.08 * rate) {
    const shortLead = Math.min(desiredLead, targetStart * 0.8);
    return {
      stageTime: Math.max(0.001, targetStart - shortLead),
      prerollWindowSec: Math.min(0.22, shortLead / rate + 0.05),
      hasLongLead: true,
    };
  }
  return {
    stageTime: Math.max(0.001, targetStart),
    prerollWindowSec: 0.085,
    hasLongLead: false,
  };
}

/**
 * Broadcast-style Phase-Locked Loop (PLL) rate controller for silent standby pre-roll.
 * Gently nudges standbyVideo.playbackRate so it arrives on `trimStart` at the exact cut frame
 * with ZERO seeks, compensating for variable iOS 4K60 HEVC AVPlayer spin-up latency (30ms–400ms).
 */
export function computePrerollPlaybackRate(
  standbyCurrentTime: number,
  trimStart: number,
  remainingSec: number,
  targetRate: number,
): number {
  const base = Math.max(0.25, Math.min(4, targetRate || 1));
  if (remainingSec <= 0.04) return base;
  const idealTime = trimStart - remainingSec * base;
  const err = standbyCurrentTime - idealTime;
  if (Math.abs(err) <= 0.025) return base;
  const factor = err > 0 ? Math.max(0.55, 1 - err * 2.2) : Math.min(1.65, 1 - err * 2.5);
  return Math.max(0.25, Math.min(4, base * factor));
}

export function hasWebGlOnlyAdjustments(
  adj: ClipAdjustments,
  effectPreset: EffectPresetId,
  mask?: MaskConfig,
): boolean {
  if (effectPreset !== 'none') return true;
  if (mask && mask.type !== 'none') return true;
  if (adj.sharpen > 0 || adj.clarity > 0 || adj.grain > 0 || adj.aberration > 0) {
    return true;
  }
  const cw = adj.colorWheels;
  if (
    cw.shadows.x !== 0 ||
    cw.shadows.y !== 0 ||
    cw.shadows.luma !== 0 ||
    cw.midtones.x !== 0 ||
    cw.midtones.y !== 0 ||
    cw.midtones.luma !== 0 ||
    cw.highlights.x !== 0 ||
    cw.highlights.y !== 0 ||
    cw.highlights.luma !== 0 ||
    cw.global.x !== 0 ||
    cw.global.y !== 0 ||
    cw.global.luma !== 0
  ) {
    return true;
  }
  for (let i = 0; i < HSL_CHANNELS.length; i++) {
    const ch = adj.hsl[HSL_CHANNELS[i].key];
    if (ch.hue !== 0 || ch.saturation !== 0 || ch.luminance !== 0) return true;
  }
  return isCurvesModified(adj.curves);
}

/**
 * Determines whether the current frame can run on the zero-copy native hardware <video> layer
 * (locked 60fps on iPhone Metal / GPU overlay, 0ms CPU copy, 0ms A/V desync).
 */
export function canUseDirectHardwareVideo(opts: {
  clip: TimelineClip;
  project: Project;
  adjustments: ClipAdjustments;
  effectPreset: EffectPresetId;
  mask?: MaskConfig;
  pose: AnimationPose;
  hasActiveTransition: boolean;
  hasActiveOverlays: boolean;
  bypassAdjustments: boolean;
  isPlaying: boolean;
  turboMode?: boolean;
}): boolean {
  const {
    clip,
    project,
    adjustments,
    effectPreset,
    mask,
    hasActiveTransition,
    hasActiveOverlays,
    bypassAdjustments,
    isPlaying,
    turboMode = false,
  } = opts;

  if (clip.isFreezeFrame) return false;

  // In Turbo 60fps mode during active playback, ALWAYS stay on native hardware <video> (guaranteed 60fps!)
  if (turboMode && isPlaying) return true;

  if (hasActiveTransition || hasActiveOverlays) return false;
  if (project.canvasBackground?.mode === 'blur') return false;

  // During active live playback: ALWAYS stay on the zero-copy native hardware <video> layer for all
  // color, lighting, detail & preset effects (never drop to slow WebGL2 GPU readback during playback!),
  // EXCEPT cutout masks which truly punch alpha holes.
  if (isPlaying) {
    if (mask && mask.type !== 'none' && mask.mode === 'cutout') return false;
    return true;
  }

  if (bypassAdjustments) return true;
  if (hasWebGlOnlyAdjustments(adjustments, effectPreset, mask)) return false;

  // While paused with color adjustments or edge crop active, show 100% pixel-exact WebGL2;
  // while playing live, fly at locked 60fps on native hardware <video> with GPU CSS filter + pure-alpha color overlay!
  const hasEdgeCrop =
    clip.crop &&
    (clip.crop.left > 0.001 ||
      clip.crop.right > 0.001 ||
      clip.crop.top > 0.001 ||
      clip.crop.bottom > 0.001);
  if (hasAnyAdjustment(adjustments) || hasEdgeCrop || clip.rotation === 90 || clip.rotation === 270) {
    return false;
  }
  return true;
}

function sampleCurveAt(points: { x: number; y: number }[] | undefined, x: number): number {
  if (!points || points.length === 0) return x;
  const sorted = [...points].sort((a, b) => a.x - b.x);
  if (x <= sorted[0].x) return sorted[0].y;
  if (x >= sorted[sorted.length - 1].x) return sorted[sorted.length - 1].y;
  for (let i = 0; i < sorted.length - 1; i++) {
    const p0 = sorted[i];
    const p1 = sorted[i + 1];
    if (x >= p0.x && x <= p1.x) {
      const span = Math.max(0.0001, p1.x - p0.x);
      return p0.y + ((x - p0.x) / span) * (p1.y - p0.y);
    }
  }
  return x;
}

export function buildDirectHardwareCssFilter(
  adj: ClipAdjustments,
  bypass: boolean,
  blurAmount = 0,
  effectPreset: EffectPresetId | EffectPresetId[] = 'none',
  opts?: { lightMode?: boolean; allowBlur?: boolean },
): string {
  if (opts?.lightMode) {
    return 'none';
  }
  const presets = Array.isArray(effectPreset)
    ? effectPreset
    : effectPreset && effectPreset !== 'none'
      ? [effectPreset]
      : [];
  const hasPreset = (p: EffectPresetId) => presets.includes(p);

  const parts: string[] = [];
  if (!bypass) {
    let curveLumaShift = 0;
    let curveContrastShift = 0;
    if (isCurvesModified(adj.curves)) {
      const y25 = sampleCurveAt(adj.curves.master, 0.25);
      const y50 = sampleCurveAt(adj.curves.master, 0.5);
      const y75 = sampleCurveAt(adj.curves.master, 0.75);
      curveLumaShift = (y50 - 0.5) * 1.15;
      curveContrastShift = ((y75 - y25) - 0.5) * 1.1;
    }

    const cw = adj.colorWheels;
    const wheelLumaShift =
      (cw.global.luma * 0.45 +
        cw.midtones.luma * 0.25 +
        cw.highlights.luma * 0.15 +
        cw.shadows.luma * 0.15) /
      90;

    let hslSatSum = 0;
    let hslLumSum = 0;
    for (let i = 0; i < HSL_CHANNELS.length; i++) {
      const ch = adj.hsl[HSL_CHANNELS[i].key];
      hslSatSum += ch.saturation;
      hslLumSum += ch.luminance;
    }
    const hslSatAvg = hslSatSum / HSL_CHANNELS.length;
    const hslLumShift = hslLumSum / (HSL_CHANNELS.length * 160);

    let presetBright = 0;
    let presetContrast = 0;
    let presetSat = 0;
    if (hasPreset('cinema-glow')) {
      presetBright += 0.08;
      presetContrast += 0.12;
      presetSat += 0.14;
    }
    if (hasPreset('retro-vhs')) {
      presetContrast += 0.09;
      presetSat -= 0.16;
    }
    if (hasPreset('rgb-glitch')) {
      presetContrast += 0.14;
      presetSat += 0.28;
    }
    if (hasPreset('blur-dream')) {
      presetBright += 0.06;
    }

    // Combine exposure, brightness, brilliance, highlights, shadows, curves, colorWheels & stacked presets into single hardware filter
    const lumShift =
      adj.brightness / 100 +
      adj.brilliance / 140 +
      adj.shadows / 180 +
      adj.highlights / 220 +
      curveLumaShift +
      wheelLumaShift +
      hslLumShift +
      presetBright;
    if (Math.abs(lumShift) > 0.002 || adj.exposure !== 0) {
      const b = Math.max(0.15, (1 + lumShift) * Math.pow(2, adj.exposure / 70));
      parts.push(`brightness(${b.toFixed(3)})`);
    }
    const contrastNet =
      adj.contrast / 65 -
      adj.fade / 260 +
      adj.clarity / 180 +
      adj.sharpen / 280 +
      curveContrastShift +
      presetContrast;
    if (Math.abs(contrastNet) > 0.002) {
      const c = Math.max(0.2, 1 + contrastNet);
      parts.push(`contrast(${c.toFixed(3)})`);
    }
    if (hasPreset('noir-grain')) {
      parts.push('grayscale(1)');
      parts.push('contrast(1.25)');
    } else {
      const netSat = 1 + adj.saturation / 50 + hslSatAvg / 85 + presetSat;
      if (Math.abs(netSat - 1) > 0.01) {
        parts.push(`saturate(${Math.max(0, netSat).toFixed(3)})`);
      }
    }
    if (hasPreset('retro-vhs')) {
      parts.push('sepia(0.14)');
    } else if (adj.temp > 2) {
      parts.push(`sepia(${Math.min(0.45, (adj.temp / 50) * 0.32).toFixed(3)})`);
    }
    if (Math.abs(adj.tint) > 2) {
      parts.push(`hue-rotate(${(-adj.tint * 0.35).toFixed(1)}deg)`);
    }
  }
  const allowBlur = opts?.allowBlur !== false;
  const effBlur = allowBlur ? Math.max(blurAmount, !bypass && hasPreset('blur-dream') ? 0.24 : 0) : 0;
  if (effBlur > 0.005) {
    parts.push(`blur(${(effBlur * 12).toFixed(1)}px)`);
  }
  return parts.length > 0 ? parts.join(' ') : 'none';
}

export function buildDirectColorOverlayCss(
  adj: ClipAdjustments,
  bypass: boolean,
  effectPreset: EffectPresetId | EffectPresetId[] = 'none',
  lightMode = false,
): { background: string; mixBlendMode: string; opacity: number } {
  if (bypass) return { background: 'transparent', mixBlendMode: 'normal', opacity: 0 };

  const presets = Array.isArray(effectPreset)
    ? effectPreset
    : effectPreset && effectPreset !== 'none'
      ? [effectPreset]
      : [];
  const hasPreset = (p: EffectPresetId) => presets.includes(p);

  let rAcc = 0;
  let gAcc = 0;
  let bAcc = 0;
  let weightAcc = 0;

  if (adj.temp < -2) {
    const w = Math.min(0.32, (-adj.temp / 50) * 0.28);
    rAcc += 50 * w;
    gAcc += 145 * w;
    bAcc += 255 * w;
    weightAcc += w;
  } else if (adj.temp > 2) {
    const w = Math.min(0.28, (adj.temp / 50) * 0.24);
    rAcc += 255 * w;
    gAcc += 165 * w;
    bAcc += 65 * w;
    weightAcc += w;
  }

  if (adj.tint < -2) {
    const w = Math.min(0.22, (-adj.tint / 50) * 0.18);
    rAcc += 70 * w;
    gAcc += 225 * w;
    bAcc += 140 * w;
    weightAcc += w;
  } else if (adj.tint > 2) {
    const w = Math.min(0.22, (adj.tint / 50) * 0.18);
    rAcc += 225 * w;
    gAcc += 85 * w;
    bAcc += 185 * w;
    weightAcc += w;
  }

  if (adj.fade > 2) {
    const w = Math.min(0.36, (adj.fade / 100) * 0.34);
    rAcc += 42 * w;
    gAcc += 44 * w;
    bAcc += 52 * w;
    weightAcc += w;
  }

  const cw = adj.colorWheels;
  const wheelX = (cw.global.x + cw.midtones.x + cw.highlights.x * 0.6 + cw.shadows.x * 0.6) / 2.2;
  const wheelY = (cw.global.y + cw.midtones.y + cw.highlights.y * 0.6 + cw.shadows.y * 0.6) / 2.2;
  const wheelMag = Math.hypot(wheelX, wheelY);
  if (wheelMag > 0.03) {
    const w = Math.min(0.26, wheelMag * 0.24);
    const angle = Math.atan2(wheelY, wheelX);
    const r = Math.round(128 + 127 * Math.cos(angle));
    const g = Math.round(128 + 127 * Math.cos(angle - 2.0943951));
    const b = Math.round(128 + 127 * Math.cos(angle - 4.1887902));
    rAcc += r * w;
    gAcc += g * w;
    bAcc += b * w;
    weightAcc += w;
  }

  if (isCurvesModified(adj.curves)) {
    const rDelta = sampleCurveAt(adj.curves.red, 0.5) - 0.5;
    const gDelta = sampleCurveAt(adj.curves.green, 0.5) - 0.5;
    const bDelta = sampleCurveAt(adj.curves.blue, 0.5) - 0.5;
    const maxDelta = Math.max(Math.abs(rDelta), Math.abs(gDelta), Math.abs(bDelta));
    if (maxDelta > 0.02) {
      const w = Math.min(0.24, maxDelta * 0.55);
      rAcc += Math.max(0, Math.min(255, Math.round(128 + rDelta * 255))) * w;
      gAcc += Math.max(0, Math.min(255, Math.round(128 + gDelta * 255))) * w;
      bAcc += Math.max(0, Math.min(255, Math.round(128 + bDelta * 255))) * w;
      weightAcc += w;
    }
  }

  if (hasPreset('cinema-glow')) {
    const w = 0.16;
    rAcc += 255 * w;
    gAcc += 196 * w;
    bAcc += 110 * w;
    weightAcc += w;
  }
  if (hasPreset('retro-vhs')) {
    const w = 0.16;
    rAcc += 195 * w;
    gAcc += 110 * w;
    bAcc += 225 * w;
    weightAcc += w;
  }

  if (lightMode) {
    const lShift = adj.brightness / 100 + adj.exposure / 90 + adj.brilliance / 150;
    if (lShift > 0.03) {
      const w = Math.min(0.28, lShift * 0.35);
      rAcc += 255 * w;
      gAcc += 255 * w;
      bAcc += 255 * w;
      weightAcc += w;
    } else if (lShift < -0.03) {
      const w = Math.min(0.36, -lShift * 0.45);
      weightAcc += w;
    }
  }

  if (weightAcc <= 0.002) {
    return { background: 'transparent', mixBlendMode: 'normal', opacity: 0 };
  }
  const r = Math.max(0, Math.min(255, Math.round(rAcc / weightAcc)));
  const g = Math.max(0, Math.min(255, Math.round(gAcc / weightAcc)));
  const b = Math.max(0, Math.min(255, Math.round(bAcc / weightAcc)));
  return {
    background: `rgb(${r}, ${g}, ${b})`,
    mixBlendMode: 'normal',
    opacity: Math.min(0.48, weightAcc),
  };
}

export function buildCssMaskImageFromConfig(mask?: MaskConfig): string {
  if (!mask || mask.type === 'none' || mask.mode === 'cutout') return 'none';
  const xPct = Math.round(mask.x * 100);
  const yPct = Math.round((1 - mask.y) * 100);
  const feather = Math.max(4, Math.min(48, Math.round((mask.feather ?? 28) * 0.45)));
  const c0 = mask.invert ? 'rgba(0,0,0,0)' : 'rgba(0,0,0,1)';
  const c1 = mask.invert ? 'rgba(0,0,0,1)' : 'rgba(0,0,0,0)';

  if (mask.type === 'linear') {
    const deg = Math.round(mask.angleDeg);
    return `linear-gradient(${deg}deg, ${c0} ${Math.max(5, yPct - feather)}%, ${c1} ${Math.min(95, yPct + feather)}%)`;
  }
  if (mask.type === 'radial') {
    const rx = Math.max(12, Math.round(mask.width * 100));
    const ry = Math.max(12, Math.round(mask.height * 100));
    return `radial-gradient(${rx}% ${ry}% at ${xPct}% ${Math.round(mask.y * 100)}%, ${c0} ${Math.max(10, 75 - feather)}%, ${c1} 100%)`;
  }
  return 'none';
}

export function buildDirectEffectOverlayCss(
  adj: ClipAdjustments,
  effectPresets: EffectPresetId[],
  bypass: boolean,
  timeSec: number,
  mask?: MaskConfig,
): {
  backgroundImage: string;
  boxShadow: string;
  opacity: number;
  maskImage: string;
  transform: string;
} {
  const maskImage = buildCssMaskImageFromConfig(mask);
  if (bypass) {
    return { backgroundImage: 'none', boxShadow: 'none', opacity: 0, maskImage, transform: 'none' };
  }

  const has = (p: EffectPresetId) => effectPresets.includes(p);
  const layers: string[] = [];
  const shadows: string[] = [];
  let transform = 'none';

  const tick12 = Math.floor(timeSec * 12);

  if (has('cinema-glow')) {
    layers.push(
      'radial-gradient(circle at 50% 42%, rgba(255,214,138,0.28) 0%, rgba(255,172,68,0.10) 52%, rgba(0,0,0,0) 86%)',
    );
  }
  if (has('blur-dream')) {
    layers.push(
      'radial-gradient(circle at 50% 50%, rgba(255,236,248,0.22) 0%, rgba(196,228,255,0.14) 65%, rgba(0,0,0,0) 100%)',
    );
  }
  if (has('retro-vhs')) {
    const rollY = Math.round(((timeSec * 36) % 100) * 10) / 10;
    layers.push(
      `linear-gradient(180deg, transparent ${Math.max(0, rollY - 7)}%, rgba(255,255,255,0.14) ${rollY}%, transparent ${Math.min(100, rollY + 7)}%)`,
    );
    layers.push(
      'repeating-linear-gradient(0deg, rgba(0,0,0,0.24) 0px, rgba(0,0,0,0.24) 1px, rgba(255,255,255,0.03) 1px, rgba(255,255,255,0.03) 3px)',
    );
  }
  if (has('rgb-glitch')) {
    const bandA = ((tick12 * 37) % 72) + 8;
    const bandB = ((tick12 * 53) % 72) + 12;
    const shiftDir = tick12 % 2 === 0 ? 2 : -2;
    layers.push(
      `linear-gradient(180deg, transparent ${bandA}%, rgba(0,229,223,0.26) ${bandA + 1.5}%, rgba(236,72,153,0.24) ${bandA + 3}%, transparent ${bandA + 5}%)`,
    );
    layers.push(
      `linear-gradient(180deg, transparent ${bandB}%, rgba(244,63,94,0.22) ${bandB + 1.2}%, rgba(56,189,248,0.22) ${bandB + 2.6}%, transparent ${bandB + 4}%)`,
    );
    shadows.push(`inset ${shiftDir * 2}px 0 0 rgba(0,229,223,0.34)`);
    shadows.push(`inset ${-shiftDir * 2}px 0 0 rgba(236,72,153,0.34)`);
    if (tick12 % 5 === 0) {
      transform = `translate3d(${shiftDir * 1.5}px, 0, 0)`;
    }
  }
  if (has('noir-grain') || adj.grain > 5) {
    const grainAlpha = has('noir-grain') ? 0.14 : Math.min(0.22, (adj.grain / 100) * 0.22);
    const gx = (tick12 * 7) % 16;
    const gy = (tick12 * 11) % 16;
    layers.push(
      `repeating-radial-gradient(circle at ${gx}px ${gy}px, rgba(255,255,255,${grainAlpha.toFixed(2)}) 0px, rgba(0,0,0,${grainAlpha.toFixed(2)}) 1.5px, transparent 3px)`,
    );
  }
  if (adj.aberration > 5) {
    const px = Math.max(1, Math.round((adj.aberration / 100) * 5));
    shadows.push(`inset ${px}px 0 0 rgba(255,48,64,0.28)`);
    shadows.push(`inset ${-px}px 0 0 rgba(0,229,223,0.28)`);
  }

  if (layers.length === 0 && shadows.length === 0) {
    return { backgroundImage: 'none', boxShadow: 'none', opacity: 0, maskImage, transform: 'none' };
  }
  return {
    backgroundImage: layers.length > 0 ? layers.join(', ') : 'none',
    boxShadow: shadows.length > 0 ? shadows.join(', ') : 'none',
    opacity: 1,
    maskImage,
    transform,
  };
}

export function buildDirectVignetteCss(
  adj: ClipAdjustments,
  bypass: boolean,
): { background: string; opacity: number } {
  if (bypass || Math.abs(adj.vignette) < 1) {
    return { background: 'none', opacity: 0 };
  }
  const strength = Math.min(0.9, (Math.abs(adj.vignette) / 50) * 0.85);
  const rgb = adj.vignette < 0 ? '0,0,0' : '255,255,255';
  return {
    background: `radial-gradient(circle, rgba(${rgb},0) 40%, rgba(${rgb},${strength.toFixed(3)}) 100%)`,
    opacity: 1,
  };
}

export class PlaybackController {
  private domHost: HTMLDivElement;
  private videoA: HTMLVideoElement;
  private videoB: HTMLVideoElement;
  private activeSlot: 'A' | 'B' = 'A';
  private loadedMediaA: string | null = null;
  private loadedMediaB: string | null = null;
  private slotBBlobUrl: string | null = null;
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

  // Live Web Audio Varispeed & Decoupled Zero-RAM AAC Cut Audio Engine (zero CoreAudio mute-toggle stalls on iOS!)
  private liveAudioCtx: AudioContext | null = null;
  private cutClockOffsetSec = 0;
  private visibilityHandler: (() => void) | null = null;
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
  private mp4AudioTrackCache = new Map<string, Mp4AudioTrackInfo | null>();
  private mp4AudioTrackPending = new Set<string>();
  private decoupledClipAudioCache = new Map<
    string,
    { buffer: AudioBuffer; actualStartSec: number } | null
  >();
  private decoupledClipAudioPending = new Set<string>();
  private activeDecoupledAudioNode: {
    clipId: string;
    sig: string;
    source: AudioBufferSourceNode;
    gain: GainNode;
    startedAtCtx: number;
    startedAtLocal: number;
  } | null = null;

  private renderer: VideoRenderer | null = null;
  private webglCanvas: HTMLCanvasElement | null = null;
  private videoStageEl: HTMLDivElement | null = null;
  private colorOverlayEl: HTMLDivElement | null = null;
  private effectOverlayEl: HTMLDivElement | null = null;
  private vignetteOverlayEl: HTMLDivElement | null = null;
  private flashOverlayEl: HTMLDivElement | null = null;
  private overlayCanvas: HTMLCanvasElement | null = null;
  private project: Project | null = null;
  private mediaMap: Record<string, MediaAsset> = {};

  private renderMode: 'hardware' | 'webgl' = 'webgl';
  private turboMode = false;
  private avgWebGlMs = 4;
  private lastWebGlDrawPerf = 0;
  private lastDirectStyleSig = '';
  private modeListeners = new Set<(mode: 'hardware' | 'webgl', turbo: boolean) => void>();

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
  private currentClipRef: TimelineClip | null = null;
  private lastDriftSeekPerf = 0;
  private lastPreloadedForClipId: string | null = null;
  private preloadedTargetClipId: string | null = null;
  private prerollingClipId: string | null = null;
  private unlockedSlotA = false;
  private unlockedSlotB = false;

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
    this.lastDirectStyleSig = '';
  }

  public getRenderMode(): 'hardware' | 'webgl' {
    return this.renderMode;
  }

  public getTurboMode(): boolean {
    return this.turboMode;
  }

  public setTurboMode(enabled: boolean) {
    if (this.turboMode === enabled) return;
    this.turboMode = enabled;
    this.visualDirty = true;
    this.lastDirectStyleSig = '';
    for (const cb of this.modeListeners) cb(this.renderMode, this.turboMode);
    this.renderCurrentFrame();
  }

  public subscribeRenderMode(cb: (mode: 'hardware' | 'webgl', turbo: boolean) => void): () => void {
    this.modeListeners.add(cb);
    cb(this.renderMode, this.turboMode);
    return () => {
      this.modeListeners.delete(cb);
    };
  }

  private setRenderMode(mode: 'hardware' | 'webgl') {
    if (this.renderMode === mode) return;
    this.renderMode = mode;
    if (this.webglCanvas) {
      this.webglCanvas.style.opacity = mode === 'hardware' ? '0' : '1';
    }
    if (mode === 'webgl') {
      this.parkVideoElement(this.videoA);
      this.parkVideoElement(this.videoB);
      if (this.colorOverlayEl) this.colorOverlayEl.style.opacity = '0';
      if (this.effectOverlayEl) this.effectOverlayEl.style.opacity = '0';
      if (this.vignetteOverlayEl) this.vignetteOverlayEl.style.opacity = '0';
      if (this.flashOverlayEl) this.flashOverlayEl.style.opacity = '0';
      this.lastDirectStyleSig = '';
    }
    for (const cb of this.modeListeners) cb(mode, this.turboMode);
  }

  private parkVideoElement(v: HTMLVideoElement) {
    v.style.position = 'absolute';
    v.style.left = '0';
    v.style.top = '0';
    // When mounted inside the preview stage, keep full 100% size so cutting between A <-> B
    // is a pure GPU opacity/zIndex flip (zero layout thrash & zero iOS AVPlayerLayer reallocation!).
    if (this.videoStageEl && v.parentElement === this.videoStageEl) {
      v.style.width = '100%';
      v.style.height = '100%';
      // 0.004 -> alpha = 1/255 in 8-bit compositing: invisible to the eye, yet impossible for iOS WebKit
      // to cull from the CALayer tree, keeping standbyVideo's hardware decoder warm during pre-roll!
      v.style.opacity = '0.004';
      v.style.transform = 'translateZ(0)';
      v.style.backfaceVisibility = 'hidden';
    } else {
      v.style.width = '16px';
      v.style.height = '16px';
      v.style.opacity = '0.01';
      v.style.transform = 'none';
    }
    v.style.clipPath = 'none';
    v.style.filter = 'none';
    v.style.zIndex = '0';
    v.style.pointerEvents = 'none';
  }

  public attachVideoStage(
    stageEl: HTMLDivElement | null,
    flashEl: HTMLDivElement | null,
    webglCanvas: HTMLCanvasElement | null,
    colorOverlayEl?: HTMLDivElement | null,
    vignetteOverlayEl?: HTMLDivElement | null,
    effectOverlayEl?: HTMLDivElement | null,
  ) {
    this.videoStageEl = stageEl;
    this.flashOverlayEl = flashEl;
    this.colorOverlayEl = colorOverlayEl ?? null;
    this.effectOverlayEl = effectOverlayEl ?? null;
    this.vignetteOverlayEl = vignetteOverlayEl ?? null;
    this.webglCanvas = webglCanvas;

    const targetParent = stageEl || this.domHost;
    if (this.videoA.parentElement !== targetParent) targetParent.appendChild(this.videoA);
    if (this.videoB.parentElement !== targetParent) targetParent.appendChild(this.videoB);
    this.parkVideoElement(this.videoA);
    this.parkVideoElement(this.videoB);
    this.renderMode = 'webgl';
    this.lastDirectStyleSig = '';
    if (webglCanvas) webglCanvas.style.opacity = '1';
    this.visualDirty = true;
    if (this.project) {
      this.renderSceneAt(this.currentTime);
    }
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
    this.preloadedTargetClipId = null;
    this.prerollingClipId = null;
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
      if (!this.visibilityHandler && typeof document !== 'undefined') {
        this.visibilityHandler = () => {
          if (document.visibilityState === 'visible') {
            this.liveAudioCtx?.resume().catch(() => {});
          }
        };
        document.addEventListener('visibilitychange', this.visibilityHandler);
      }
      return this.liveAudioCtx;
    } catch {
      return null;
    }
  }

  private getClipAudioRangeKey(clip: TimelineClip): string {
    return `${clip.mediaId}|${clip.trimStart.toFixed(2)}|${clip.trimEnd.toFixed(2)}`;
  }

  private canUseDecoupledClipAudio(clip: TimelineClip): boolean {
    if (clip.muted || clip.isFreezeFrame || clip.volume <= 0.001 || clipNeedsWebAudioVarispeed(clip)) {
      return false;
    }
    const spanSec = clip.trimEnd - clip.trimStart;
    if (spanSec < 0.05 || spanSec > MAX_DECOUPLED_CLIP_AUDIO_SEC) return false;
    return this.mediaMap[clip.mediaId]?.kind === 'video';
  }

  private prewarmDecoupledAudioForClip(clip: TimelineClip | null | undefined) {
    if (!clip || !this.canUseDecoupledClipAudio(clip)) return;
    const ctx = this.liveAudioCtx;
    if (!ctx) return;

    const key = this.getClipAudioRangeKey(clip);
    if (this.decoupledClipAudioCache.has(key) || this.decoupledClipAudioPending.has(key)) return;
    const asset = this.mediaMap[clip.mediaId];
    if (!asset) return;

    this.decoupledClipAudioPending.add(key);
    void (async () => {
      try {
        let track = this.mp4AudioTrackCache.get(asset.id);
        if (track === undefined) {
          if (!this.mp4AudioTrackPending.has(asset.id)) {
            this.mp4AudioTrackPending.add(asset.id);
            try {
              track = await parseMp4AudioTrackFromBlob(asset.blob);
              this.mp4AudioTrackCache.set(asset.id, track);
            } finally {
              this.mp4AudioTrackPending.delete(asset.id);
            }
          } else {
            return;
          }
        }

        let decoded: AudioBuffer | null = null;
        let actualStartSec = 0;

        if (track) {
          const extracted = await extractAudioRangeAsAdts(
            asset.blob,
            track,
            clip.trimStart,
            clip.trimEnd,
          );
          if (extracted) {
            decoded = await ctx.decodeAudioData(extracted.adtsBuffer);
            actualStartSec = extracted.actualStartSec;
          }
        } else if (asset.sizeBytes <= MAX_DECOUPLED_FALLBACK_BYTES) {
          const buf = await asset.blob.arrayBuffer();
          decoded = await ctx.decodeAudioData(buf);
          actualStartSec = 0;
        }

        if (this.decoupledClipAudioCache.size >= MAX_DECOUPLED_AUDIO_CACHE) {
          const oldestKey = this.decoupledClipAudioCache.keys().next().value;
          if (oldestKey) this.decoupledClipAudioCache.delete(oldestKey);
        }
        this.decoupledClipAudioCache.set(key, decoded ? { buffer: decoded, actualStartSec } : null);
      } catch {
        this.decoupledClipAudioCache.set(key, null);
      } finally {
        this.decoupledClipAudioPending.delete(key);
      }
    })();
  }

  private stopDecoupledClipAudio() {
    const active = this.activeDecoupledAudioNode;
    if (!active) return;
    this.activeDecoupledAudioNode = null;
    const ctx = this.liveAudioCtx;
    try {
      if (ctx) {
        const now = ctx.currentTime;
        active.gain.gain.setTargetAtTime(0, now, 0.004);
        active.source.stop(now + 0.015);
        active.source.onended = () => {
          try {
            active.source.disconnect();
            active.gain.disconnect();
          } catch {
            // ignore
          }
        };
      } else {
        active.source.stop();
        active.source.disconnect();
        active.gain.disconnect();
      }
    } catch {
      try {
        active.source.disconnect();
        active.gain.disconnect();
      } catch {
        // ignore
      }
    }
  }

  /**
   * Plays cut clips (`<= 45s`) using zero-RAM extracted ADTS AAC audio in Web Audio so the active
   * and standby `<video>` elements can stay permanently `muted = true` with 0ms CoreAudio hand-off at cuts!
   */
  private syncDecoupledClipAudio(
    clip: TimelineClip,
    localTime: number,
    targetGain: number,
    shouldMute: boolean,
    forceRestart: boolean,
  ): boolean {
    if (!this.isPlaying || shouldMute || !this.canUseDecoupledClipAudio(clip)) {
      this.stopDecoupledClipAudio();
      return false;
    }

    const ctx = this.liveAudioCtx;
    if (!ctx) return false;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    if (ctx.state !== 'running') {
      this.prewarmDecoupledAudioForClip(clip);
      return false;
    }

    const key = this.getClipAudioRangeKey(clip);
    const entry = this.decoupledClipAudioCache.get(key);
    if (!entry) {
      this.prewarmDecoupledAudioForClip(clip);
      this.stopDecoupledClipAudio();
      return false;
    }

    const sig = `${key}|${clip.speed.toFixed(2)}`;
    const active = this.activeDecoupledAudioNode;
    if (active && active.clipId === clip.id && active.sig === sig && !forceRestart) {
      const expectedLocal = active.startedAtLocal + (ctx.currentTime - active.startedAtCtx);
      if (Math.abs(expectedLocal - localTime) <= 0.14) {
        if (Math.abs(active.gain.gain.value - targetGain) > 0.01) {
          active.gain.gain.setTargetAtTime(
            Math.max(0.0001, Math.min(2, targetGain)),
            ctx.currentTime,
            0.01,
          );
        }
        return true;
      }
    }

    this.stopDecoupledClipAudio();

    const rate = Math.max(0.25, Math.min(4, clip.speed || 1));
    const clipDur = getClipDuration(clip);
    const remDur = clipDur - localTime;
    if (remDur <= 0.02) return true;

    const sourceOffset = Math.max(0, clip.trimStart - entry.actualStartSec + localTime * rate);
    if (sourceOffset >= entry.buffer.duration - 0.01) return false;
    const playSourceDur = Math.max(0.01, Math.min(entry.buffer.duration - sourceOffset, remDur * rate));

    const source = ctx.createBufferSource();
    source.buffer = entry.buffer;
    source.playbackRate.value = rate;
    const gain = ctx.createGain();
    const now = ctx.currentTime;
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(Math.max(0.0001, Math.min(2, targetGain)), now + 0.004);
    source.connect(gain);
    gain.connect(ctx.destination);
    source.start(0, sourceOffset, playSourceDur);

    this.activeDecoupledAudioNode = {
      clipId: clip.id,
      sig,
      source,
      gain,
      startedAtCtx: now,
      startedAtLocal: localTime,
    };
    return true;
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
      let srcUrl = asset.objectUrl;
      // Give Slot B its own independent zero-copy Blob URL handle so jumping within the SAME 4K file
      // never causes iOS WebKit BlobResourceHandle byte-range lock contention between videoA & videoB!
      if (slot === 'B') {
        if (this.slotBBlobUrl) {
          try {
            URL.revokeObjectURL(this.slotBBlobUrl);
          } catch {
            // ignore
          }
          this.slotBBlobUrl = null;
        }
        if (asset.blob && asset.blob.size > 0 && typeof URL.createObjectURL === 'function') {
          try {
            this.slotBBlobUrl = URL.createObjectURL(asset.blob);
            srcUrl = this.slotBBlobUrl;
          } catch {
            srcUrl = asset.objectUrl;
          }
        }
      }
      video.src = srcUrl;
      video.load();
      disablePitchPreservation(video);
      if (slot === 'A') this.loadedMediaA = mediaId;
      else this.loadedMediaB = mediaId;
    }
  }

  private preloadNextClip(currentIndex: number, currentClipId: string) {
    if (!this.project) return;
    if (this.lastPreloadedForClipId === currentClipId) return;

    // Look ahead past contiguous same-file splits to preload the NEXT real jump/cut!
    const jump = findNextJumpClip(this.project.clips, currentIndex);
    if (!jump) {
      this.lastPreloadedForClipId = currentClipId;
      this.preloadedTargetClipId = null;
      return;
    }

    const nextClip = jump.clip;
    this.prewarmDecoupledAudioForClip(nextClip);
    const standbySlot = this.activeSlot === 'A' ? 'B' : 'A';
    const standbyVideo = this.getStandbyVideo();
    const loaded = standbySlot === 'A' ? this.loadedMediaA : this.loadedMediaB;

    if (loaded !== nextClip.mediaId) {
      this.ensureSlotMedia(standbySlot, nextClip.mediaId);
    }

    // If standby is already pre-rolled for this exact clip, don't disturb it!
    if (this.prerollingClipId === nextClip.id) {
      this.lastPreloadedForClipId = currentClipId;
      this.preloadedTargetClipId = nextClip.id;
      return;
    }

    if (standbyVideo.readyState >= 1) {
      if (!standbyVideo.paused) standbyVideo.pause();
      const { stageTime } = computePrerollStageTime(
        nextClip.trimStart,
        nextClip.speed,
        nextClip.reversed,
        nextClip.trimEnd,
      );
      if (Math.abs(standbyVideo.currentTime - stageTime) > 0.06) {
        if (standbyVideo.seeking) {
          // Retry staging on the next frame once the in-flight seek completes
          return;
        }
        try {
          standbyVideo.currentTime = stageTime;
        } catch {
          // ignore
        }
      }
      this.lastPreloadedForClipId = currentClipId;
      this.preloadedTargetClipId = nextClip.id;
    }
  }

  /**
   * Silently pre-rolls the preloaded standby video ~550ms before a non-contiguous cut with a broadcast-style
   * Phase-Locked Loop (PLL) rate controller so iOS 4K60 HEVC AVPlayer finishes GOP spin-up and arrives at
   * `nextClip.trimStart` already decoding at a locked 60fps with ZERO seek on the cut!
   */
  private maybePrerollNextClip(currentIndex: number) {
    if (!this.project || !this.isPlaying) return;
    const jump = findNextJumpClip(this.project.clips, currentIndex);
    if (!jump) return;
    const nextClip = jump.clip;
    this.prewarmDecoupledAudioForClip(nextClip);
    if (nextClip.isFreezeFrame || nextClip.reversed) return;

    const { prerollWindowSec, hasLongLead } = computePrerollStageTime(
      nextClip.trimStart,
      nextClip.speed,
      nextClip.reversed,
      nextClip.trimEnd,
    );

    const remaining = nextClip.timelineStart - this.currentTime;
    if (remaining > prerollWindowSec || remaining <= 0.005) return;

    const standbySlot = this.activeSlot === 'A' ? 'B' : 'A';
    const standbyVideo = this.getStandbyVideo();
    const loaded = standbySlot === 'A' ? this.loadedMediaA : this.loadedMediaB;
    // Allow readyState >= 1 (HAVE_METADATA): on iOS Safari, a paused video after seeking often stays
    // at readyState === 1 UNTIL .play() wakes AVPlayer up to decode frames!
    if (loaded !== nextClip.mediaId || standbyVideo.readyState < 1) return;

    const nextRate = Math.max(0.25, Math.min(4, nextClip.speed || 1));
    const desiredRate =
      !IS_APPLE_MOBILE && hasLongLead && standbyVideo.readyState >= 2 && !standbyVideo.paused
        ? computePrerollPlaybackRate(standbyVideo.currentTime, nextClip.trimStart, remaining, nextRate)
        : nextRate;

    disablePitchPreservation(standbyVideo);
    if (Math.abs(standbyVideo.playbackRate - desiredRate) > 0.02) {
      standbyVideo.playbackRate = desiredRate;
    }

    // Keep standby completely silent during short pre-roll (<= 0.22s):
    // - On Desktop/Android: volume = 0 with muted = false
    // - On iOS (read-only volume): muted = true during pre-roll (zero createMediaElementSource!)
    if (IS_APPLE_MOBILE) {
      if (!standbyVideo.muted) standbyVideo.muted = true;
    } else {
      if (standbyVideo.muted) standbyVideo.muted = false;
      if (standbyVideo.volume > 0.001) standbyVideo.volume = 0;
    }

    if (this.prerollingClipId === nextClip.id && !standbyVideo.paused) return;

    this.prerollingClipId = nextClip.id;
    this.safePlayVideo(standbySlot, standbyVideo, true);
  }

  /**
   * Unlocks the standby <video> element inside the user's Play tap gesture and restores `muted = false`
   * before pausing so iOS Safari whitelists future unmuted playback on the second video element.
   */
  private unlockStandbySlotInUserGesture() {
    const standbySlot = this.activeSlot === 'A' ? 'B' : 'A';
    const alreadyUnlocked = standbySlot === 'A' ? this.unlockedSlotA : this.unlockedSlotB;
    if (alreadyUnlocked) return;
    const standbyVideo = this.getStandbyVideo();
    if (!standbyVideo.src) return;
    const prevStageTime = standbyVideo.currentTime;
    standbyVideo.muted = true;
    const p = standbyVideo.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        if (standbySlot === 'A') this.unlockedSlotA = true;
        else this.unlockedSlotB = true;
        if (this.prerollingClipId === null && this.activeSlot !== standbySlot) {
          standbyVideo.pause();
          // Whitelist unmuted audio permission on standbyVideo for future cuts on iOS Safari!
          standbyVideo.muted = false;
          if (!IS_APPLE_MOBILE) standbyVideo.volume = 0;
          if (Math.abs(standbyVideo.currentTime - prevStageTime) > 0.25) {
            this.lastPreloadedForClipId = null;
          }
        }
      }).catch(() => {});
    }
  }

  public play() {
    if (!this.project) return;
    const total = getTotalProjectDuration(this.project);
    if (total <= 0) return;
    if (this.currentTime >= total - 0.02) {
      this.currentTime = 0;
    }

    configurePlaybackAudioSession();
    // Unlock Web Audio inside user gesture (required on iOS Safari) for decoupled cut audio & varispeed!
    this.ensureLiveAudioCtx();
    this.isPlaying = true;
    this.visualDirty = true;
    this.prerollingClipId = null;
    this.cutClockOffsetSec = 0;
    this.renderer?.setLivePlaying(true);
    this.lastPerfNow = performance.now();

    const hitNow = findClipAtTime(this.project.clips, this.currentTime);
    if (hitNow) {
      this.prewarmDecoupledAudioForClip(hitNow.clip);
      const jumpNow = findNextJumpClip(this.project.clips, hitNow.index);
      if (jumpNow) this.prewarmDecoupledAudioForClip(jumpNow.clip);
    }
    if (this.project.clips.some((c) => clipNeedsWebAudioVarispeed(c))) {
      this.prewarmVarispeedAudioIfNeeded(this.project);
    }

    this.syncActiveClipForPlayback(true);
    this.unlockStandbySlotInUserGesture();
    this.syncOverlayVideosPlayback(true);
    this.syncExternalAudioClips(true);
    this.notifyListeners();

    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.rafId = requestAnimationFrame(this.tick);
  }

  public pause() {
    if (!this.isPlaying && this.rafId === null) return;
    this.isPlaying = false;
    this.prerollingClipId = null;
    this.cutClockOffsetSec = 0;
    this.renderer?.setLivePlaying(false);
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.videoA.pause();
    this.videoB.pause();
    this.stopLiveVarispeedAudio();
    this.stopDecoupledClipAudio();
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
    this.prerollingClipId = null;
    this.preloadedTargetClipId = null;
    this.lastPreloadedForClipId = null;
    this.cutClockOffsetSec = 0;
    this.stopDecoupledClipAudio();
    const standby = this.getStandbyVideo();
    if (!standby.paused) standby.pause();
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
      this.currentClipRef = clip;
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
      this.stopDecoupledClipAudio();
      this.currentClipId = clip.id;
      this.currentClipRef = clip;
      this.prerollingClipId = null;
      this.preloadNextClip(index, clip.id);
      return;
    }

    const switchedClip = this.currentClipId !== clip.id;
    let wasSeamlessContiguous = false;
    let wasPrerolledHit = false;

    if (switchedClip) {
      const prevClip = this.currentClipRef;
      const activeVid = this.getActiveVideo();
      const activeLoaded = this.activeSlot === 'A' ? this.loadedMediaA : this.loadedMediaB;

      // FAST-PATH 1: Contiguous cut inside the SAME video file (e.g. split to add zoom/speed/color)!
      // NEVER pause, NEVER swap slots, NEVER seek — keep the hardware 60fps pipeline rolling at 0ms!
      if (
        !forceSeek &&
        isContiguousVideoCut(prevClip, clip) &&
        activeLoaded === clip.mediaId &&
        activeVid.readyState >= 2 &&
        Math.abs(activeVid.currentTime - sourceTime) < 0.2
      ) {
        wasSeamlessContiguous = true;
        this.stopLiveVarispeedAudio();
        this.currentClipId = clip.id;
        this.currentClipRef = clip;
        this.visualDirty = true;
        // Keep lastPreloadedForClipId intact if standby is already staged for the upcoming non-contiguous jump!
        if (!this.preloadedTargetClipId) {
          this.lastPreloadedForClipId = null;
        }
      } else {
        // Non-contiguous jump or different file: instant GPU flip to preloaded/prerolled standby slot!
        const prevSlot = this.activeSlot;
        const prevVideo = activeVid;
        this.stopLiveVarispeedAudio();

        const standbySlot = this.activeSlot === 'A' ? 'B' : 'A';
        const standbyLoaded = standbySlot === 'A' ? this.loadedMediaA : this.loadedMediaB;
        if (standbyLoaded === clip.mediaId) {
          wasPrerolledHit =
            this.prerollingClipId === clip.id || this.preloadedTargetClipId === clip.id;
          this.activeSlot = standbySlot;
        } else {
          this.ensureSlotMedia(this.activeSlot, clip.mediaId);
        }

        // IMMEDIATELY pause outgoing 4K60 decoder on cut so two 4K hardware decoders NEVER contend post-cut!
        if (this.activeSlot !== prevSlot) {
          prevVideo.muted = true;
          prevVideo.pause();
        }

        this.currentClipId = clip.id;
        this.currentClipRef = clip;
        this.prerollingClipId = null;
        this.preloadedTargetClipId = null;
        this.lastPreloadedForClipId = null;
        this.visualDirty = true;
      }
    } else {
      this.ensureSlotMedia(this.activeSlot, clip.mediaId);
    }

    // Start preloading next non-contiguous jump only AFTER current cut decoder is steadily streaming (no 4K contention!)
    const clipDur = getClipDuration(clip);
    const settleDelay = Math.min(0.3, clipDur * 0.3);
    const curVidForSettle = this.getActiveVideo();
    if (
      forceSeek ||
      (!switchedClip &&
        localTime >= settleDelay &&
        curVidForSettle.readyState >= 3 &&
        !curVidForSettle.seeking)
    ) {
      this.preloadNextClip(index, clip.id);
    }
    this.maybePrerollNextClip(index);
    const video = this.getActiveVideo();
    const pose = computeClipAnimationPose(clip, localTime);
    const shouldMute = this.project.globalMuted || clip.muted || clip.volume <= 0.001;
    const targetVol = Math.max(0, Math.min(2, clip.volume * pose.audioGain));

    // Only start/sync Web Audio once active <video> is ready & not mid-seek (prevents Web Audio running ahead on cuts!)
    const videoReadyForAudio = forceSeek || (video.readyState >= 2 && !video.seeking);
    const drivenByVarispeed = videoReadyForAudio
      ? this.syncLiveVarispeedAudio(
          clip,
          localTime,
          targetVol,
          shouldMute,
          forceSeek || switchedClip,
        )
      : false;
    const drivenByDecoupled =
      videoReadyForAudio && !drivenByVarispeed
        ? this.syncDecoupledClipAudio(
            clip,
            localTime,
            targetVol,
            shouldMute,
            forceSeek || (switchedClip && !wasSeamlessContiguous),
          )
        : false;
    if (!videoReadyForAudio) {
      this.stopLiveVarispeedAudio();
      this.stopDecoupledClipAudio();
    } else if (drivenByVarispeed) {
      this.stopDecoupledClipAudio();
    }
    const drivenByWebAudio = drivenByVarispeed || drivenByDecoupled;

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

    const targetRate = Math.max(0.25, Math.min(4, instantSpeed));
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

    // Keep hardware playbackRate strictly locked to clip speed (NO dynamic micro-PLL rate thrashing on iOS CoreMedia!)
    const rateTol = clip.speedRamp?.enabled ? 0.008 : 0.015;
    if (Math.abs(video.playbackRate - targetRate) > rateTol) {
      video.playbackRate = targetRate;
    }

    // Keep video synced without triggering 4K GOP-flush seek storms!
    // Never mid-clip seek for constant-speed decoupled audio (AudioBufferSourceNode already re-syncs for free!).
    const maxSafeTol = Math.max(0.15, clipDur * 0.4 * targetRate);
    const isRollingPreroll = wasPrerolledHit && !video.paused && video.readyState >= 2;
    const seekTolerance = drivenByWebAudio
      ? 0.45
      : isRollingPreroll
        ? Math.min(0.4, maxSafeTol)
        : wasPrerolledHit
          ? Math.min(0.28, maxSafeTol)
          : 0.12;
    const driftLimit = clip.speedRamp?.enabled ? 0.24 : seekTolerance;
    const nowPerf = performance.now();
    const allowDriftSeek =
      Boolean(clip.speedRamp?.enabled) && nowPerf - this.lastDriftSeekPerf >= 1200;
    let didSeekOnCut = false;
    if (
      !wasSeamlessContiguous &&
      video.readyState >= 1 &&
      !video.seeking &&
      (forceSeek ||
        switchedClip ||
        (allowDriftSeek && Math.abs(video.currentTime - sourceTime) > driftLimit))
    ) {
      if (Math.abs(video.currentTime - sourceTime) > seekTolerance) {
        didSeekOnCut = true;
        this.lastDriftSeekPerf = nowPerf;
        try {
          video.currentTime = sourceTime;
        } catch {
          // ignore
        }
      }
    }

    if (forceSeek || didSeekOnCut || drivenByWebAudio) {
      this.cutClockOffsetSec = 0;
    } else if (switchedClip && isRollingPreroll) {
      this.cutClockOffsetSec = sourceTime - video.currentTime;
    }

    if (video.paused) {
      this.safePlayVideo(this.activeSlot, video, true);
    }
    if (this.activeSlot === 'A') this.unlockedSlotA = true;
    else this.unlockedSlotB = true;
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

      if (v.readyState >= 1 && (forceSeek || Math.abs(v.currentTime - sourceTime) > 0.14)) {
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

      if (el.readyState >= 1 && (forceSeek || Math.abs(el.currentTime - sourceTime) > 0.12)) {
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
      this.activeVarispeedNode &&
      this.activeVarispeedNode.clipId === hit.clip.id &&
      this.liveAudioCtx
    ) {
      // Lock timeline clock strictly to Web Audio hardware DAC during Speed Ramp / Slow-mo / Reverse audio!
      const audioLocal =
        this.activeVarispeedNode.startedAtLocal +
        (this.liveAudioCtx.currentTime - this.activeVarispeedNode.startedAtCtx);
      this.currentTime = Math.max(hit.clip.timelineStart, hit.clip.timelineStart + audioLocal);
    } else if (
      hit &&
      !hit.clip.reversed &&
      !hit.clip.isFreezeFrame &&
      !hit.clip.speedRamp?.enabled &&
      this.currentClipId === hit.clip.id
    ) {
      const clipEnd = hit.clip.timelineStart + getClipDuration(hit.clip);
      if (video.ended || (video.readyState >= 2 && video.currentTime >= hit.clip.trimEnd - 0.008)) {
        // Clean cut to next clip without stalling
        this.cutClockOffsetSec = 0;
        this.currentTime = clipEnd + 0.001;
      } else if (!video.paused && !video.seeking && video.readyState >= 2) {
        // Master A/V Clock Lock with smooth decay of any tiny pre-roll phase delta (no playhead stall at cuts!)
        const adjustedVideoTime = video.currentTime + this.cutClockOffsetSec;
        this.cutClockOffsetSec =
          Math.abs(this.cutClockOffsetSec) < 0.002 ? 0 : this.cutClockOffsetSec * 0.88;
        const videoDerivedTime =
          hit.clip.timelineStart + (adjustedVideoTime - hit.clip.trimStart) / hit.clip.speed;
        if (Number.isFinite(videoDerivedTime) && videoDerivedTime >= hit.clip.timelineStart - 0.65) {
          this.currentTime = Math.max(
            this.currentTime,
            Math.min(clipEnd + 0.05, Math.max(hit.clip.timelineStart, videoDerivedTime)),
          );
        } else {
          this.currentTime += dt;
        }
      } else if (video.paused && video.readyState >= 2) {
        // Video hasn't started playing yet (e.g. autoplay pending) -> advance only once started
        this.currentTime += dt;
      }
      // Note: if video.seeking or video.readyState < 2 (4K buffering), HOLD currentTime steady so audio & timeline never desync!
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

    const { adjustments, effectPreset, effectPresets, mask } = getEffectiveAdjustmentsAtTime(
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
      effectPresets,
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

      // Hardware Dual-<video> Fast Transitions (9 of 10 transitions at locked 60fps without WebGL!)
      const trType = tr.transition.type;
      const canHardwareTr =
        this.videoStageEl !== null &&
        trType !== 'glitch' &&
        !tr.outgoingClip.isFreezeFrame &&
        !tr.incomingClip.isFreezeFrame &&
        vidA.readyState >= 2 &&
        vidB.readyState >= 2 &&
        (this.turboMode ||
          (overlays.length === 0 && this.project.canvasBackground?.mode !== 'blur'));

      if (canHardwareTr) {
        this.setRenderMode('hardware');
        const p = Math.max(0, Math.min(1, tr.progress));
        const sp = p * p * (3 - 2 * p);
        let opA = 1;
        let opB = 0;
        let txA = 'translate3d(0,0,0)';
        let txB = 'translate3d(0,0,0)';
        let flashCol = '';
        let flashOp = 0;

        if (trType === 'dissolve') {
          opA = 1;
          opB = sp;
        } else if (trType === 'zoom-in') {
          opA = 1 - sp;
          opB = sp;
          txA = `scale(${(1 + sp * 0.45).toFixed(3)})`;
          txB = `scale(${(0.6 + sp * 0.4).toFixed(3)})`;
        } else if (trType === 'zoom-out') {
          opA = 1 - sp;
          opB = sp;
          txA = `scale(${Math.max(0.55, 1 - sp * 0.45).toFixed(3)})`;
          txB = `scale(${(1.45 - sp * 0.45).toFixed(3)})`;
        } else if (trType === 'slide-left') {
          opA = 1;
          opB = 1;
          txA = `translate3d(${(-sp * 100).toFixed(2)}%, 0, 0)`;
          txB = `translate3d(${((1 - sp) * 100).toFixed(2)}%, 0, 0)`;
        } else if (trType === 'slide-right') {
          opA = 1;
          opB = 1;
          txA = `translate3d(${(sp * 100).toFixed(2)}%, 0, 0)`;
          txB = `translate3d(${(-(1 - sp) * 100).toFixed(2)}%, 0, 0)`;
        } else if (trType === 'slide-up') {
          opA = 1;
          opB = 1;
          txA = `translate3d(0, ${(-sp * 100).toFixed(2)}%, 0)`;
          txB = `translate3d(0, ${((1 - sp) * 100).toFixed(2)}%, 0)`;
        } else if (trType === 'flash-black' || trType === 'flash-white') {
          opA = p < 0.5 ? 1 : 0;
          opB = p >= 0.5 ? 1 : 0;
          flashCol = trType === 'flash-black' ? 'rgb(0,0,0)' : 'rgb(255,255,255)';
          flashOp = p < 0.5 ? p * 2 : (1 - p) * 2;
        } else if (trType === 'spin') {
          const deg = Math.sin(p * Math.PI) * 95;
          opA = 1 - sp;
          opB = sp;
          txA = `rotate(${deg.toFixed(1)}deg) scale(1.15)`;
          txB = `rotate(${(-deg).toFixed(1)}deg) scale(1.15)`;
        }

        const styleVid = (v: HTMLVideoElement, fit: string, op: number, tx: string, z: string) => {
          v.style.position = 'absolute';
          v.style.left = '0';
          v.style.top = '0';
          v.style.width = '100%';
          v.style.height = '100%';
          v.style.objectFit = fit;
          v.style.opacity = op.toFixed(3);
          v.style.transform = tx;
          v.style.clipPath = 'none';
          v.style.filter = 'none';
          v.style.zIndex = z;
          v.style.pointerEvents = 'none';
        };
        styleVid(vidA, tr.outgoingClip.scaleMode === 'fill' ? 'cover' : 'contain', opA, txA, '2');
        styleVid(vidB, tr.incomingClip.scaleMode === 'fill' ? 'cover' : 'contain', opB, txB, '3');
        if (this.flashOverlayEl) {
          if (flashOp > 0.005) {
            this.flashOverlayEl.style.backgroundColor = flashCol;
            this.flashOverlayEl.style.opacity = flashOp.toFixed(3);
          } else {
            this.flashOverlayEl.style.opacity = '0';
          }
        }
        this.lastDirectStyleSig = '';
        this.renderTextOverlayAt(timeSec);
        return;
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
        this.setRenderMode('webgl');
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
      this.setRenderMode('webgl');
      this.renderer.clearBlack();
      this.renderTextOverlayAt(timeSec);
      this.visualDirty = false;
      return;
    }

    const activeVideo = this.getActiveVideo();
    const standbyVideo = this.getStandbyVideo();
    const { adjustments, effectPreset, effectPresets, mask } = getEffectiveAdjustmentsAtTime(
      hit.clip,
      this.project,
      timeSec,
    );
    const pose = computeClipAnimationPose(hit.clip, hit.localTime);

    // ---- ZERO-COPY HARDWARE DIRECT VIDEO PATH (LOCKED 60 FPS ON iPHONE METAL & CHROME!) ----
    const canHardware =
      this.videoStageEl !== null &&
      canUseDirectHardwareVideo({
        clip: hit.clip,
        project: this.project,
        adjustments,
        effectPreset,
        mask,
        pose,
        hasActiveTransition: false,
        hasActiveOverlays: overlays.length > 0,
        bypassAdjustments: this.bypassAdjustments,
        isPlaying: this.isPlaying,
        turboMode: this.turboMode,
      });
    const activeReady = activeVideo.readyState >= 2 && activeVideo.videoWidth > 0;

    if (canHardware && (activeReady || this.renderMode === 'hardware')) {
      this.setRenderMode('hardware');
      if (!activeReady) {
        // Incoming cut frame is still warming up for 1-2 frames: NEVER drop back to WebGL or flash black!
        // Keep the previous crisp hardware frame visible behind it until activeVideo has readyState >= 2.
        this.renderTextOverlayAt(timeSec);
        return;
      }
      const kf = evaluateClipKeyframes(hit.clip.keyframes, hit.localTime);
      const crop = hit.clip.crop;
      const totalScale = Math.max(0.05, pose.scale * Math.max(0.1, kf.zoom));
      const txPct = (pose.translateX + kf.panX * 0.5) * 100;
      const tyPct = -(pose.translateY + kf.panY * 0.5) * 100;
      const rot90Deg = hit.clip.rotation === 90 ? 90 : hit.clip.rotation === 270 ? 270 : 0;
      const totalRotDeg =
        rot90Deg - ((crop?.fineRotationDeg ?? 0) + (kf.rotationDeg ?? 0));
      const scaleX =
        totalScale * (hit.clip.mirrorH ? -1 : 1) * (hit.clip.rotation === 180 ? -1 : 1);
      const scaleY =
        totalScale * (hit.clip.mirrorV ? -1 : 1) * (hit.clip.rotation === 180 ? -1 : 1);
      const fit = hit.clip.scaleMode === 'fill' ? 'cover' : 'contain';
      const activePresetList =
        effectPresets && effectPresets.length > 0
          ? effectPresets
          : effectPreset !== 'none'
            ? [effectPreset]
            : [];
      // Always keep color, light & effects visible during playback (even on iPhone; only Turbo Mode disables heavy blur)
      const cssFilter = buildDirectHardwareCssFilter(
        adjustments,
        this.bypassAdjustments,
        pose.blur,
        activePresetList,
        { lightMode: false, allowBlur: !this.turboMode },
      );

      const clipPathCss =
        crop && (crop.left > 0.001 || crop.right > 0.001 || crop.top > 0.001 || crop.bottom > 0.001)
          ? `inset(${(crop.top * 100).toFixed(1)}% ${(crop.right * 100).toFixed(1)}% ${(crop.bottom * 100).toFixed(1)}% ${(crop.left * 100).toFixed(1)}%)`
          : 'none';
      const colOv = buildDirectColorOverlayCss(
        adjustments,
        this.bypassAdjustments,
        activePresetList,
        false,
      );
      const effOv = buildDirectEffectOverlayCss(
        adjustments,
        activePresetList,
        this.bypassAdjustments,
        timeSec,
        mask,
      );
      const vigOv = buildDirectVignetteCss(adjustments, this.bypassAdjustments);

      const hasAnimatedFx =
        activePresetList.includes('rgb-glitch') ||
        activePresetList.includes('retro-vhs') ||
        activePresetList.includes('noir-grain') ||
        adjustments.grain > 5;
      const fxTick = hasAnimatedFx ? Math.floor(timeSec * 12) : 0;

      const styleSig = `${this.activeSlot}|${fit}|${pose.opacity.toFixed(3)}|${txPct.toFixed(2)}|${tyPct.toFixed(2)}|${totalRotDeg.toFixed(2)}|${scaleX.toFixed(3)}|${scaleY.toFixed(3)}|${cssFilter}|${clipPathCss}|${colOv.background}:${colOv.opacity.toFixed(2)}|${effOv.opacity}:${effOv.maskImage}:${fxTick}|${activePresetList.join(',')}|${vigOv.background}:${vigOv.opacity}|${pose.flashAlpha.toFixed(2)}`;
      if (styleSig !== this.lastDirectStyleSig) {
        this.lastDirectStyleSig = styleSig;
        this.parkVideoElement(standbyVideo);

        activeVideo.style.position = 'absolute';
        activeVideo.style.left = '0';
        activeVideo.style.top = '0';
        activeVideo.style.width = '100%';
        activeVideo.style.height = '100%';
        activeVideo.style.objectFit = fit;
        activeVideo.style.opacity = pose.opacity.toFixed(3);
        activeVideo.style.transform = `translate3d(${txPct.toFixed(2)}%, ${tyPct.toFixed(2)}%, 0) rotate(${totalRotDeg.toFixed(2)}deg) scale(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)})`;
        activeVideo.style.clipPath = clipPathCss;
        activeVideo.style.filter = cssFilter;
        activeVideo.style.zIndex = '2';
        activeVideo.style.pointerEvents = 'none';
        activeVideo.style.willChange = 'transform, opacity';
        activeVideo.style.backfaceVisibility = 'hidden';

        if (this.colorOverlayEl) {
          this.colorOverlayEl.style.backgroundColor = colOv.background;
          this.colorOverlayEl.style.mixBlendMode = colOv.mixBlendMode;
          this.colorOverlayEl.style.opacity = colOv.opacity.toFixed(3);
          this.colorOverlayEl.style.maskImage = effOv.maskImage;
          this.colorOverlayEl.style.webkitMaskImage = effOv.maskImage;
        }
        if (this.effectOverlayEl) {
          this.effectOverlayEl.style.backgroundImage = effOv.backgroundImage;
          this.effectOverlayEl.style.boxShadow = effOv.boxShadow;
          this.effectOverlayEl.style.opacity = effOv.opacity.toFixed(3);
          this.effectOverlayEl.style.transform = effOv.transform;
          this.effectOverlayEl.style.maskImage = effOv.maskImage;
          this.effectOverlayEl.style.webkitMaskImage = effOv.maskImage;
        }
        if (this.vignetteOverlayEl) {
          this.vignetteOverlayEl.style.background = vigOv.background;
          this.vignetteOverlayEl.style.opacity = vigOv.opacity.toFixed(2);
        }
        if (this.flashOverlayEl) {
          if (pose.flashAlpha > 0.005) {
            const r = Math.round(pose.flashColor[0] * 255);
            const g = Math.round(pose.flashColor[1] * 255);
            const b = Math.round(pose.flashColor[2] * 255);
            this.flashOverlayEl.style.backgroundColor = `rgb(${r},${g},${b})`;
            this.flashOverlayEl.style.opacity = Math.min(1, pose.flashAlpha).toFixed(3);
          } else {
            this.flashOverlayEl.style.opacity = '0';
          }
        }
      }

      this.visualDirty = false;
      this.renderTextOverlayAt(timeSec);
      return;
    }

    // ---- WEBGL2 SHADER PATH (HSL, Curves, Color Wheels, Lightroom Masks, Effects, Blur BG, Overlays) ----
    this.setRenderMode('webgl');

    // Adaptive WebGL frame budget pacing during live playback so heavy shaders NEVER choke audio/timeline!
    if (this.isPlaying && !this.visualDirty) {
      const minIntervalMs = this.avgWebGlMs > 36 ? 50 : this.avgWebGlMs > 18 ? 33 : 0;
      if (minIntervalMs > 0 && performance.now() - this.lastWebGlDrawPerf < minIntervalMs) {
        this.renderTextOverlayAt(timeSec);
        return;
      }
    }

    // Smart frame deduplication during live playback:
    // If no time-varying animation/keyframe/effect/overlay is active and the video decoder has NOT produced
    // a new frame since the previous rAF (e.g. 30fps video on a 60Hz/120Hz display), skip redundant GPU upload!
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

    const tDraw0 = performance.now();
    this.renderer.renderFrame(params, overlays);
    const drawMs = performance.now() - tDraw0;
    this.avgWebGlMs = this.avgWebGlMs * 0.75 + drawMs * 0.25;
    this.lastWebGlDrawPerf = performance.now();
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
    const activeVideo = this.getActiveVideo();
    const targetW = 240;
    try {
      if (this.renderMode === 'hardware' && activeVideo && activeVideo.readyState >= 2 && activeVideo.videoWidth > 0) {
        const aspect = canvas && canvas.width > 0 && canvas.height > 0
          ? canvas.width / canvas.height
          : activeVideo.videoWidth / activeVideo.videoHeight;
        const targetH = Math.max(120, Math.round(targetW / Math.max(0.25, aspect)));
        const thumbCanvas = document.createElement('canvas');
        thumbCanvas.width = targetW;
        thumbCanvas.height = targetH;
        const ctx = thumbCanvas.getContext('2d');
        if (!ctx) return undefined;
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, targetW, targetH);
        const vAspect = activeVideo.videoWidth / activeVideo.videoHeight;
        let dw = targetW;
        let dh = targetH;
        let dx = 0;
        let dy = 0;
        if (vAspect > aspect) {
          dh = targetW / vAspect;
          dy = (targetH - dh) * 0.5;
        } else {
          dw = targetH * vAspect;
          dx = (targetW - dw) * 0.5;
        }
        ctx.drawImage(activeVideo, dx, dy, dw, dh);
        if (this.overlayCanvas && this.overlayCanvas.width > 0 && this.overlayHasContent) {
          ctx.drawImage(this.overlayCanvas, 0, 0, targetW, targetH);
        }
        return thumbCanvas.toDataURL('image/jpeg', 0.72);
      }

      if (!canvas || canvas.width === 0 || canvas.height === 0) return undefined;
      // Because live preview uses preserveDrawingBuffer: false for max fluidity,
      // draw the current frame synchronously right before reading the canvas!
      this.visualDirty = true;
      this.renderSceneAt(this.currentTime);

      const thumbCanvas = document.createElement('canvas');
      const targetH = Math.max(120, Math.round((canvas.height / canvas.width) * targetW));
      thumbCanvas.width = targetW;
      thumbCanvas.height = targetH;
      const ctx = thumbCanvas.getContext('2d');
      if (!ctx) return undefined;
      ctx.drawImage(canvas, 0, 0, targetW, targetH);
      if (this.overlayCanvas && this.overlayCanvas.width > 0 && this.overlayHasContent) {
        ctx.drawImage(this.overlayCanvas, 0, 0, targetW, targetH);
      }
      return thumbCanvas.toDataURL('image/jpeg', 0.72);
    } catch {
      return undefined;
    }
  }

  /**
   * Releases live 4K hardware <video> decoders & cached audio buffers while ExportModal runs
   * so iOS Safari stays well below its Jetsam RAM ceiling during 1080p60 rendering.
   */
  public suspendForExport() {
    this.pause();
    this.stopLiveVarispeedAudio();
    this.stopDecoupledClipAudio();
    if (this.liveAudioCtx && this.liveAudioCtx.state === 'running') {
      this.liveAudioCtx.suspend().catch(() => {});
    }
    this.decodedVideoAudio.clear();
    this.varispeedBufferCache.clear();
    this.decoupledClipAudioCache.clear();
    this.decoupledClipAudioPending.clear();
    this.mp4AudioTrackCache.clear();
    this.mp4AudioTrackPending.clear();
    this.videoA.removeAttribute('src');
    this.videoA.load();
    this.videoB.removeAttribute('src');
    this.videoB.load();
    if (this.slotBBlobUrl) {
      try {
        URL.revokeObjectURL(this.slotBBlobUrl);
      } catch {
        // ignore
      }
      this.slotBBlobUrl = null;
    }
    this.loadedMediaA = null;
    this.loadedMediaB = null;
    this.currentClipId = null;
    this.currentClipRef = null;
    this.lastPreloadedForClipId = null;
    this.preloadedTargetClipId = null;
    this.prerollingClipId = null;
    for (const entry of this.overlayVideos.values()) {
      entry.el.pause();
      entry.el.removeAttribute('src');
      entry.el.load();
    }
  }

  /**
   * Restores live preview decoders after ExportModal closes.
   */
  public resumeFromExport() {
    this.visualDirty = true;
    this.lastDirectStyleSig = '';
    if (this.project) {
      for (const ov of this.project.overlayClips || []) {
        if (ov.kind !== 'video') continue;
        const entry = this.overlayVideos.get(ov.id);
        const asset = this.mediaMap[ov.mediaId];
        if (entry && asset && !entry.el.src) {
          entry.el.src = asset.objectUrl;
          entry.el.load();
        }
      }
      this.renderAtTime(this.currentTime, true);
    }
  }

  public dispose() {
    this.pause();
    this.stopLiveVarispeedAudio();
    this.stopDecoupledClipAudio();
    if (this.visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
    if (this.liveAudioCtx) {
      this.liveAudioCtx.close().catch(() => {});
      this.liveAudioCtx = null;
    }
    this.decodedVideoAudio.clear();
    this.decodingVideoAudio.clear();
    this.varispeedBufferCache.clear();
    this.decoupledClipAudioCache.clear();
    this.decoupledClipAudioPending.clear();
    this.mp4AudioTrackCache.clear();
    this.mp4AudioTrackPending.clear();
    this.videoA.src = '';
    this.videoB.src = '';
    if (this.slotBBlobUrl) {
      try {
        URL.revokeObjectURL(this.slotBBlobUrl);
      } catch {
        // ignore
      }
      this.slotBBlobUrl = null;
    }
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
