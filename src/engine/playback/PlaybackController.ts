import { HSL_CHANNELS, isCurvesModified } from '../../constants/adjustments';
import type {
  AudioTrackClip,
  ClipAdjustments,
  EffectPresetId,
  MaskConfig,
  MediaAsset,
  Project,
  TimelineClip,
} from '../../types/editor';
import {
  analyzeProjectVideoSpeechEnvelope,
  computeDuckingGainEnvelope,
  evaluateAudioClipGainAtTime,
  type SpeechEnvelope,
} from '../audio/audioDucking';
import {
  decodeClipAudioRangeFromBlob,
  type Mp4AudioTrackInfo,
} from '../audio/mp4AudioExtractor';
import {
  buildSilentWavBlob,
} from '../audio/varispeedResampler';
import { audioBufferBytes, sharedAudioDecodeCache } from '../audio/audioDecodeCache';
import { buildVarispeedWavAsync } from '../audio/audioProcessing';
import { AudioTaskQueue, throwIfAudioAborted, waitForAudioTask } from '../audio/audioTaskQueue';
import { AudioTimelineIndex, duckingSettingsSignature, speechAnalysisSignature } from '../audio/audioPlaybackScheduling';
import {
  clampSafeSourceSeekTime,
  computeClipAnimationPose,
  evaluateClipKeyframes,
  getAudioClipDuration,
  getClipDuration,
  getOverlayClipDuration,
  getTotalProjectDuration,
} from '../math/timelineOps';
import { drawTextOverlays } from '../render/textOverlayRenderer';
import type { RenderFrameParams, RenderOverlayParams, VideoRenderer } from '../webgl/VideoRenderer';
import { canUseDirectHardwareVideo } from './previewRouting';
import { settleCutClockOffset, timeAtForwardCut, type PlaybackCutSample } from './cutPlayback';
import { mediaPlaybackState, playbackErrorMessage, type PlaybackFailureDiagnostics, type PlaybackStatus } from './playbackStatus';
import { backgroundMediaWork } from '../media/backgroundMediaWork';
import {
  PreparedPreviewOverlays, PreparedPreviewTimeline, PreviewAdjustmentCache,
  reconcilePreviewVideoPool, type EffectivePreviewAdjustments,
} from './previewPerformance';

export { canUseDirectHardwareVideo } from './previewRouting';

type TimeListener = (timeSec: number, isPlaying: boolean) => void;

const MAX_VARISPEED_DECODE_BYTES = 120 * 1024 * 1024;
const MAX_DECODED_CLIP_AUDIO_CACHE = 8;
const MAX_VARISPEED_WAV_CACHE = 8;

const IS_APPLE_MOBILE =
  typeof navigator !== 'undefined' &&
  (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

const MAX_PREVIEW_MUSIC_PCM_BYTES = 16 * 1024 * 1024;

interface StreamingAudioEntry {
  el: HTMLAudioElement;
  mediaId: string;
  sourceUrl: string;
  playPending: boolean;
  playPendingAt: number;
  playRequest: object | null;
  needsSeek: boolean;
  lastSeekAt: number;
}

export interface ExternalAudioVoice {
  mediaId: string;
  source: AudioBufferSourceNode;
  gainNode: GainNode;
  startedAtCtxTime: number;
  startedAtSourceOffset: number;
  lastTargetGain: number;
  ended: boolean;
}

/**
 * Pure helper evaluating effective external audio clip gain (0..2 = 0%..200% with fades & ducking),
 * returning 0 immediately when the project or clip is muted.
 */
export function computeExternalAudioGain(
  clip: AudioTrackClip,
  timeSec: number,
  globalMuted: boolean,
  duckingEnvelope: Float32Array | null,
): number {
  if (globalMuted || clip.muted) return 0;
  const raw = evaluateAudioClipGainAtTime(clip, timeSec, duckingEnvelope, 20);
  return Math.max(0, Math.min(2, raw));
}

/**
 * Pure drift check determining whether an active Web Audio `AudioBufferSourceNode` voice needs
 * to be restarted or can keep rolling glitch-free while GainNode smoothly handles volume/fade ramps.
 */
export function shouldRestartExternalAudioVoice(
  voicePosSec: number,
  targetSourceSec: number,
  forceSeek: boolean,
  ended: boolean,
  mediaChanged: boolean,
  driftToleranceSec = 0.16,
): boolean {
  if (ended || mediaChanged || forceSeek) return true;
  if (!Number.isFinite(voicePosSec)) return true;
  return Math.abs(voicePosSec - targetSourceSec) > driftToleranceSec;
}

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
  return Math.abs(prevClip.trimEnd - nextClip.trimStart) < 0.001;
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
    const needsTransitionPartner = prev.transitionOut && prev.transitionOut.type !== 'none' &&
      Math.min(prev.transitionOut.duration, getClipDuration(prev) * 0.9, getClipDuration(candidate) * 0.9) > 0.04;
    if (needsTransitionPartner || !isContiguousVideoCut(prev, candidate)) {
      return { clip: candidate, index: i };
    }
    prev = candidate;
  }
  return null;
}

/**
 * Decode the actual entry frame in advance. Staging before trimStart made late
 * play() calls spend the first 160ms of a cut catching up to the visible clip.
 * Only a small, rate-bounded preroll is allowed after this frame is ready.
 */
export function computePrerollStageTime(
  trimStart: number,
  nextSpeed: number,
  reversed: boolean,
  trimEnd: number,
  skipLead = false,
): { stageTime: number; prerollWindowSec: number; hasLongLead: boolean } {
  const targetStart = reversed ? trimEnd : trimStart;
  if (reversed || skipLead) {
    return { stageTime: Math.max(0.001, targetStart), prerollWindowSec: 0, hasLongLead: false };
  }
  const rate = Math.max(0.25, Math.min(4, nextSpeed || 1));
  return {
    stageTime: Math.max(0.001, targetStart),
    prerollWindowSec: Math.min(0.04, 0.025 / rate),
    hasLongLead: false,
  };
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
  private loadedSourceA: string | null = null;
  private loadedSourceB: string | null = null;
  private slotBBlobUrl: string | null = null;
  private playPendingA = false;
  private playPendingB = false;
  private playPendingAtA = 0;
  private playPendingAtB = 0;
  private playRequests = new WeakMap<HTMLVideoElement, object>();
  private playRetryAfter = new WeakMap<HTMLVideoElement, number>();
  private pendingActiveSeek: string | null = null;
  private pausedSeekGeneration = 0;
  private pausedSeekCleanup: (() => void) | null = null;
  private lastCut: PlaybackCutSample | null = null;
  private lastCutAt = 0;
  private lastCutSourceTime = 0;
  private autoplayMutedFallback = false;
  private lastObservedVideoCt = -1;
  private lastVideoAdvancePerf = 0;

  // Image cache (for Freeze Frames, Image Overlays, and Canvas Background Image)
  private imageCache = new Map<string, HTMLImageElement>();
  // Overlay video pool (keyed by OverlayClip.id)
  private overlayVideos = new Map<
    string,
    { el: HTMLVideoElement; mediaId: string; sourceUrl: string; blobUrl?: string | null }
  >();
  private previewOverlays = new PreparedPreviewOverlays([]);
  private previewSuspended = false;
  // External audio track pool (Web Audio API primary mixer + guarded fallback <audio>)
  private audioElements = new Map<string, StreamingAudioEntry>();
  private externalAudioCtx: AudioContext | null = null;
  private externalAudioCtxUnlocked = false;
  private lastExternalCtxResumePerf = -Infinity;
  private externalCtxRequest: { startedAt: number; cycle: boolean } | null = null;
  private externalAudioNeedsReset = false;
  private externalContextWaitAt: number | null = null;
  private lastExternalClock = -1;
  private lastExternalClockAt = 0;
  private externalClockAdvanced = false;
  private lastExternalTimelineTime = Number.NaN;
  private decodedExternalAudioCache = new Map<string, AudioBuffer | null>();
  private externalAudioVoices = new Map<string, ExternalAudioVoice>();
  private streamingAudioNodes = new Map<string, { source: MediaElementAudioSourceNode; gain: GainNode; lastGain: number }>();
  private lastExternalDiagSig = '';
  private audioTimelineIndex = new AudioTimelineIndex();
  private audioLifecycle = new AbortController();
  private audioPreparationSuspended = false;
  private audioProjectId: string | null = null;
  private lastExternalPrewarmPerf = -Infinity;
  private audioSourceBlobs = new Map<string, Blob>();
  private clipAudioDecodeQueue = new AudioTaskQueue();

  // Cached speech envelope for Auto-Ducking
  private speechEnvelope: SpeechEnvelope | null = null;
  private duckingGainCache = new Map<string, Float32Array | null>();
  private lastSpeechSig = '';
  private lastDuckingGainSig = '';
  private speechAnalysisController: AbortController | null = null;
  private speechAnalysisTimer: ReturnType<typeof setTimeout> | null = null;
  private duckingGainTimer: ReturnType<typeof setTimeout> | null = null;
  private speechSignatureInput: { clips: TimelineClip[]; media: Record<string, MediaAsset>; muted: boolean; projectId: string; value: string } | null = null;
  private audioPreparationListeners = new Set<(pending: boolean) => void>();

  // Live Varispeed Audio Engine via native <audio> + zero-RAM MP4/MOV range-sliced WAV (Speed Ramp / <0.5x / >4x / Reverse)
  private varispeedAudioEl: HTMLAudioElement;
  private decodeOfflineCtx: OfflineAudioContext | null = null;
  private cutClockOffsetSec = 0;
  private mp4AudioTrackCache = new Map<string, Mp4AudioTrackInfo | null>();
  private decodedClipRangeCache = new Map<
    string,
    { buffer: AudioBuffer; bufferOffsetSec: number } | null
  >();
  private decodingClipRangePending = new Set<string>();
  private varispeedWavCache = new Map<string, { url: string; duration: number; bytes: number }>();
  private buildingVarispeedWav = new Set<string>();
  private varispeedJobs = new Map<string, { signature: string; controller: AbortController }>();
  private decodedClipRangeBytes = 0;
  private varispeedWavBytes = 0;
  private silentUnlockWavUrl: string | null = null;
  private varispeedUnlocked = false;
  private varispeedLoadedSig: string | null = null;
  private activeVarispeedClipId: string | null = null;
  private activeVarispeedSig: string | null = null;
  private varispeedPlayPending = false;
  private varispeedPlayPendingAt = 0;

  private renderer: VideoRenderer | null = null;
  private webglCanvas: HTMLCanvasElement | null = null;
  private videoStageEl: HTMLDivElement | null = null;
  private colorOverlayEl: HTMLDivElement | null = null;
  private effectOverlayEl: HTMLDivElement | null = null;
  private vignetteOverlayEl: HTMLDivElement | null = null;
  private flashOverlayEl: HTMLDivElement | null = null;
  private overlayCanvas: HTMLCanvasElement | null = null;
  private project: Project | null = null;
  private cachedProjectDuration = 0;
  private previewTimeline = new PreparedPreviewTimeline([]);
  private previewAdjustmentCache = new PreviewAdjustmentCache();
  private mediaMap: Record<string, MediaAsset> = {};

  private renderMode: 'hardware' | 'webgl' = 'webgl';
  private transitionOutgoingFrame: {
    outgoing: TimelineClip;
    incoming: TimelineClip;
    source: TexImageSource;
    sourceUrl: string | undefined;
    frameId: number | string;
  } | null = null;

  private clearTransitionFrame() {
    this.transitionOutgoingFrame = null;
    this.renderer?.clearTransitionSourceFrames();
  }
  private turboMode = false;
  private lastDirectStyleSig = '';
  private modeListeners = new Set<(mode: 'hardware' | 'webgl', turbo: boolean) => void>();

  private currentTime = 0;
  private isPlaying = false;
  private bypassAdjustments = false;
  private bypassKeyframeTransform = false;
  private showMaskOverlay = false;

  private rafId: number | null = null;
  private lastPerfNow = 0;
  private lastFrameGapMs = 1000 / 60;
  private lastRafNow: number | null = null;
  private lastTimelineAdvanceAt = performance.now();
  private lastTimelineTime = 0;
  private playbackRecoveryAttempted = false;
  private playbackStatus: PlaybackStatus = { phase: 'paused', message: null };
  private lastPlaybackFailure: PlaybackFailureDiagnostics | null = null;
  private statusListeners = new Set<(status: PlaybackStatus) => void>();
  private lastReverseSeekPerf = 0;

  private pendingSeekTime: number | null = null;
  private isSeeking = false;
  private currentClipId: string | null = null;
  private currentClipRef: TimelineClip | null = null;
  private lastDriftSeekPerf = 0;
  private cutSwapAtPerf = 0;
  private pendingParkStandby = false;
  private preloadedTargetClipId: string | null = null;
  private preparedSourceKey: string | null = null;
  private upcomingJumpCache = new Map<number, ReturnType<typeof findNextJumpClip>>();
  private prerollingClipId: string | null = null;
  private unlockedSlotA = false;
  private unlockedSlotB = false;

  // Frame deduplication & 2D text overlay caching for butter-smooth mobile playback
  private videoFrameSerials = new WeakMap<HTMLVideoElement, number>();
  private videoFrameCallbacks = new Map<HTMLVideoElement, number>();
  private lastRenderedSig = '';
  private lastRenderedEffective: EffectivePreviewAdjustments | null = null;
  private visualDirty = true;
  private overlayCtx: CanvasRenderingContext2D | null = null;
  private overlayHasContent = false;
  private lastTextSig = '';

  private listeners = new Set<TimeListener>();

  constructor() {
    configurePlaybackAudioSession();
    this.domHost = document.createElement('div');
    this.domHost.setAttribute('aria-hidden', 'true');
    this.domHost.setAttribute('data-testid', 'playback-media-host');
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
    this.varispeedAudioEl = document.createElement('audio');
    this.varispeedAudioEl.preload = 'auto';
    this.varispeedAudioEl.muted = false;
    this.varispeedAudioEl.setAttribute('data-testid', 'varispeed-audio-el');
    this.domHost.appendChild(this.videoA);
    this.domHost.appendChild(this.videoB);
    this.domHost.appendChild(this.varispeedAudioEl);
    document.addEventListener?.('visibilitychange', this.onVisibilityChange);
    window.addEventListener?.('pagehide', this.onPageHide);
  }

  private onVisibilityChange = () => { if (document.hidden) this.pause(); };
  private onPageHide = () => this.pause();

  private createVideoElement(slot: 'A' | 'B' | 'overlay'): HTMLVideoElement {
    const v = document.createElement('video');
    v.playsInline = true;
    v.setAttribute('playsinline', 'true');
    v.setAttribute('webkit-playsinline', 'true');
    v.preload = 'auto';
    v.muted = false;
    disablePitchPreservation(v);
    v.style.width = '16px';
    v.style.height = '16px';
    v.style.objectFit = 'cover';

    const onFrameReady = () => {
      this.videoFrameSerials.set(v, (this.videoFrameSerials.get(v) ?? 0) + 1);
      if (this.isPlaying) return; // rAF loop exclusively renders during playback (no double-renders!)
      const showingTransition = this.project && this.previewTimeline.findTransition(this.currentTime);
      if (slot === 'overlay' || this.activeSlot === slot || showingTransition) {
        this.visualDirty = true;
        this.renderCurrentFrame();
      }
    };
    v.addEventListener('loadeddata', onFrameReady);
    v.addEventListener('canplay', onFrameReady);
    v.addEventListener('seeked', onFrameReady);
    v.addEventListener('error', () => {
      if (this.isPlaying && slot === this.activeSlot && v.error?.code !== 1) {
        this.failPlayback(new DOMException('Media playback failed', 'NotSupportedError'));
      }
    });
    if (slot !== 'overlay') {
      const prepare = () => {
        if (!this.project || this.previewSuspended) return;
        if (slot === this.activeSlot) {
          if (this.isPlaying && this.pendingActiveSeek) this.syncActiveClipForPlayback(false);
        } else {
          const hit = this.previewTimeline.findClip(this.currentTime);
          if (hit) this.preloadNextClip(hit.index, hit.clip.id);
        }
      };
      // Staging must not depend on readyState >= 3 of the outgoing decoder or
      // another RAF. Metadata/seek completion can arrive during a short clip.
      v.addEventListener('loadedmetadata', prepare);
      v.addEventListener('loadeddata', prepare);
      v.addEventListener('seeked', prepare);
    }

    // Track exact hardware-decoded video frames via requestVideoFrameCallback (Chrome/Safari/iOS 15.4+)
    {
      const vidWithRvfc = v as HTMLVideoElement & {
        requestVideoFrameCallback?: (cb: () => void) => number;
      };
      if (typeof vidWithRvfc.requestVideoFrameCallback === 'function') {
        const watchFrame = () => {
          if (!this.videoFrameCallbacks.has(v)) return;
          this.videoFrameSerials.set(v, (this.videoFrameSerials.get(v) ?? 0) + 1);
          try {
            const id = vidWithRvfc.requestVideoFrameCallback?.(watchFrame);
            if (id !== undefined) this.videoFrameCallbacks.set(v, id);
          } catch {
            // ignore on disposed video
          }
        };
        try {
          this.videoFrameCallbacks.set(v, vidWithRvfc.requestVideoFrameCallback(watchFrame));
        } catch {
          // ignore if unavailable
        }
      }
    }
    return v;
  }

  private getSourceFrameId(video: HTMLVideoElement): number {
    // currentTime advances on every rAF even when a 24/30fps decoder hasn't
    // produced a new frame. Prefer the decoded-frame serial where available.
    return this.videoFrameCallbacks.has(video)
      ? this.videoFrameSerials.get(video) ?? 0
      : video.currentTime;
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
    this.renderer?.setTurboMode(enabled);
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

    if (this.colorOverlayEl) this.colorOverlayEl.style.opacity = '0';
    if (this.effectOverlayEl) this.effectOverlayEl.style.opacity = '0';
    if (this.vignetteOverlayEl) this.vignetteOverlayEl.style.opacity = '0';
    if (this.flashOverlayEl) this.flashOverlayEl.style.opacity = '0';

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
    renderer?.setTurboMode(this.turboMode);
    renderer?.setLivePlaying(this.isPlaying);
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

  public setBypassKeyframeTransform(bypass: boolean) {
    if (this.bypassKeyframeTransform !== bypass) {
      this.bypassKeyframeTransform = bypass;
      this.visualDirty = true;
      this.lastDirectStyleSig = '';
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
    const previous = this.project;
    const changedProject = this.project?.id !== project?.id;
    const sourcesChanged = changedProject || this.mediaMap !== mediaMap || previous?.clips !== project?.clips;
    const audioGeometryChanged = this.audioTimelineIndex.update(project?.audioClips ?? []);
    const visualChanged = changedProject || this.mediaMap !== mediaMap || !previous || !project ||
      previous.clips !== project.clips || previous.overlayClips !== project.overlayClips ||
      previous.textClips !== project.textClips || previous.adjustmentClips !== project.adjustmentClips ||
      previous.globalAdjustments !== project.globalAdjustments || previous.globalMask !== project.globalMask ||
      previous.canvasBackground !== project.canvasBackground || previous.aspectRatio !== project.aspectRatio;
    this.project = project;
    if (this.previewTimeline.clips !== project?.clips) {
      this.clearTransitionFrame();
      this.previewTimeline = new PreparedPreviewTimeline(project?.clips ?? []);
      this.upcomingJumpCache.clear();
      this.cancelPausedSeek();
    }
    if (this.previewOverlays.clips !== project?.overlayClips) {
      this.previewOverlays = new PreparedPreviewOverlays(project?.overlayClips ?? []);
    }
    if (changedProject || previous?.clips !== project?.clips || audioGeometryChanged ||
      previous?.overlayClips !== project?.overlayClips || previous?.textClips !== project?.textClips ||
      previous?.adjustmentClips !== project?.adjustmentClips) {
      this.cachedProjectDuration = project ? getTotalProjectDuration(project) : 0;
    }
    this.mediaMap = mediaMap;
    if (visualChanged) {
      this.visualDirty = true;
      this.lastTextSig = '';
    }
    // Saving a thumbnail or changing a grade must not pause/reseek a warmed
    // standby video. The preparation key below invalidates actual source edits.
    if (changedProject) {
      this.preloadedTargetClipId = null;
      this.preparedSourceKey = null;
      this.prerollingClipId = null;
      this.pendingActiveSeek = null;
    }
    if (!project) {
      for (const entry of this.overlayVideos.values()) this.releaseOverlayVideo(entry);
      this.overlayVideos.clear();
      this.pause();
      this.renderer?.clearBlack();
      this.clearOverlay();
      return;
    }
    this.syncAudioPoolElements(project, sourcesChanged || audioGeometryChanged);
    if (visualChanged) this.syncOverlayVideoElements();
    this.refreshDuckingEnvelopesIfNeeded(project);
    if (sourcesChanged || previous?.globalMuted !== project.globalMuted) this.prewarmVarispeedAudioIfNeeded(project);

    const total = this.cachedProjectDuration;
    const timeClamped = this.currentTime > total;
    if (timeClamped) {
      this.currentTime = Math.max(0, total);
      this.lastTimelineTime = this.currentTime;
      this.lastTimelineAdvanceAt = performance.now();
      this.visualDirty = true;
      this.notifyListeners();
    }
    if (!this.isPlaying && (visualChanged || timeClamped)) {
      this.renderAtTime(this.currentTime, true);
    } else if (this.isPlaying) {
      // Live-update external audio Volume / Fade In / Fade Out / Mute / Ducking immediately!
      this.syncExternalAudioClips(false);
    }
  }

  private refreshDuckingEnvelopesIfNeeded(project: Project) {
    if (this.audioPreparationSuspended) return;
    const gainSig = duckingSettingsSignature(project);
    if (!gainSig) {
      this.speechAnalysisController?.abort();
      if (this.speechAnalysisTimer) clearTimeout(this.speechAnalysisTimer);
      this.speechAnalysisTimer = null;
      if (this.duckingGainTimer) clearTimeout(this.duckingGainTimer);
      this.duckingGainTimer = null;
      this.duckingGainCache.clear();
      this.lastDuckingGainSig = '';
      this.lastSpeechSig = '';
      this.speechAnalysisController = null;
      this.notifyAudioPreparation();
      return;
    }
    let input = this.speechSignatureInput;
    if (!input || input.clips !== project.clips || input.media !== this.mediaMap ||
      input.muted !== project.globalMuted || input.projectId !== project.id) {
      input = { clips: project.clips, media: this.mediaMap, muted: project.globalMuted,
        projectId: project.id, value: speechAnalysisSignature(project, this.mediaMap) };
      this.speechSignatureInput = input;
    }
    const speechSig = input.value;
    if (speechSig === this.lastSpeechSig) {
      if (gainSig !== this.lastDuckingGainSig) {
        if (this.duckingGainTimer) clearTimeout(this.duckingGainTimer);
        this.duckingGainTimer = setTimeout(() => {
          this.duckingGainTimer = null;
          if (this.project && !this.audioPreparationSuspended) {
            this.rebuildDuckingGains(this.project, duckingSettingsSignature(this.project));
          }
        }, 80);
      }
      return;
    }
    this.lastSpeechSig = speechSig;
    this.speechAnalysisController?.abort();
    if (this.speechAnalysisTimer) clearTimeout(this.speechAnalysisTimer);
    const controller = new AbortController();
    this.speechAnalysisController = controller;
    this.notifyAudioPreparation();
    // A slider drag changes the scene repeatedly; analyze only its latest audio state.
    this.speechAnalysisTimer = setTimeout(() => {
      this.speechAnalysisTimer = null;
      void analyzeProjectVideoSpeechEnvelope(project, this.mediaMap, controller.signal,
        () => waitForAudioTask(backgroundMediaWork.waitForIdle(), controller.signal)).then((envelope) => {
        if (controller.signal.aborted || this.audioPreparationSuspended || this.lastSpeechSig !== speechSig) return;
        this.speechEnvelope = envelope;
        const current = this.project;
        if (current) this.rebuildDuckingGains(current, duckingSettingsSignature(current));
      }).catch(() => {}).finally(() => {
        if (this.speechAnalysisController === controller) {
          this.speechAnalysisController = null;
          this.notifyAudioPreparation();
        }
      });
    }, 120);
  }

  private rebuildDuckingGains(project: Project, signature: string) {
    if (this.duckingGainTimer) clearTimeout(this.duckingGainTimer);
    this.duckingGainTimer = null;
    this.lastDuckingGainSig = signature;
    this.duckingGainCache.clear();
    const identicalSettings = new Map<string, Float32Array | null>();
    for (const clip of project.audioClips || []) {
      if (!clip.ducking?.enabled) continue;
      const config = clip.ducking;
      const key = JSON.stringify(config);
      if (!identicalSettings.has(key)) {
        identicalSettings.set(key, computeDuckingGainEnvelope(this.speechEnvelope,
          config.reductionPct, config.threshold, config.attackSec, config.releaseSec));
      }
      this.duckingGainCache.set(clip.id, identicalSettings.get(key)!);
    }
  }

  private updateExternalAudioDomDiagnostics(mode: string, activeVoices: number, sampleGain: number) {
    const roundedGain = Number(sampleGain.toFixed(3));
    const sig = `${mode}|${activeVoices}|${roundedGain}`;
    if (sig === this.lastExternalDiagSig) return;
    this.lastExternalDiagSig = sig;
    this.domHost.setAttribute('data-ext-audio-mode', mode);
    this.domHost.setAttribute('data-ext-audio-voices', String(activeVoices));
    this.domHost.setAttribute('data-ext-audio-gain', String(roundedGain));
  }

  private ensureExternalAudioContext(): AudioContext | null {
    if (this.externalAudioCtx && (this.externalAudioCtx.state === 'closed' || this.externalAudioNeedsReset)) {
      const previous = this.externalAudioCtx;
      this.stopAllExternalAudioVoices();
      for (const nodes of this.streamingAudioNodes.values()) { nodes.source.disconnect(); nodes.gain.disconnect(); }
      this.streamingAudioNodes.clear();
      for (const entry of this.audioElements.values()) { entry.el.pause(); entry.el.removeAttribute('src'); entry.el.load(); entry.el.remove(); }
      this.audioElements.clear();
      this.externalAudioCtx = null;
      this.externalAudioCtxUnlocked = false;
      this.resetExternalAudioRecovery();
      if (previous.state !== 'closed') void previous.close().catch(() => {});
    }
    this.externalAudioNeedsReset = false;
    if (this.externalAudioCtx) return this.externalAudioCtx;
    const AudioCtx =
      typeof window !== 'undefined'
        ? window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        : undefined;
    if (!AudioCtx) return null;
    try {
      this.externalAudioCtx = new AudioCtx();
      return this.externalAudioCtx;
    } catch {
      return null;
    }
  }

  private resetExternalAudioRecovery() {
    // Native promises cannot be cancelled. Retire their callbacks so a previous
    // Play cannot suspend/resume or keep the next Play waiting indefinitely.
    this.externalCtxRequest = null;
    this.lastExternalCtxResumePerf = -Infinity;
    this.externalContextWaitAt = null;
    this.lastExternalClock = -1;
    this.lastExternalClockAt = performance.now();
    this.externalClockAdvanced = false;
    this.lastExternalTimelineTime = Number.NaN;
  }

  private requestExternalAudioResume(ctx: AudioContext, cycle: boolean) {
    const request = { startedAt: performance.now(), cycle };
    this.externalCtxRequest = request;
    this.lastExternalCtxResumePerf = request.startedAt;
    const isCurrent = () => this.externalCtxRequest === request && this.externalAudioCtx === ctx;
    const pending = cycle ? ctx.suspend().then(() => {
      if (isCurrent() && this.isPlaying) return ctx.resume();
    }) : ctx.resume();
    void pending.catch(() => {}).finally(() => {
      if (!isCurrent()) return;
      this.externalCtxRequest = null;
      this.lastExternalClockAt = performance.now();
    });
  }

  private resumeExternalAudioContext(force = false): boolean {
    const ctx = this.externalAudioCtx;
    if (!ctx) return false;
    const now = performance.now();
    this.externalClockAdvanced = ctx.currentTime > this.lastExternalClock + 0.0001 || this.lastExternalClock < 0;
    if (force || (this.externalCtxRequest && now - this.externalCtxRequest.startedAt >= 1500)) {
      this.externalCtxRequest = null;
    }
    if (ctx.state === 'running') {
      if (this.externalClockAdvanced) {
        this.lastExternalClock = ctx.currentTime;
        this.lastExternalClockAt = now;
        this.externalContextWaitAt = null;
        // A progressing device is authoritative even if its resume promise is late.
        if (this.externalCtxRequest && !this.externalCtxRequest.cycle) this.externalCtxRequest = null;
      }
      if (this.externalCtxRequest) return false;
      // Allow native startup/clock quantization before changing the audio device.
      // Monitor even while voices are held: video may depend on this same device.
      if (now - this.lastExternalClockAt > 500) {
        if (now - this.lastExternalCtxResumePerf < 1000) return false;
        this.requestExternalAudioResume(ctx, true);
        return false;
      }
      return this.externalContextWaitAt === null;
    }
    if (ctx.state === 'closed') return false;
    // Safari also exposes "interrupted". Both buffered and streaming voices
    // must wait for a running context instead of repeatedly starting at time 0.
    if (!this.externalCtxRequest && (force || now - this.lastExternalCtxResumePerf >= 500)) {
      this.requestExternalAudioResume(ctx, false);
    }
    return false;
  }

  private unlockExternalAudioInUserGesture() {
    const ctx = this.ensureExternalAudioContext();
    if (!ctx) return;
    this.resumeExternalAudioContext(true);
    if (!this.externalAudioCtxUnlocked) {
      try {
        const buf = ctx.createBuffer(1, 1, Math.max(8000, ctx.sampleRate || 48000));
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.start(0);
        this.externalAudioCtxUnlocked = true;
      } catch {
        // ignore if locked by browser policy
      }
    }
    for (const clip of this.audioTimelineIndex.preloadAt(this.currentTime)) {
      if (this.decodedExternalAudioCache.get(clip.mediaId) !== null) continue;
      const asset = this.mediaMap[clip.mediaId];
      if (!asset) continue;
      const entry = this.getOrCreateFallbackAudioEntry(clip, asset.objectUrl);
      const nodes = this.ensureStreamingAudioNodes(clip.id, entry.el);
      if (!nodes) continue;
      nodes.gain.gain.setValueAtTime(0, ctx.currentTime);
      nodes.lastGain = Number.NaN;
      if (this.isPlaying && this.currentTime >= clip.timelineStart - 0.02 &&
        this.currentTime < clip.timelineStart + getAudioClipDuration(clip) - 0.01) {
        this.stageStreamingAudio(entry, clip, true);
        this.playStreamingAudio(clip.id, entry);
      } else {
        const started = entry.el.play();
        entry.el.pause();
        started?.catch(() => {});
      }
    }
  }

  private stopExternalAudioVoice(clipId: string) {
    const voice = this.externalAudioVoices.get(clipId);
    if (!voice) return;
    voice.source.onended = null;
    try {
      voice.source.stop();
    } catch {
      // ignore if already stopped
    }
    try {
      voice.source.disconnect();
    } catch {
      // ignore
    }
    try {
      voice.gainNode.disconnect();
    } catch {
      // ignore
    }
    this.externalAudioVoices.delete(clipId);
  }

  private stopAllExternalAudioVoices() {
    for (const id of Array.from(this.externalAudioVoices.keys())) {
      this.stopExternalAudioVoice(id);
    }
    this.updateExternalAudioDomDiagnostics('idle', 0, 0);
  }

  private prewarmExternalAudioBuffers(_project: Project) {
    if (this.audioPreparationSuspended) return;
    this.lastExternalPrewarmPerf = performance.now();
    const candidates = this.audioTimelineIndex.preloadAt(this.currentTime);
    const neededMediaIds = new Set(candidates.map((clip) => clip.mediaId));
    for (const mediaId of this.decodedExternalAudioCache.keys()) {
      if (!neededMediaIds.has(mediaId)) this.decodedExternalAudioCache.delete(mediaId);
    }
    let cachedBytes = 0;
    for (const buffer of this.decodedExternalAudioCache.values()) if (buffer) cachedBytes += audioBufferBytes(buffer);
    for (const mediaId of neededMediaIds) {
      if (this.decodedExternalAudioCache.has(mediaId)) continue;
      const asset = this.mediaMap[mediaId];
      if (!asset?.blob?.size) continue;
      // Play must not wait behind a waveform/beat/ducking decode of an entire
      // song. Reuse small ready buffers; otherwise stream through the gain node.
      const cached = sharedAudioDecodeCache.peek(asset.blob);
      const bytes = cached ? audioBufferBytes(cached) : 0;
      const admitted = cached && cachedBytes + bytes <= MAX_PREVIEW_MUSIC_PCM_BYTES;
      this.decodedExternalAudioCache.set(mediaId, admitted ? cached : null);
      if (admitted) cachedBytes += bytes;
    }
    for (const clip of candidates) {
      const asset = this.mediaMap[clip.mediaId];
      if (asset && this.decodedExternalAudioCache.get(clip.mediaId) === null) {
        const entry = this.getOrCreateFallbackAudioEntry(clip, asset.objectUrl);
        if (!this.isPlaying || clip.timelineStart > this.currentTime + 0.02) {
          this.stageStreamingAudio(entry, clip, false);
        }
      }
    }
  }

  private getOrCreateFallbackAudioEntry(clip: AudioTrackClip, objectUrl: string) {
    const existing = this.audioElements.get(clip.id);
    if (existing) {
      if (existing.mediaId !== clip.mediaId || existing.sourceUrl !== objectUrl) {
        existing.el.pause();
        existing.el.src = objectUrl;
        existing.mediaId = clip.mediaId;
        existing.sourceUrl = objectUrl;
        existing.playPending = false;
        existing.playPendingAt = 0;
        existing.playRequest = null;
        existing.needsSeek = true;
        existing.el.load();
      }
      return existing;
    }
    const el = document.createElement('audio');
    el.preload = 'auto';
    el.src = objectUrl;
    this.domHost.appendChild(el);
    const created: StreamingAudioEntry = { el, mediaId: clip.mediaId, sourceUrl: objectUrl,
      playPending: false, playPendingAt: 0, playRequest: null, needsSeek: true, lastSeekAt: -Infinity };
    this.audioElements.set(clip.id, created);
    el.addEventListener('loadedmetadata', () => {
      if (this.previewSuspended || this.audioElements.get(clip.id) !== created) return;
      const current = this.audioTimelineIndex.preloadAt(this.currentTime).find((item) => item.id === clip.id);
      if (current) this.stageStreamingAudio(created, current, false);
    });
    el.load();
    return created;
  }

  private stageStreamingAudio(entry: StreamingAudioEntry, clip: AudioTrackClip, force: boolean, correctDrift = true) {
    if (force) { entry.needsSeek = true; entry.playRequest = null; entry.playPending = false; }
    const el = entry.el;
    const sourceTime = clip.trimStart + Math.max(0, Math.min(getAudioClipDuration(clip), this.currentTime - clip.timelineStart));
    const now = performance.now();
    const drifted = correctDrift && !el.paused && !entry.playPending && now - entry.lastSeekAt >= 500 &&
      Math.abs(el.currentTime - sourceTime) > 0.14;
    if (el.readyState < 1 || el.seeking || (!entry.needsSeek && !drifted)) return;
    if (Math.abs(el.currentTime - sourceTime) > 0.015) {
      try { el.currentTime = sourceTime; } catch { return; }
      entry.lastSeekAt = now;
    }
    entry.needsSeek = false;
  }

  private ensureStreamingAudioNodes(clipId: string, element: HTMLAudioElement) {
    const cached = this.streamingAudioNodes.get(clipId);
    if (cached) return cached;
    const ctx = this.ensureExternalAudioContext();
    if (!ctx) return null;
    try {
      const source = ctx.createMediaElementSource(element);
      const gain = ctx.createGain();
      source.connect(gain);
      gain.connect(ctx.destination);
      const nodes = { source, gain, lastGain: Number.NaN };
      this.streamingAudioNodes.set(clipId, nodes);
      return nodes;
    } catch { return null; }
  }

  private syncAudioPoolElements(project: Project, sourcesChanged = true) {
    if (!sourcesChanged && this.audioProjectId === project.id) {
      this.prewarmExternalAudioBuffers(project);
      return;
    }
    const referencedMedia = new Set([...project.clips, ...(project.audioClips || [])].map((clip) => clip.mediaId));
    const relinked = Array.from(referencedMedia).some((id) => this.audioSourceBlobs.has(id)
      && this.audioSourceBlobs.get(id) !== this.mediaMap[id]?.blob);
    if (this.audioProjectId !== project.id || relinked) this.resetAudioPreparation(false);
    this.audioProjectId = project.id;
    this.audioSourceBlobs.clear();
    for (const id of referencedMedia) {
      const blob = this.mediaMap[id]?.blob;
      if (blob) this.audioSourceBlobs.set(id, blob);
    }
    this.audioTimelineIndex.update(project.audioClips || []);
    const activeIds = new Set((project.audioClips || []).map((c) => c.id));
    for (const id of Array.from(this.externalAudioVoices.keys())) {
      if (!activeIds.has(id)) {
        this.streamingAudioNodes.get(id)?.source.disconnect();
        this.streamingAudioNodes.get(id)?.gain.disconnect();
        this.streamingAudioNodes.delete(id);
        this.stopExternalAudioVoice(id);
      }
    }
    for (const [id, entry] of this.audioElements.entries()) {
      if (!activeIds.has(id)) {
        this.streamingAudioNodes.get(id)?.source.disconnect();
        this.streamingAudioNodes.get(id)?.gain.disconnect();
        this.streamingAudioNodes.delete(id);
        entry.el.pause();
        entry.el.src = '';
        entry.el.remove();
        this.audioElements.delete(id);
      }
    }
    this.prewarmExternalAudioBuffers(project);
  }

  private resetAudioPreparation(suspended: boolean) {
    this.audioPreparationSuspended = suspended;
    this.resetExternalAudioRecovery();
    this.audioLifecycle.abort();
    this.audioLifecycle = new AbortController();
    this.speechAnalysisController?.abort();
    this.speechAnalysisController = null;
    this.speechSignatureInput = null;
    this.notifyAudioPreparation();
    if (this.speechAnalysisTimer) clearTimeout(this.speechAnalysisTimer);
    this.speechAnalysisTimer = null;
    if (this.duckingGainTimer) clearTimeout(this.duckingGainTimer);
    this.duckingGainTimer = null;
    this.lastSpeechSig = '';
    this.lastDuckingGainSig = '';
    this.speechEnvelope = null;
    this.duckingGainCache.clear();
    this.stopAllExternalAudioVoices();
    for (const nodes of this.streamingAudioNodes.values()) { nodes.source.disconnect(); nodes.gain.disconnect(); }
    this.streamingAudioNodes.clear();
    for (const entry of this.audioElements.values()) { entry.el.pause(); entry.el.removeAttribute('src'); entry.el.load(); entry.el.remove(); }
    this.audioElements.clear();
    this.decodedExternalAudioCache.clear();
    this.decodedClipRangeCache.clear();
    this.decodedClipRangeBytes = 0;
    this.decodingClipRangePending.clear();
    this.buildingVarispeedWav.clear();
    for (const job of this.varispeedJobs.values()) job.controller.abort();
    this.varispeedJobs.clear();
    this.mp4AudioTrackCache.clear();
    this.stopLiveVarispeedAudio();
    this.clearVarispeedWavCache();
    this.lastExternalPrewarmPerf = -Infinity;
    if (suspended) sharedAudioDecodeCache.clear();
  }

  private createIndependentBlobUrl(asset: MediaAsset): string | null {
    if (asset.blob && asset.blob.size > 0 && typeof URL.createObjectURL === 'function') {
      try {
        return URL.createObjectURL(asset.blob);
      } catch {
        return null;
      }
    }
    return null;
  }

  private revokeBlobUrlSafe(url: string | null | undefined) {
    if (!url) return;
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }

  private releaseOverlayVideo(entry: { el: HTMLVideoElement; blobUrl?: string | null }) {
    entry.el.pause();
    const frameCallback = this.videoFrameCallbacks.get(entry.el);
    if (frameCallback !== undefined) entry.el.cancelVideoFrameCallback?.(frameCallback);
    this.videoFrameCallbacks.delete(entry.el);
    entry.el.removeAttribute('src');
    entry.el.load();
    entry.el.remove();
    this.revokeBlobUrlSafe(entry.blobUrl);
  }

  private syncOverlayVideoElements(timeSec = this.currentTime) {
    if (this.previewSuspended) return [];
    const selected = this.previewOverlays.videosForWindow(timeSec);
    reconcilePreviewVideoPool(this.overlayVideos, selected, (ov, existing) => {
      const asset = this.mediaMap[ov.mediaId];
      if (!asset) return undefined;
      if (!existing) {
        const el = this.createVideoElement('overlay');
        const blobUrl = this.createIndependentBlobUrl(asset);
        el.src = blobUrl || asset.objectUrl;
        el.load();
        this.domHost.appendChild(el);
        return { el, mediaId: ov.mediaId, sourceUrl: asset.objectUrl, blobUrl };
      } else if (existing.mediaId !== ov.mediaId || existing.sourceUrl !== asset.objectUrl || !existing.el.src) {
        this.revokeBlobUrlSafe(existing.blobUrl);
        const blobUrl = this.createIndependentBlobUrl(asset);
        existing.el.src = blobUrl || asset.objectUrl;
        existing.el.load();
        existing.mediaId = ov.mediaId;
        existing.sourceUrl = asset.objectUrl;
        existing.blobUrl = blobUrl;
      }
      return existing;
    }, (entry) => this.releaseOverlayVideo(entry));
    if (this.webglCanvas) this.webglCanvas.dataset.previewOverlayVideos = String(this.overlayVideos.size);
    return selected;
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
      try { cb(this.currentTime, this.isPlaying); } catch (error) { console.error('Playback subscriber failed', error); }
    }
  }

  public getPlaybackStatus(): PlaybackStatus { return { ...this.playbackStatus }; }

  public getFailureDiagnostics(): PlaybackFailureDiagnostics | null {
    return this.lastPlaybackFailure ? structuredClone(this.lastPlaybackFailure) : null;
  }

  public subscribeAudioPreparation(listener: (pending: boolean) => void): () => void {
    this.audioPreparationListeners.add(listener);
    listener(this.speechAnalysisController !== null);
    return () => { this.audioPreparationListeners.delete(listener); };
  }

  private notifyAudioPreparation() {
    for (const listener of this.audioPreparationListeners) {
      try { listener(this.speechAnalysisController !== null); } catch (error) { console.error('Audio preparation subscriber failed', error); }
    }
  }

  public subscribeStatus(listener: (status: PlaybackStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.getPlaybackStatus());
    return () => { this.statusListeners.delete(listener); };
  }

  private setPlaybackStatus(phase: PlaybackStatus['phase'], message: string | null = null) {
    if (this.playbackStatus.phase === phase && this.playbackStatus.message === message) return;
    this.playbackStatus = { phase, message };
    if (this.webglCanvas) this.webglCanvas.dataset.playbackStatus = JSON.stringify(this.playbackStatus);
    for (const listener of this.statusListeners) {
      try { listener(this.getPlaybackStatus()); } catch (error) { console.error('Playback status subscriber failed', error); }
    }
  }

  private failPlayback(error: unknown) {
    // Capture before pause clears the clock/request state. No media URLs, file
    // names or project content are included in this bounded, on-demand report.
    const now = performance.now();
    this.lastPlaybackFailure = {
      reason: error && typeof error === 'object' && 'name' in error ? String(error.name) : 'Error',
      timelineTime: this.currentTime,
      timelineStalledMs: Math.max(0, now - this.lastTimelineAdvanceAt),
      activeSlot: this.activeSlot,
      video: mediaPlaybackState(this.getActiveVideo()),
      audio: {
        state: this.externalAudioCtx?.state ?? 'unavailable',
        contextTime: this.externalAudioCtx?.currentTime ?? null,
        waitingMs: this.externalContextWaitAt === null ? 0 : Math.max(0, now - this.externalContextWaitAt),
        requestPending: this.externalCtxRequest !== null,
        bufferVoices: this.externalAudioVoices.size,
        streamCount: this.audioElements.size,
        streams: Array.from(this.audioElements.values()).slice(0, 8).map((entry) => mediaPlaybackState(entry.el)),
      },
    };
    // A thrown media/GPU operation must never leave isPlaying=true with no RAF.
    try { this.pause(); } catch { /* A failed paused redraw must not prevent cleanup. */ }
    this.isPlaying = false;
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    this.invalidatePlayRequest('A');
    this.invalidatePlayRequest('B');
    backgroundMediaWork.setBusy(this, false);
    this.setPlaybackStatus('error', playbackErrorMessage(error));
    this.notifyListeners();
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

  private getDecodeAudioContext(): OfflineAudioContext | null {
    if (this.decodeOfflineCtx) return this.decodeOfflineCtx;
    const OfflineCtx =
      typeof OfflineAudioContext !== 'undefined'
        ? OfflineAudioContext
        : typeof window !== 'undefined'
          ? (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext })
              .webkitOfflineAudioContext
          : undefined;
    if (!OfflineCtx) return null;
    try {
      this.decodeOfflineCtx = new OfflineCtx(2, 1024, 48000);
      return this.decodeOfflineCtx;
    } catch {
      return null;
    }
  }

  private getClipRangeKey(clip: Pick<TimelineClip, 'mediaId' | 'trimStart' | 'trimEnd'>): string {
    return `${clip.mediaId}|${clip.trimStart.toFixed(2)}|${clip.trimEnd.toFixed(2)}`;
  }

  private prewarmVarispeedAudioIfNeeded(project: Project) {
    if (this.audioPreparationSuspended || project.globalMuted) return;
    const near = project.clips.filter((clip) => clip.timelineStart <= this.currentTime + 8
      && clip.timelineStart + getClipDuration(clip) > this.currentTime).slice(0, 2);
    const mediaIds = new Set(near.map((clip) => clip.mediaId));
    for (const id of this.mp4AudioTrackCache.keys()) if (!mediaIds.has(id)) this.mp4AudioTrackCache.delete(id);
    for (const clip of near) {
      if (clip.muted || clip.isFreezeFrame || clip.volume <= 0.001 || !clipNeedsWebAudioVarispeed(clip)) continue;
      // Do not allocate a long future WAV while the current clip already occupies the audio budget.
      if (clip.timelineStart > this.currentTime && getClipDuration(clip) * 24000 * 4 > 16 * 1024 * 1024) continue;
      this.getOrBuildVarispeedWav(clip);
    }
  }

  private requestDecodeClipRangeAudio(clip: TimelineClip) {
    if (this.audioPreparationSuspended) return;
    const rangeKey = this.getClipRangeKey(clip);
    if (this.decodedClipRangeCache.has(rangeKey) || this.decodingClipRangePending.has(rangeKey)) return;
    const asset = this.mediaMap[clip.mediaId];
    if (!asset || asset.kind === 'image') { this.decodedClipRangeCache.set(rangeKey, null); return; }
    const ctx = this.getDecodeAudioContext();
    if (!ctx) return;
    const signal = this.audioLifecycle.signal;
    this.decodingClipRangePending.add(rangeKey);
    void this.clipAudioDecodeQueue.run(async () => {
      if (!this.project?.clips.some((current) => this.getClipRangeKey(current) === rangeKey)) throw new DOMException('Trecho de áudio removido.', 'AbortError');
      const decoded = await decodeClipAudioRangeFromBlob(asset.blob, asset.sizeBytes, clip.trimStart, clip.trimEnd,
        (data) => ctx.decodeAudioData(data), this.mp4AudioTrackCache, asset.id, MAX_VARISPEED_DECODE_BYTES);
      throwIfAudioAborted(signal);
      return decoded;
    }, signal).then((result) => {
      if (signal.aborted || this.mediaMap[clip.mediaId]?.blob !== asset.blob
        || !this.project?.clips.some((current) => this.getClipRangeKey(current) === rangeKey)) return;
      const bytes = result ? audioBufferBytes(result.buffer) : 0;
      while (this.decodedClipRangeCache.size && (this.decodedClipRangeCache.size >= MAX_DECODED_CLIP_AUDIO_CACHE
        || this.decodedClipRangeBytes + bytes > 48 * 1024 * 1024)) {
        const oldest = this.decodedClipRangeCache.keys().next().value!;
        const old = this.decodedClipRangeCache.get(oldest);
        if (old) this.decodedClipRangeBytes -= audioBufferBytes(old.buffer);
        this.decodedClipRangeCache.delete(oldest);
      }
      this.decodedClipRangeCache.set(rangeKey, result);
      this.decodedClipRangeBytes += bytes;
      if (result) this.getOrBuildVarispeedWav(clip);
    }).catch(() => {
      if (!signal.aborted && this.project?.clips.some((current) => this.getClipRangeKey(current) === rangeKey)) this.decodedClipRangeCache.set(rangeKey, null);
    }).finally(() => {
      if (!signal.aborted) this.decodingClipRangePending.delete(rangeKey);
    });
  }

  private getOrBuildVarispeedWav(clip: TimelineClip): { url: string; duration: number } | null {
    if (this.audioPreparationSuspended) return null;
    const sig = getVarispeedClipSignature(clip);
    const previousJob = this.varispeedJobs.get(clip.id);
    if (previousJob && previousJob.signature !== sig) {
      previousJob.controller.abort();
      this.varispeedJobs.delete(clip.id);
    }
    const cached = this.varispeedWavCache.get(sig);
    if (cached) {
      this.varispeedWavCache.delete(sig);
      this.varispeedWavCache.set(sig, cached);
      return cached;
    }
    if (this.buildingVarispeedWav.has(sig)) return null;
    const rangeKey = this.getClipRangeKey(clip);
    const entry = this.decodedClipRangeCache.get(rangeKey);
    if (!entry) { this.requestDecodeClipRangeAudio(clip); return null; }
    const decoded = entry.buffer;
    const relTrimStart = Math.max(0, clip.trimStart - entry.bufferOffsetSec);
    const relTrimEnd = Math.min(decoded.duration, clip.trimEnd - entry.bufferOffsetSec);
    if (relTrimEnd <= relTrimStart) return null;
    const firstSample = Math.floor(relTrimStart * decoded.sampleRate);
    const endSample = Math.min(decoded.length, Math.ceil(relTrimEnd * decoded.sampleRate) + 2);
    const srcChannels = Array.from({ length: Math.min(2, decoded.numberOfChannels) }, (_, channel) =>
      decoded.getChannelData(channel).subarray(firstSample, endSample));
    const lifecycle = this.audioLifecycle.signal;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    lifecycle.addEventListener('abort', onAbort, { once: true });
    const signal = controller.signal;
    this.varispeedJobs.set(clip.id, { signature: sig, controller });
    this.buildingVarispeedWav.add(sig);
    void waitForAudioTask(new Promise<void>((resolve) => setTimeout(resolve, 80)), signal).then(() => buildVarispeedWavAsync({ srcChannels, srcSampleRate: decoded.sampleRate,
      outSampleRate: getClipDuration(clip) > 30 ? 24000 : Math.min(48000, decoded.sampleRate),
      trimStart: relTrimStart - firstSample / decoded.sampleRate,
      trimEnd: relTrimEnd - firstSample / decoded.sampleRate,
      speed: clip.speed || 1, speedRamp: clip.speedRamp, reversed: clip.reversed }, signal))
      .then(({ blob, duration }) => {
        if (signal.aborted || !this.project?.clips.some((current) => getVarispeedClipSignature(current) === sig)) return;
        const url = URL.createObjectURL(blob);
        for (const [key, old] of this.varispeedWavCache) {
          if (this.varispeedWavCache.size < MAX_VARISPEED_WAV_CACHE && this.varispeedWavBytes + blob.size <= 32 * 1024 * 1024) break;
          if (key === this.varispeedLoadedSig || key === this.activeVarispeedSig) continue;
          URL.revokeObjectURL(old.url);
          this.varispeedWavCache.delete(key);
          this.varispeedWavBytes -= old.bytes;
        }
        this.varispeedWavCache.set(sig, { url, duration, bytes: blob.size });
        this.varispeedWavBytes += blob.size;
        // A large decoded source is only needed until its compact WAV has been prepared.
        const retained = this.decodedClipRangeCache.get(rangeKey);
        if (retained && audioBufferBytes(retained.buffer) > 16 * 1024 * 1024) {
          this.decodedClipRangeBytes -= audioBufferBytes(retained.buffer);
          this.decodedClipRangeCache.delete(rangeKey);
        }
      }).catch(() => {}).finally(() => {
        lifecycle.removeEventListener('abort', onAbort);
        if (!Array.from(this.varispeedJobs.values()).some((job) => job.signature === sig && job.controller !== controller)) this.buildingVarispeedWav.delete(sig);
        if (this.varispeedJobs.get(clip.id)?.controller === controller) this.varispeedJobs.delete(clip.id);
      });
    return null;
  }

  private clearVarispeedWavCache() {
    if (!this.varispeedAudioEl.paused) {
      this.varispeedAudioEl.pause();
    }
    this.varispeedAudioEl.removeAttribute('src');
    this.varispeedAudioEl.load();
    this.varispeedLoadedSig = null;
    for (const item of this.varispeedWavCache.values()) {
      try {
        URL.revokeObjectURL(item.url);
      } catch {
        // ignore
      }
    }
    this.varispeedWavCache.clear();
    this.varispeedWavBytes = 0;
  }

  private unlockVarispeedAudioInUserGesture(preferredClip?: TimelineClip | null) {
    if (this.varispeedUnlocked) return;
    if (!this.varispeedAudioEl.src) {
      const preferredWav =
        preferredClip && clipNeedsWebAudioVarispeed(preferredClip)
          ? this.getOrBuildVarispeedWav(preferredClip)
          : null;
      if (preferredWav) {
        this.varispeedAudioEl.src = preferredWav.url;
        this.varispeedLoadedSig = getVarispeedClipSignature(preferredClip!);
      } else {
        if (!this.silentUnlockWavUrl) {
          this.silentUnlockWavUrl = URL.createObjectURL(buildSilentWavBlob());
        }
        this.varispeedAudioEl.src = this.silentUnlockWavUrl;
        this.varispeedLoadedSig = '__unlock__';
      }
    }
    this.varispeedAudioEl.muted = false;
    const p = this.varispeedAudioEl.play();
    this.varispeedAudioEl.pause();
    this.varispeedUnlocked = true;
    if (p && typeof p.catch === 'function') {
      p.catch(() => {});
    }
  }

  private stopLiveVarispeedAudio() {
    if (!this.varispeedAudioEl.paused) {
      this.varispeedAudioEl.pause();
    }
    this.activeVarispeedClipId = null;
    this.activeVarispeedSig = null;
    this.varispeedPlayPending = false;
    this.varispeedPlayPendingAt = 0;
  }

  /**
   * Plays sample-accurate varispeed WAV audio via native HTMLAudioElement so Speed Ramps (<0.5x / >4x)
   * and Reverse follow every curve point reliably on iOS Safari & Desktop.
   */
  private syncLiveVarispeedAudio(
    clip: TimelineClip,
    localTime: number,
    targetGain: number,
    shouldMute: boolean,
    forceSeek: boolean,
    activeVideo: HTMLVideoElement,
  ): boolean {
    if (!this.isPlaying || shouldMute || !clipNeedsWebAudioVarispeed(clip)) {
      this.stopLiveVarispeedAudio();
      return false;
    }

    const wav = this.getOrBuildVarispeedWav(clip);
    if (!wav) {
      this.stopLiveVarispeedAudio();
      return false;
    }

    // Mute <video> BEFORE starting unmuted <audio> so iOS Safari keeps both rolling together!
    if (!activeVideo.muted) {
      activeVideo.muted = true;
    }

    const sig = getVarispeedClipSignature(clip);
    if (this.varispeedLoadedSig !== sig) {
      if (!this.varispeedAudioEl.paused) {
        this.varispeedAudioEl.pause();
      }
      this.varispeedAudioEl.src = wav.url;
      this.varispeedAudioEl.load();
      this.varispeedLoadedSig = sig;
      this.varispeedPlayPending = false;
      this.varispeedPlayPendingAt = 0;
    }

    if (this.varispeedAudioEl.muted) {
      this.varispeedAudioEl.muted = false;
    }
    const clampedGain = Math.max(0, Math.min(1, targetGain));
    if (Math.abs(this.varispeedAudioEl.volume - clampedGain) > 0.008) {
      this.varispeedAudioEl.volume = clampedGain;
    }

    const offset = Math.max(0, Math.min(Math.max(0.01, wav.duration - 0.02), localTime));
    const clipChanged =
      this.activeVarispeedClipId !== clip.id || this.activeVarispeedSig !== sig;

    if (
      this.varispeedAudioEl.readyState >= 1 &&
      !this.varispeedAudioEl.seeking &&
      (forceSeek || clipChanged || Math.abs(this.varispeedAudioEl.currentTime - offset) > 0.14)
    ) {
      try {
        this.varispeedAudioEl.currentTime = offset;
      } catch {
        // ignore
      }
    }

    const nowPerf = performance.now();
    if (
      this.varispeedAudioEl.paused &&
      (!this.varispeedPlayPending || nowPerf - this.varispeedPlayPendingAt >= 350)
    ) {
      this.varispeedPlayPending = true;
      this.varispeedPlayPendingAt = nowPerf;
      const p = this.varispeedAudioEl.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          this.varispeedPlayPending = false;
          this.varispeedPlayPendingAt = 0;
        }).catch(() => {
          this.varispeedPlayPending = false;
          this.varispeedPlayPendingAt = 0;
        });
      } else {
        this.varispeedPlayPending = false;
        this.varispeedPlayPendingAt = 0;
      }
    }

    this.activeVarispeedClipId = clip.id;
    this.activeVarispeedSig = sig;
    return true;
  }

  private ensureSlotMedia(slot: 'A' | 'B', mediaId: string) {
    const asset = this.mediaMap[mediaId];
    if (!asset || asset.kind === 'image') return false;
    const video = slot === 'A' ? this.videoA : this.videoB;
    const loaded = slot === 'A' ? this.loadedMediaA : this.loadedMediaB;
    const source = slot === 'A' ? this.loadedSourceA : this.loadedSourceB;
    if (loaded !== mediaId || source !== asset.objectUrl) {
      this.invalidatePlayRequest(slot);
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
      if (slot === 'A') {
        this.loadedMediaA = mediaId;
        this.loadedSourceA = asset.objectUrl;
        this.unlockedSlotA = false;
        this.playPendingA = false;
        this.playPendingAtA = 0;
      } else {
        this.loadedMediaB = mediaId;
        this.loadedSourceB = asset.objectUrl;
        this.unlockedSlotB = false;
        this.playPendingB = false;
        this.playPendingAtB = 0;
      }
      return true;
    }
    return false;
  }

  private nextJump(currentIndex: number) {
    if (!this.upcomingJumpCache.has(currentIndex)) {
      this.upcomingJumpCache.set(currentIndex, findNextJumpClip(this.project?.clips ?? [], currentIndex));
    }
    return this.upcomingJumpCache.get(currentIndex) ?? null;
  }

  private preparedClipKey(slot: 'A' | 'B', clip: TimelineClip): string {
    return `${slot}|${clip.id}|${this.mediaMap[clip.mediaId]?.objectUrl}|${getVarispeedClipSignature(clip)}`;
  }

  private preloadNextClip(currentIndex: number, currentClipId: string) {
    if (!this.project) return;
    // After the midpoint both slots still belong to the transition. Before it,
    // loading/positioning the incoming partner is necessary even while paused.
    const tr = this.previewTimeline.findTransition(this.currentTime);
    if (tr && tr.incomingClip.id === currentClipId) return;
    const jump = this.nextJump(currentIndex);
    if (!jump) {
      this.preloadedTargetClipId = null;
      this.preparedSourceKey = null;
      return;
    }

    const nextClip = jump.clip;
    const standbySlot = this.activeSlot === 'A' ? 'B' : 'A';
    const standbyVideo = this.getStandbyVideo();
    const key = this.preparedClipKey(standbySlot, nextClip);
    if (key === this.preparedSourceKey && this.preloadedTargetClipId === nextClip.id) {
      return;
    }

    if (this.preparedSourceKey !== key) {
      this.invalidatePlayRequest(standbySlot);
      standbyVideo.pause();
      this.prerollingClipId = null;
      this.preloadedTargetClipId = null;
      this.preparedSourceKey = key;
    }

    this.ensureSlotMedia(standbySlot, nextClip.mediaId);

    standbyVideo.muted = true;

    if (standbyVideo.readyState >= 1) {
      if (!standbyVideo.paused) standbyVideo.pause();
      const { stageTime } = computePrerollStageTime(
        nextClip.trimStart,
        nextClip.speed,
        nextClip.reversed,
        nextClip.trimEnd,
      );
      const target = clampSafeSourceSeekTime(stageTime, nextClip.sourceDuration);
      const distance = Math.abs(standbyVideo.currentTime - target);
      // Even an entry at zero needs its initial 1ms seek when metadata is all
      // Safari has loaded; otherwise no decoded frame may arrive before Play.
      if (distance > 0.015 || (standbyVideo.readyState < 2 && distance > 0.0001)) {
        if (standbyVideo.seeking) {
          // Retry staging on the next frame once the in-flight seek completes
          return;
        }
        try {
          standbyVideo.currentTime = target;
        } catch {
          // ignore
        }
      }
      // Metadata alone does not mean a decoded first frame is available.
      if (standbyVideo.readyState >= 2 && !standbyVideo.seeking) {
        this.preloadedTargetClipId = nextClip.id;
      }
    }
  }

  /**
   * Starts only a decoded entry frame in a short window before the boundary.
   * Long pre-rolls either skipped the clip's opening or waited before its in-point.
   */
  private maybePrerollNextClip(currentIndex: number) {
    if (!this.project || !this.isPlaying) return;
    const jump = this.nextJump(currentIndex);
    if (!jump) return;
    const nextClip = jump.clip;
    if (nextClip.isFreezeFrame || nextClip.reversed || nextClip.speedRamp?.enabled) return;

    const { prerollWindowSec } = computePrerollStageTime(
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
    if (loaded !== nextClip.mediaId || standbyVideo.readyState < 2 || standbyVideo.seeking ||
      this.preloadedTargetClipId !== nextClip.id) return;

    const nextRate = Math.max(0.25, Math.min(4, nextClip.speed || 1));

    disablePitchPreservation(standbyVideo);
    if (Math.abs(standbyVideo.playbackRate - nextRate) > 0.02) {
      standbyVideo.playbackRate = nextRate;
    }

    // Keep standby silent during the bounded pre-roll (at most 40ms):
    // - On iOS/iPadOS: muted = true allows concurrent warm GOP pre-roll without taking audio focus from active slot!
    // - On Desktop/Android: volume = 0 with muted = false.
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
   * Unlocks the standby <video> element inside the user's Play tap gesture BEFORE starting the active slot
   * so iOS Safari grants unmuted privilege to BOTH slots without taking audio focus away from the active video!
   */
  private unlockStandbySlotInUserGesture() {
    const standbySlot = this.activeSlot === 'A' ? 'B' : 'A';
    const alreadyUnlocked = standbySlot === 'A' ? this.unlockedSlotA : this.unlockedSlotB;
    if (alreadyUnlocked) return;
    const standbyVideo = this.getStandbyVideo();
    if (!standbyVideo.src) return;
    const src = standbyVideo.src;
    const prevStageTime = standbyVideo.currentTime;
    standbyVideo.muted = false;
    if (!IS_APPLE_MOBILE) standbyVideo.volume = 0;
    const p = standbyVideo.play();
    standbyVideo.pause();
    if (IS_APPLE_MOBILE) {
      // Leave standby muted until handoff so concurrent pre-roll never interrupts active unmuted playback!
      standbyVideo.muted = true;
    } else {
      standbyVideo.muted = false;
      standbyVideo.volume = 0;
    }
    if (standbySlot === 'A') this.unlockedSlotA = true;
    else this.unlockedSlotB = true;

    if (p && typeof p.then === 'function') {
      p.then(() => {
        if (standbyVideo.src !== src || this.previewSuspended) return;
        if (this.prerollingClipId === null && this.activeSlot !== standbySlot) {
          standbyVideo.pause();
          if (IS_APPLE_MOBILE) {
            standbyVideo.muted = true;
          } else {
            standbyVideo.muted = false;
            standbyVideo.volume = 0;
          }
          if (Math.abs(standbyVideo.currentTime - prevStageTime) > 0.25) {
            this.preloadedTargetClipId = null;
            this.preparedSourceKey = null;
          }
        }
      }).catch(() => {});
    }
  }

  public play() {
    try { this.startPlayback(); } catch (error) { this.failPlayback(error); }
  }

  private startPlayback() {
    if (!this.project || this.isPlaying || this.previewSuspended) return;
    this.cancelPausedSeek();
    const total = getTotalProjectDuration(this.project);
    if (total <= 0) return;
    if (this.currentTime >= total - 0.02) {
      this.currentTime = 0;
    }
    this.setPlaybackStatus('starting', 'Preparando reprodução…');
    this.lastPlaybackFailure = null;
    backgroundMediaWork.setBusy(this, true);

    configurePlaybackAudioSession();
    const hitNow = this.currentTime < this.previewTimeline.duration ? this.previewTimeline.findClip(this.currentTime) : null;
    const hasVarispeedClips = this.project.clips.some((c) => clipNeedsWebAudioVarispeed(c));
    this.isPlaying = true;
    this.isSeeking = false;
    this.pendingSeekTime = null;
    this.playPendingA = false;
    this.playPendingB = false;
    this.playPendingAtA = 0;
    this.playPendingAtB = 0;
    this.autoplayMutedFallback = false;
    this.lastObservedVideoCt = -1;
    this.lastVideoAdvancePerf = performance.now();
    this.visualDirty = true;
    this.prerollingClipId = null;
    this.cutClockOffsetSec = 0;
    this.pendingParkStandby = false;
    this.lastRenderedSig = '';
    this.renderer?.setLivePlaying(true);
    this.lastPerfNow = performance.now();
    this.lastRafNow = null;
    this.lastTimelineAdvanceAt = this.lastPerfNow;
    this.lastTimelineTime = this.currentTime;
    this.playbackRecoveryAttempted = false;
    this.resetExternalAudioRecovery();

    if (hitNow && !hitNow.clip.isFreezeFrame) {
      const jumpNow = this.nextJump(hitNow.index);
      const standbySlot = this.activeSlot === 'A' ? 'B' : 'A';
      const standbyVideo = this.getStandbyVideo();
      if (!standbyVideo.src) {
        this.ensureSlotMedia(standbySlot, jumpNow?.clip.mediaId ?? hitNow.clip.mediaId);
      }
      // MUST unlock standby BEFORE starting active video so iOS never pauses the active slot!
      this.unlockStandbySlotInUserGesture();
    }

    if (hasVarispeedClips) {
      this.prewarmVarispeedAudioIfNeeded(this.project);
      this.unlockVarispeedAudioInUserGesture(hitNow?.clip);
    }
    if ((this.project.audioClips || []).length > 0) {
      this.prewarmExternalAudioBuffers(this.project);
      this.unlockExternalAudioInUserGesture();
    }
    this.syncActiveClipForPlayback(true);
    this.syncOverlayVideosPlayback(true);
    // Active streams were positioned/started in this gesture. Do not invalidate
    // their new play requests or abort them with a second forced start.
    this.syncExternalAudioClips(false);
    this.notifyListeners();

    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    if (this.isPlaying) this.rafId = requestAnimationFrame(this.tick);
  }

  public pause() {
    if (!this.isPlaying && this.rafId === null) return;
    this.clearTransitionFrame();
    this.isPlaying = false;
    backgroundMediaWork.setBusy(this, false);
    this.setPlaybackStatus('paused');
    this.resetExternalAudioRecovery();
    this.cancelPausedSeek();
    this.invalidatePlayRequest('A');
    this.invalidatePlayRequest('B');
    this.prerollingClipId = null;
    this.preloadedTargetClipId = null;
    this.preparedSourceKey = null;
    this.pendingActiveSeek = null;
    this.cutClockOffsetSec = 0;
    this.pendingParkStandby = false;
    this.isSeeking = false;
    if (this.renderMode === 'hardware') {
      this.parkVideoElement(this.getStandbyVideo());
    }
    this.pendingSeekTime = null;
    this.renderer?.setLivePlaying(false);
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.videoA.pause();
    this.videoB.pause();
    this.stopLiveVarispeedAudio();
    this.playPendingA = false;
    this.playPendingB = false;
    this.playPendingAtA = 0;
    this.playPendingAtB = 0;
    this.stopAllExternalAudioVoices();
    for (const entry of this.audioElements.values()) {
      entry.playRequest = null;
      entry.playPending = false;
      entry.needsSeek = true;
      entry.el.pause();
    }
    for (const entry of this.overlayVideos.values()) entry.el.pause();
    this.notifyListeners();
    this.visualDirty = true;
    // Render already-decoded paused frame with ZERO seek (avoids 4K60 HEVC seeking lock on Pause/Resume!)
    this.renderAtTime(this.currentTime, false);
  }

  public togglePlay() {
    if (this.isPlaying) this.pause();
    else this.play();
  }

  public seek(timeSec: number) {
    if (!this.project) return;
    this.clearTransitionFrame();
    const total = getTotalProjectDuration(this.project);
    const clamped = Math.max(0, Math.min(total, timeSec));
    this.currentTime = clamped;
    this.lastTimelineTime = clamped;
    this.lastTimelineAdvanceAt = performance.now();
    this.prerollingClipId = null;
    this.preloadedTargetClipId = null;
    this.preparedSourceKey = null;
    this.cutClockOffsetSec = 0;
    this.pendingParkStandby = false;
    const standby = this.getStandbyVideo();
    if (!standby.paused) standby.pause();
    if (this.renderMode === 'hardware') {
      this.parkVideoElement(standby);
    }
    this.visualDirty = true;
    this.notifyListeners();

    if (this.isPlaying) {
      this.invalidatePlayRequest('A');
      this.invalidatePlayRequest('B');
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
    this.syncOverlayVideoElements(timeSec);
    const active = this.previewOverlays.activeAt(timeSec);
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

    const hit = this.previewTimeline.findClip(timeSec);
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
    const generation = ++this.pausedSeekGeneration;
    const isCurrent = () => generation === this.pausedSeekGeneration && !this.isPlaying &&
      this.currentClipId === clip.id && this.getActiveVideo() === video;

    const drawWhenReady = () => {
      if (!isCurrent()) return;
      this.pausedSeekCleanup?.();
      this.pausedSeekCleanup = null;
      this.isSeeking = false;
      if (this.isPlaying) {
        this.pendingSeekTime = null;
        return;
      }
      this.renderSceneAt(timeSec);
      if (this.pendingSeekTime !== null) {
        const nextT = this.pendingSeekTime;
        this.pendingSeekTime = null;
        this.performSeekAndRender(nextT);
      }
    };

    const safeSourceTime = clampSafeSourceSeekTime(sourceTime, clip.sourceDuration);
    const seekTarget = video.readyState < 2 ? Math.max(0.001, safeSourceTime) : safeSourceTime;

    if (video.readyState < 1) {
      this.isSeeking = true;
      const onMeta = () => {
        video.removeEventListener('loadedmetadata', onMeta);
        if (!isCurrent()) return;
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
      this.pausedSeekCleanup = () => {
        clearTimeout(metaTimer);
        video.removeEventListener('loadedmetadata', onMeta);
        video.removeEventListener('seeked', onSeeked);
      };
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
    this.pausedSeekCleanup = () => {
      clearTimeout(fallbackTimer);
      video.removeEventListener('seeked', onSeeked);
    };
    try {
      video.currentTime = seekTarget;
    } catch {
      clearTimeout(fallbackTimer);
      video.removeEventListener('seeked', onSeeked);
      drawWhenReady();
    }
  }

  private cancelPausedSeek() {
    this.pausedSeekGeneration++;
    this.pausedSeekCleanup?.();
    this.pausedSeekCleanup = null;
    this.isSeeking = false;
    this.pendingSeekTime = null;
  }

  private invalidatePlayRequest(slot: 'A' | 'B') {
    const video = slot === 'A' ? this.videoA : this.videoB;
    this.playRequests.delete(video);
    this.playRetryAfter.delete(video);
    if (slot === 'A') { this.playPendingA = false; this.playPendingAtA = 0; }
    else { this.playPendingB = false; this.playPendingAtB = 0; }
  }

  private safePlayVideo(slot: 'A' | 'B', video: HTMLVideoElement, allowMuteFallback: boolean) {
    const nowPerf = performance.now();
    const isPending = slot === 'A' ? this.playPendingA : this.playPendingB;
    const pendingAt = slot === 'A' ? this.playPendingAtA : this.playPendingAtB;
    if ((isPending && nowPerf - pendingAt < 350) || !video.paused ||
      nowPerf < (this.playRetryAfter.get(video) ?? 0)) return;
    if (slot === 'A') {
      this.playPendingA = true;
      this.playPendingAtA = nowPerf;
    } else {
      this.playPendingB = true;
      this.playPendingAtB = nowPerf;
    }

    const request = {};
    const src = video.src;
    this.playRequests.set(video, request);
    const isCurrent = () => this.playRequests.get(video) === request && video.src === src &&
      this.isPlaying && !this.previewSuspended &&
      (slot === this.activeSlot || this.prerollingClipId !== null);
    const p = video.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        if (!isCurrent()) return;
        this.playRetryAfter.delete(video);
        if (slot === 'A') {
          this.playPendingA = false;
          this.playPendingAtA = 0;
        } else {
          this.playPendingB = false;
          this.playPendingAtB = 0;
        }
      }).catch((err) => {
        if (!isCurrent()) return;
        if (slot === 'A') {
          this.playPendingA = false;
          this.playPendingAtA = 0;
        } else {
          this.playPendingB = false;
          this.playPendingAtB = 0;
        }
        if (err?.name === 'AbortError') return;
        if (slot === this.activeSlot) {
          this.failPlayback(err);
          return;
        }
        if (allowMuteFallback && err?.name === 'NotAllowedError' && !video.muted) {
          video.muted = true;
          this.safePlayVideo(slot, video, false);
        } else {
          // A refused pre-roll must not issue another native play on every RAF.
          // Activating the slot invalidates this delay so the cut can start now.
          this.playRetryAfter.set(video, performance.now() + 500);
        }
      });
    } else {
      if (slot === 'A') {
        this.playPendingA = false;
        this.playPendingAtA = 0;
      } else {
        this.playPendingB = false;
        this.playPendingAtB = 0;
      }
    }
  }

  private syncActiveClipForPlayback(forceSeek: boolean) {
    if (!this.project) return;
    // The evaluator's final-frame fallback is for painting a paused preview,
    // not for repeatedly re-entering the final video while music continues.
    const hit = this.currentTime < this.previewTimeline.duration
      ? this.previewTimeline.findClip(this.currentTime) : null;
    if (!hit) {
      this.videoA.pause();
      this.videoB.pause();
      this.stopLiveVarispeedAudio();
      return;
    }

    const { clip, index, localTime, sourceTime, instantSpeed } = hit;
    if (clip.isFreezeFrame) {
      if (!this.videoA.paused) this.videoA.pause();
      if (!this.videoB.paused) this.videoB.pause();
      this.stopLiveVarispeedAudio();
      this.currentClipId = clip.id;
      this.currentClipRef = clip;
      this.prerollingClipId = null;
      if (!this.previewTimeline.findTransition(this.currentTime)) {
        this.preloadNextClip(index, clip.id);
      }
      return;
    }

    const switchedClip = this.currentClipId !== clip.id;
    const previousClipId = this.currentClipId;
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
        !this.previewTimeline.findTransition(this.currentTime) &&
        isContiguousVideoCut(prevClip, clip) &&
        activeLoaded === clip.mediaId &&
        (this.activeSlot === 'A' ? this.loadedSourceA : this.loadedSourceB) === this.mediaMap[clip.mediaId]?.objectUrl &&
        activeVid.readyState >= 2 &&
        Math.abs(activeVid.currentTime - sourceTime) < 0.2
      ) {
        wasSeamlessContiguous = true;
        this.stopLiveVarispeedAudio();
        this.currentClipId = clip.id;
        this.currentClipRef = clip;
        this.visualDirty = true;
        // The standby entry for the next non-contiguous jump stays prepared.
      } else {
        // Non-contiguous jump or different file: instant GPU flip to preloaded/prerolled standby slot!
        const prevSlot = this.activeSlot;
        const prevVideo = activeVid;
        this.stopLiveVarispeedAudio();

        const standbySlot = this.activeSlot === 'A' ? 'B' : 'A';
        const standbyLoaded = standbySlot === 'A' ? this.loadedMediaA : this.loadedMediaB;
        if (standbyLoaded === clip.mediaId) {
          wasPrerolledHit =
            (this.prerollingClipId === clip.id || this.preloadedTargetClipId === clip.id) &&
            this.preparedSourceKey === this.preparedClipKey(standbySlot, clip);
          this.activeSlot = standbySlot;
          // Unmuting a preroll can pause it under Safari's media policy. Do not
          // let its still-pending muted play request delay the audible restart.
          this.invalidatePlayRequest(standbySlot);
          if (this.ensureSlotMedia(standbySlot, clip.mediaId)) wasPrerolledHit = false;
        } else {
          this.ensureSlotMedia(this.activeSlot, clip.mediaId);
        }

        // IMMEDIATELY pause outgoing 4K60 decoder on cut; on iOS mute outgoing slot so incoming unmuted audio claims session cleanly!
        if (this.activeSlot !== prevSlot) {
          this.invalidatePlayRequest(prevSlot);
          prevVideo.pause();
          if (IS_APPLE_MOBILE) prevVideo.muted = true;
          this.cutSwapAtPerf = performance.now();
          this.pendingParkStandby = true;
        }

        this.currentClipId = clip.id;
        this.currentClipRef = clip;
        this.prerollingClipId = null;
        this.preloadedTargetClipId = null;
        this.preparedSourceKey = null;
        this.visualDirty = true;
      }
    } else {
      if (this.ensureSlotMedia(this.activeSlot, clip.mediaId)) this.pendingActiveSeek = clip.id;
    }

    // Prepare the next entry as soon as this decoder has a frame. A fixed 300ms
    // settle delay left short clips with almost no time to load their successor.
    const curVidForSettle = this.getActiveVideo();
    // Both slots belong to the transition until its window ends. Loading the
    // next jump here would replace its outgoing frame halfway through the blend.
    if (!this.previewTimeline.findTransition(this.currentTime)) {
      if (
        forceSeek ||
        (!switchedClip &&
          curVidForSettle.readyState >= 2 &&
          !curVidForSettle.seeking)
      ) {
        this.preloadNextClip(index, clip.id);
      }
      this.maybePrerollNextClip(index);
    }
    const video = this.getActiveVideo();
    if (switchedClip) {
      this.lastObservedVideoCt = video.currentTime;
      this.lastVideoAdvancePerf = performance.now();
      this.lastCutAt = performance.now();
      this.lastCutSourceTime = video.currentTime;
      this.lastCut = {
        from: previousClipId, to: clip.id,
        route: wasSeamlessContiguous ? 'continuous' : wasPrerolledHit ? 'prepared' : 'cold',
        readyState: video.readyState,
        sourceErrorMs: (video.currentTime - sourceTime) * 1000,
        seekAtCut: false, firstReadyMs: null, firstAdvanceMs: null,
      };
      this.publishCutDiagnostics();
    }
    if (forceSeek || (switchedClip && !wasSeamlessContiguous)) this.pendingActiveSeek = clip.id;
    const pose = computeClipAnimationPose(clip, localTime);
    const shouldMute = this.project.globalMuted || clip.muted || clip.volume <= 0.001;
    const targetVol = Math.max(0, Math.min(2, clip.volume * pose.audioGain));

    // Only start/sync curved WAV <audio> once active <video> is ready & not mid-seek; normal-speed clips use native <video> audio!
    const videoReadyForAudio = forceSeek || (video.readyState >= 2 && !video.seeking);
    const drivenByVarispeed = videoReadyForAudio
      ? this.syncLiveVarispeedAudio(
          clip,
          localTime,
          targetVol,
          shouldMute,
          forceSeek || switchedClip,
          video,
        )
      : false;
    if (!videoReadyForAudio) {
      this.stopLiveVarispeedAudio();
    }
    const drivenByWebAudio = drivenByVarispeed;

    // Reversed clips cannot use negative playbackRate in HTML5; step smoothly via seeking while Web Audio plays reversed audio!
    if (clip.reversed) {
      this.pendingActiveSeek = null;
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
    const muteVideoEl =
      shouldMute || drivenByWebAudio || (!forceSeek && this.autoplayMutedFallback);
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
    // A late animation frame carries up to 100ms past the cut. Seeking that
    // small overshoot discards the already decoded entry and stalls both the
    // video clock and music. Keep the entry and settle its phase below instead.
    // Explicit seeks, ramps and unprepared/relinked sources still seek exactly.
    if (switchedClip && wasPrerolledHit && !forceSeek && !clip.speedRamp?.enabled &&
      !drivenByWebAudio && video.readyState >= 2 && !video.seeking &&
      Math.abs(video.currentTime - sourceTime) <= 0.1 * targetRate + 0.035) {
      this.pendingActiveSeek = null;
    }
    const pendingEntry = this.pendingActiveSeek === clip.id;
    const effectiveSeekTol = pendingEntry ? 0.035 : 0.18;
    const nowPerf = performance.now();
    const allowDriftSeek =
      Boolean(clip.speedRamp?.enabled) && nowPerf - this.lastDriftSeekPerf >= 350;
    let didSeekOnCut = false;
    if (
      !wasSeamlessContiguous &&
      video.readyState >= 1 &&
      !video.seeking &&
      (pendingEntry ||
        (allowDriftSeek && Math.abs(video.currentTime - sourceTime) > effectiveSeekTol))
    ) {
      if (Math.abs(video.currentTime - sourceTime) > effectiveSeekTol) {
        didSeekOnCut = true;
        this.lastDriftSeekPerf = nowPerf;
        try {
          video.currentTime = clampSafeSourceSeekTime(sourceTime, clip.sourceDuration);
          this.pendingActiveSeek = null;
          if (this.lastCut?.to === clip.id) {
            this.lastCut.seekAtCut = true;
            this.lastCutSourceTime = video.currentTime;
            this.publishCutDiagnostics();
          }
        } catch {
          // Preserve the entry request so a later metadata/frame event can retry.
        }
      } else {
        this.pendingActiveSeek = null;
      }
    }

    if (forceSeek || didSeekOnCut || drivenByWebAudio) {
      this.cutClockOffsetSec = 0;
    } else if (switchedClip && !wasSeamlessContiguous && video.readyState >= 2 && !video.seeking) {
      this.cutClockOffsetSec = sourceTime - video.currentTime;
    }

    this.recordCutProgress(video);

    if (video.paused && this.externalContextWaitAt === null) {
      this.safePlayVideo(this.activeSlot, video, !forceSeek);
    }
    if (this.activeSlot === 'A') this.unlockedSlotA = true;
    else this.unlockedSlotB = true;
  }

  private syncOverlayVideosPlayback(forceSeek: boolean) {
    if (!this.project) return;
    const activeMainVideo = this.getActiveVideo();
    const mainAudioActiveOnApple =
      IS_APPLE_MOBILE && !activeMainVideo.paused && !activeMainVideo.muted;
    const clips = this.syncOverlayVideoElements();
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

      const rawSourceTime = clip.trimStart + Math.max(0, this.currentTime - clip.timelineStart);
      const safeMaxOv =
        clip.sourceDuration > 0.08
          ? Math.max(clip.trimStart, Math.min(clip.trimEnd, clip.sourceDuration - 0.02))
          : clip.trimEnd;
      const sourceTime = Math.min(safeMaxOv, rawSourceTime);
      const shouldMute =
        mainAudioActiveOnApple ||
        this.project.globalMuted ||
        clip.muted ||
        clip.volume <= 0.001;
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
    if (this.audioPreparationSuspended) return;
    if (forceSeek || performance.now() - this.lastExternalPrewarmPerf >= 500) this.prewarmExternalAudioBuffers(this.project);
    const clips: AudioTrackClip[] = this.isPlaying ? this.audioTimelineIndex.activeAt(this.currentTime) : [];
    const timelineAdvanced = !Number.isFinite(this.lastExternalTimelineTime) || this.currentTime > this.lastExternalTimelineTime + 0.001;
    this.lastExternalTimelineTime = this.currentTime;
    const activeIds = new Set(clips.map((clip) => clip.id));
    const retainedIds = new Set(this.audioTimelineIndex.preloadAt(this.currentTime).map((clip) => clip.id));
    for (const id of this.externalAudioVoices.keys()) if (!activeIds.has(id)) this.stopExternalAudioVoice(id);
    for (const [id, entry] of this.audioElements) {
      if (!activeIds.has(id)) {
        entry.playRequest = null;
        entry.playPending = false;
        entry.needsSeek = true;
        if (!entry.el.paused) entry.el.pause();
        // Keep the next two nearby streams, including their user-gesture
        // authorization and MediaElementSource. Recreating them loses both.
        if (retainedIds.has(id)) continue;
        this.streamingAudioNodes.get(id)?.source.disconnect();
        this.streamingAudioNodes.get(id)?.gain.disconnect();
        this.streamingAudioNodes.delete(id);
        entry.el.removeAttribute('src');
        entry.el.load();
        entry.el.remove();
        this.audioElements.delete(id);
      }
    }
    if (clips.length === 0) {
      this.stopAllExternalAudioVoices();
      this.lastExternalClock = -1;
      this.externalContextWaitAt = null;
      this.externalCtxRequest = null;
      return;
    }

    // Recover the audio device BEFORE waiting for video. On WebKit both clocks
    // can stop together; waiting for video first prevents audio from ever resuming.
    this.ensureExternalAudioContext();
    if (this.externalAudioCtx && !this.resumeExternalAudioContext()) {
      this.holdExternalAudio();
      this.updateExternalAudioDomDiagnostics('waiting-context', 0, 0);
      this.externalContextWaitAt ??= performance.now();
      if (performance.now() - this.externalContextWaitAt > 6000) {
        this.externalAudioNeedsReset = true;
        this.failPlayback(new DOMException('Audio context did not resume', 'AudioTimeoutError'));
      }
      return;
    }

    const mainHit = this.previewTimeline && this.currentTime < this.previewTimeline.duration
      ? this.previewTimeline.findClip(this.currentTime) : null;
    const main = this.videoA && this.getActiveVideo();
    const videoIsMaster = mainHit && !mainHit.clip.isFreezeFrame && !mainHit.clip.reversed &&
      !mainHit.clip.speedRamp?.enabled && this.activeVarispeedClipId !== mainHit.clip.id;
    const waitingForVideo = videoIsMaster && main && (
      main.readyState < 2 || main.seeking || main.paused ||
      performance.now() - this.lastTimelineAdvanceAt > 500
    );
    if (waitingForVideo) {
      this.holdExternalAudio();
      this.updateExternalAudioDomDiagnostics('waiting-video', 0, 0);
      return;
    }
    // Sampling two native clocks between their updates is not evidence of drift.
    const correctDrift = timelineAdvanced && (!this.externalAudioCtx || this.externalClockAdvanced);
    let activeWebAudioVoices = 0;
    let activeFallbackVoices = 0;
    let sampleGain = 0;

    for (const clip of clips) {
      const dur = getAudioClipDuration(clip);
      const end = clip.timelineStart + dur;
      const isInRange =
        this.isPlaying &&
        this.currentTime >= clip.timelineStart - 0.02 &&
        this.currentTime < end - 0.01;

      if (!isInRange) {
        this.stopExternalAudioVoice(clip.id);
        const fb = this.audioElements.get(clip.id);
        if (fb && !fb.el.paused) fb.el.pause();
        continue;
      }

      const local = Math.max(0, this.currentTime - clip.timelineStart);
      const sourceTime = clip.trimStart + local;
      const duckEnv = this.duckingGainCache.get(clip.id) ?? null;
      const targetGain = computeExternalAudioGain(
        clip,
        this.currentTime,
        this.project.globalMuted,
        duckEnv,
      );
      if (activeWebAudioVoices === 0 && activeFallbackVoices === 0) {
        sampleGain = targetGain;
      }

      const decodedState = this.decodedExternalAudioCache.get(clip.mediaId);

      // Path A: Decoded AudioBuffer available -> sample-accurate Web Audio mixing (never steals iOS AVPlayer audio focus!)
      if (decodedState) {
        const fb = this.audioElements.get(clip.id);
        if (fb && !fb.el.paused) fb.el.pause();

        const ctx = this.ensureExternalAudioContext();
        if (!ctx) continue;

        const voice = this.externalAudioVoices.get(clip.id);
        const voicePos = voice
          ? voice.startedAtSourceOffset + Math.max(0, ctx.currentTime - voice.startedAtCtxTime)
          : Number.NaN;
        const needRestart = shouldRestartExternalAudioVoice(
          voicePos,
          sourceTime,
          forceSeek,
          voice ? voice.ended : true,
          voice ? voice.mediaId !== clip.mediaId : true,
          correctDrift ? 0.16 : Number.POSITIVE_INFINITY,
        );

        if (needRestart || !voice) {
          this.stopExternalAudioVoice(clip.id);
          const safeOffset = Math.max(
            0,
            Math.min(Math.max(0, decodedState.duration - 0.02), sourceTime),
          );
          const remainingClip = Math.max(0.02, end - this.currentTime + 0.04);
          const remainingBuf = Math.max(0.02, decodedState.duration - safeOffset);
          const playDur = Math.min(remainingClip, remainingBuf);

          let source: AudioBufferSourceNode | null = null;
          let gainNode: GainNode | null = null;
          try {
            source = ctx.createBufferSource();
            source.buffer = decodedState;
            gainNode = ctx.createGain();
            gainNode.gain.setValueAtTime(targetGain, ctx.currentTime);
            source.connect(gainNode);
            gainNode.connect(ctx.destination);
            const newVoice: ExternalAudioVoice = {
              mediaId: clip.mediaId,
              source,
              gainNode,
              startedAtCtxTime: ctx.currentTime,
              startedAtSourceOffset: safeOffset,
              lastTargetGain: targetGain,
              ended: false,
            };
            source.onended = () => {
              newVoice.ended = true;
            };
            source.start(0, safeOffset, playDur);
            this.externalAudioVoices.set(clip.id, newVoice);
            activeWebAudioVoices++;
            sampleGain = targetGain;
          } catch (error) {
            source?.disconnect();
            gainNode?.disconnect();
            this.failPlayback(error);
            return;
          }
        } else {
          if (Math.abs(voice.lastTargetGain - targetGain) > 0.002) {
            try {
              voice.gainNode.gain.setTargetAtTime(targetGain, ctx.currentTime, 0.015);
              voice.lastTargetGain = targetGain;
            } catch (error) {
              this.failPlayback(error);
              return;
            }
          }
          activeWebAudioVoices++;
          sampleGain = targetGain;
        }
        continue;
      }

      // Missing media has no playback source. Preparation never waits on decode.
      if (decodedState === undefined) {
        continue;
      }

      // Long audio streams through Web Audio without allocating an entire PCM song.
      const asset = this.mediaMap[clip.mediaId];
      if (!asset) continue;
      const entry = this.getOrCreateFallbackAudioEntry(clip, asset.objectUrl);
      const el = entry.el;
      const streaming = this.ensureStreamingAudioNodes(clip.id, el);
      if (IS_APPLE_MOBILE && !streaming) {
        this.failPlayback(new Error('Não foi possível preparar a mixagem de áudio.'));
        return;
      }
      this.stageStreamingAudio(entry, clip, forceSeek, correctDrift);
      // A held stream may have advanced silently. Keep it silent until its
      // corrective seek finishes, then restore volume/fades on the next frame.
      const audibleGain = el.seeking || entry.needsSeek ? 0 : targetGain;
      const shouldMute = audibleGain <= 0.001;
      if (streaming) {
        el.muted = false;
        el.volume = 1;
        if (!Number.isFinite(streaming.lastGain) || Math.abs(streaming.lastGain - audibleGain) > 0.002) {
          streaming.gain.gain.setTargetAtTime(audibleGain, this.externalAudioCtx!.currentTime, 0.015);
          streaming.lastGain = audibleGain;
        }
      } else {
        if (el.muted !== shouldMute) el.muted = shouldMute;
      }
      if (!streaming && !shouldMute) {
        const targetVol = Math.max(0, Math.min(1, audibleGain));
        if (Math.abs(el.volume - targetVol) > 0.008) {
          el.volume = targetVol;
        }
      }

      this.playStreamingAudio(clip.id, entry);
      activeFallbackVoices++;
      sampleGain = Math.min(1, audibleGain);
    }

    const mode =
      activeWebAudioVoices > 0
        ? 'webaudio'
        : activeFallbackVoices > 0
          ? 'htmlaudio'
          : 'idle';
    this.updateExternalAudioDomDiagnostics(
      mode,
      activeWebAudioVoices + activeFallbackVoices,
      sampleGain,
    );
  }

  private playStreamingAudio(clipId: string, entry: StreamingAudioEntry) {
    const el = entry.el;
    const nowPerf = performance.now();
    if (!el.paused || (entry.playPending && nowPerf - entry.playPendingAt < 350)) return;
    entry.playPending = true;
    entry.playPendingAt = nowPerf;
    const request = {};
    entry.playRequest = request;
    const isCurrent = () => this.isPlaying && this.audioElements.get(clipId) === entry && entry.playRequest === request;
    const p = el.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        if (!isCurrent()) return;
        entry.playPending = false;
        entry.playPendingAt = 0;
      }).catch((error) => {
        if (!isCurrent()) return;
        entry.playPending = false;
        entry.playPendingAt = 0;
        if (error?.name !== 'AbortError') this.failPlayback(error);
      });
    } else {
      entry.playPending = false;
      entry.playPendingAt = 0;
    }
  }

  private holdExternalAudio() {
    for (const id of this.externalAudioVoices.keys()) this.stopExternalAudioVoice(id);
    for (const [id, entry] of this.audioElements) {
      entry.playRequest = null;
      entry.playPending = false;
      entry.playPendingAt = 0;
      entry.needsSeek = true;
      const nodes = this.streamingAudioNodes.get(id);
      if (nodes && this.externalAudioCtx) {
        // Silence while waiting without tearing down the native audio stream.
        // Reposition once when the master clock resumes.
        if (nodes.lastGain !== 0) {
          nodes.gain.gain.setValueAtTime(0, this.externalAudioCtx.currentTime);
          nodes.lastGain = 0;
        }
      } else if (!entry.el.paused) entry.el.pause();
    }
  }

  private tick = (now: number) => {
    this.rafId = null;
    try { this.advancePlayback(now); } catch (error) { this.failPlayback(error); }
    if (this.isPlaying) this.rafId = requestAnimationFrame(this.tick);
  };

  private advancePlayback(now: number) {
    if (!this.isPlaying || !this.project) return;
    // The first RAF after play has an arbitrary phase relative to the gesture;
    // calibrate display cadence only from consecutive RAF timestamps.
    this.lastFrameGapMs = this.lastRafNow === null ? 0 : Math.max(0, now - this.lastRafNow);
    this.lastRafNow = now;
    const dt = Math.min(0.1, Math.max(0, (now - this.lastPerfNow) / 1000));
    this.lastPerfNow = now;

    const total = this.cachedProjectDuration;
    if (total <= 0) {
      this.pause();
      return;
    }

    const hit = this.currentTime < this.previewTimeline.duration
      ? this.previewTimeline.findClip(this.currentTime) : null;
    const video = this.getActiveVideo();

    if (hit && this.activeVarispeedClipId === hit.clip.id) {
      const clipDur = getClipDuration(hit.clip);
      const clipEnd = hit.clip.timelineStart + clipDur;
      const va = this.varispeedAudioEl;
      if (va.ended || (va.readyState >= 2 && va.currentTime >= clipDur - 0.01)) {
        this.currentTime = clipEnd + 0.001;
      } else if (!va.paused && !va.seeking && va.readyState >= 2) {
        // Lock timeline clock strictly to native <audio> playback of the curved WAV buffer!
        this.currentTime = Math.max(
          hit.clip.timelineStart,
          Math.min(clipEnd + 0.05, hit.clip.timelineStart + va.currentTime),
        );
      } else {
        this.currentTime += dt;
      }
    } else if (
      hit &&
      !hit.clip.reversed &&
      !hit.clip.isFreezeFrame &&
      !hit.clip.speedRamp?.enabled &&
      this.currentClipId === hit.clip.id
    ) {
      const clipEnd = hit.clip.timelineStart + getClipDuration(hit.clip);
      if (video.ended || (video.readyState >= 2 && !video.seeking && video.currentTime >= hit.clip.trimEnd - 0.0001)) {
        // Preserve the elapsed fraction of a RAF across an internal cut.
        this.cutClockOffsetSec = 0;
        this.currentTime = timeAtForwardCut(clipEnd, video.currentTime, hit.clip.trimEnd, hit.clip.speed);
      } else if (!video.paused && !video.seeking && video.readyState >= 2) {
        const sourceAdvance = Math.max(0, video.currentTime - this.lastObservedVideoCt);
        // Detect if AVPlayer stalled after pause/resume or cut and gently nudge playback!
        if (Math.abs(video.currentTime - this.lastObservedVideoCt) > 0.001) {
          this.lastObservedVideoCt = video.currentTime;
          this.lastVideoAdvancePerf = now;
        } else if (this.externalContextWaitAt === null && now - this.lastVideoAdvancePerf > 900) {
          this.lastVideoAdvancePerf = now;
          video.pause();
          this.safePlayVideo(this.activeSlot, video, false);
        }
        // Master A/V Clock Lock with smooth decay of any tiny pre-roll phase delta (no playhead stall at cuts!)
        this.cutClockOffsetSec = settleCutClockOffset(this.cutClockOffsetSec, sourceAdvance);
        const adjustedVideoTime = video.currentTime + this.cutClockOffsetSec;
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
      }
      // Await actual media progress while paused/buffering. Advancing before
      // play() starts created another catch-up pause when the video took over.
    } else {
      this.currentTime += dt;
    }

    if (this.currentTime > this.lastTimelineTime + 0.001) {
      this.lastTimelineTime = this.currentTime;
      this.lastTimelineAdvanceAt = now;
      this.playbackRecoveryAttempted = false;
      this.setPlaybackStatus('playing');
    } else if (now - this.lastTimelineAdvanceAt > 400) {
      this.setPlaybackStatus('buffering', 'Carregando trecho…');
      if (this.externalContextWaitAt === null && now - this.lastTimelineAdvanceAt > 6000) {
        this.failPlayback(new DOMException('Playback clock did not advance', 'VideoTimeoutError'));
        return;
      }
      if (this.externalContextWaitAt === null && !this.playbackRecoveryAttempted && hit &&
        !hit.clip.isFreezeFrame && now - this.lastTimelineAdvanceAt > 2000) {
        this.playbackRecoveryAttempted = true;
        this.invalidatePlayRequest(this.activeSlot);
        this.pendingActiveSeek = hit.clip.id;
        video.load();
      }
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

  }

  public renderCurrentFrame() {
    this.renderAtTime(this.currentTime, false);
  }

  public getLastCutDiagnostics(): PlaybackCutSample | null {
    return this.lastCut ? { ...this.lastCut } : null;
  }

  private publishCutDiagnostics() {
    if (this.webglCanvas && this.lastCut) {
      this.webglCanvas.dataset.playbackCut = JSON.stringify(this.lastCut);
    }
  }

  private recordCutProgress(video: HTMLVideoElement) {
    const cut = this.lastCut;
    if (!cut || cut.to !== this.currentClipId || video.readyState < 2 || video.seeking) return;
    let changed = false;
    if (cut.firstReadyMs === null) {
      cut.firstReadyMs = Math.max(0, performance.now() - this.lastCutAt);
      changed = true;
    }
    if (cut.firstAdvanceMs === null && !video.paused && video.currentTime > this.lastCutSourceTime + 0.001) {
      cut.firstAdvanceMs = Math.max(0, performance.now() - this.lastCutAt);
      changed = true;
    }
    if (changed) this.publishCutDiagnostics();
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

    const { adjustments, effectPreset, effectPresets, mask } = this.previewAdjustmentCache.get(
      clip,
      this.project,
      timeSec,
    );
    const pose = computeClipAnimationPose(clip, localTime);
    const keyframe =
      this.bypassKeyframeTransform && !this.isPlaying
        ? { zoom: 1, panX: 0, panY: 0, rotationDeg: 0 }
        : evaluateClipKeyframes(clip.keyframes, localTime);
    const bgImg =
      this.project.canvasBackground?.mode === 'image'
        ? this.getImageForMedia(this.project.canvasBackground.imageMediaId)
        : null;

    return {
      source,
      sourceFrameId: videoEl && !clip.isFreezeFrame ? this.getSourceFrameId(videoEl) : 0,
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
    const active = this.previewOverlays.activeAt(timeSec);
    const result: RenderOverlayParams[] = [];

    for (const { clip } of active) {
      if (clip.kind === 'image') {
        const img = this.getImageForMedia(clip.mediaId);
        if (!img) continue;
        result.push({
          source: img,
          sourceFrameId: 0,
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
        const entry = this.overlayVideos.get(clip.id);
        const v = entry?.el;
        if (!v || v.readyState < 2 || v.videoWidth === 0) continue;
        result.push({
          source: v,
          sourceFrameId: this.getSourceFrameId(v),
          sourceWidth: v.videoWidth,
          sourceHeight: v.videoHeight,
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
    return result;
  }

  private renderSceneAt(timeSec: number) {
    if (!this.renderer || !this.project || this.previewSuspended) return;
    if (!this.isPlaying) this.syncPausedOverlays(timeSec);
    else this.syncOverlayVideoElements(timeSec);
    const renderStartedAt = performance.now();
    // Skip before layer collection, grade merging or decoder uploads. This also
    // covers transitions; audio and timeline synchronization still run each tick.
    if (this.isPlaying && this.renderMode === 'webgl' && !this.visualDirty &&
      !this.renderer.shouldRenderPreview(renderStartedAt)) {
      this.renderTextOverlayAt(timeSec);
      return;
    }
    const overlays = this.collectActiveOverlayParams(timeSec);

    // Check active GPU transition between clips
    const tr = this.previewTimeline.findTransition(timeSec);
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
        tr.outgoingClip, tr.outgoingLocalTime, timeSec, vidA,
      );
      const paramsB = this.buildRenderParamsForClip(
        tr.incomingClip, tr.incomingLocalTime, timeSec, vidB,
      );

      // After a live cut, keep the last outgoing frame already on the GPU.
      // Rewinding its native decoder to trimEnd here competes with the incoming
      // decoder just as it starts. Paused/explicit seeks still use exact times.
      let heldOutgoing = false;
      const held = this.transitionOutgoingFrame;
      if (this.isPlaying && !activeIsOutgoing && paramsA && held &&
        held.outgoing === tr.outgoingClip && held.incoming === tr.incomingClip &&
        held.source === paramsA.source && held.sourceUrl === this.mediaMap[tr.outgoingClip.mediaId]?.objectUrl) {
        const candidate = { ...paramsA, sourceFrameId: held.frameId, holdSourceFrame: true };
        if (this.renderer.hasTransitionSourceFrame(0, candidate)) {
          Object.assign(paramsA, candidate);
          heldOutgoing = true;
        }
      }

      // Incoming preroll stays at the entry. A cold transition or paused scrub
      // without a cached outgoing frame falls back to the exact partner time.
      const partnerClip = activeIsOutgoing ? tr.incomingClip : tr.outgoingClip;
      const partnerTime = activeIsOutgoing ? tr.incomingSourceTime : tr.outgoingSourceTime;
      if (!partnerClip.isFreezeFrame) {
        if (!standbyVideo.paused) standbyVideo.pause();
        standbyVideo.muted = true;
        const target = clampSafeSourceSeekTime(partnerTime, partnerClip.sourceDuration);
        if (!heldOutgoing && standbyVideo.readyState >= 1 && !standbyVideo.seeking &&
          Math.abs(standbyVideo.currentTime - target) > 0.015) {
          try {
            standbyVideo.currentTime = target;
          } catch {
            // Retry when the media element has loaded its metadata.
          }
        }
      }

      const outgoingReady = tr.outgoingClip.isFreezeFrame || heldOutgoing || !vidA.seeking;
      const incomingReady = tr.incomingClip.isFreezeFrame || !vidB.seeking;
      if (paramsA && paramsB && outgoingReady && incomingReady) {
        this.renderer.renderTransitionFrame(
          paramsA,
          paramsB,
          tr.transition.type,
          tr.progress,
          overlays,
        );
        if (this.isPlaying && activeIsOutgoing && !vidA.seeking && paramsA.sourceFrameId !== undefined) {
          this.transitionOutgoingFrame = {
            outgoing: tr.outgoingClip, incoming: tr.incomingClip, source: paramsA.source,
            sourceUrl: this.mediaMap[tr.outgoingClip.mediaId]?.objectUrl, frameId: paramsA.sourceFrameId,
          };
        }
        const finishedAt = performance.now();
        this.renderer.recordPreviewTiming(finishedAt - renderStartedAt, this.lastFrameGapMs, finishedAt);
        this.setRenderMode('webgl');
        this.visualDirty = false;
        this.renderTextOverlayAt(timeSec);
        return;
      }
    } else if (this.transitionOutgoingFrame) {
      this.clearTransitionFrame();
    }

    const hit = this.previewTimeline.findClip(timeSec);
    if (!hit) {
      // Never flash black on inter-clip boundaries or tiny floating-point tail overshoot
      if (
        this.project.clips.length > 0 &&
        timeSec <= this.previewTimeline.duration + 0.05
      ) {
        this.renderTextOverlayAt(timeSec);
        return;
      }
      this.setRenderMode('webgl');
      this.renderer.clearBlack();
      this.renderTextOverlayAt(timeSec);
      this.visualDirty = false;
      return;
    }

    const activeVideo = this.getActiveVideo();
    const standbyVideo = this.getStandbyVideo();
    const effective = this.previewAdjustmentCache.get(
      hit.clip,
      this.project,
      timeSec,
    );
    const { adjustments, effectPreset, effectPresets, mask } = effective;
    const pose = computeClipAnimationPose(hit.clip, hit.localTime);

    // Native video is used only when it can reproduce the complete scene.
    const canHardware =
      this.videoStageEl !== null &&
      canUseDirectHardwareVideo({
        clip: hit.clip,
        project: this.project,
        adjustments,
        effectPreset,
        effectPresets,
        mask,
        pose,
        hasActiveTransition: tr !== null,
        hasActiveOverlays: overlays.length > 0,
        bypassAdjustments: this.bypassAdjustments,
        isPlaying: this.isPlaying,
        turboMode: this.turboMode,
      });
    const activeReady =
      activeVideo.readyState >= 2 && activeVideo.videoWidth > 0 && !activeVideo.seeking;

    if (canHardware && (activeReady || this.renderMode === 'hardware')) {
      if (!activeReady) {
        // Incoming cut frame is still warming up/seeking: NEVER switch from WebGL prematurely or flash black!
        // Keep the previous crisp frame visible behind it until activeVideo has a decoded frame ready.
        this.renderTextOverlayAt(timeSec);
        return;
      }
      const kf =
        this.bypassKeyframeTransform && !this.isPlaying
          ? { zoom: 1, panX: 0, panY: 0, rotationDeg: 0 }
          : evaluateClipKeyframes(hit.clip.keyframes, hit.localTime);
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
      // Native scenes are ungraded (or explicitly bypassed for comparison).
      const cssFilter = buildDirectHardwareCssFilter(
        adjustments,
        this.bypassAdjustments,
        pose.blur,
        activePresetList,
        { lightMode: false },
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

      // During a fresh live slot cut, keep the outgoing slot visible right behind incoming zIndex=2 for ~45ms
      // (while opacity === 1) so CoreAnimation never exposes a blank frame while swapping layers!
      const holdStandbyBehind =
        this.isPlaying &&
        this.pendingParkStandby &&
        pose.opacity >= 0.99 &&
        standbyVideo.readyState >= 2 &&
        standbyVideo.videoWidth > 0 &&
        performance.now() - this.cutSwapAtPerf < 45;

      const styleSig = `${this.activeSlot}|${holdStandbyBehind ? 1 : 0}|${fit}|${pose.opacity.toFixed(3)}|${txPct.toFixed(2)}|${tyPct.toFixed(2)}|${totalRotDeg.toFixed(2)}|${scaleX.toFixed(3)}|${scaleY.toFixed(3)}|${cssFilter}|${clipPathCss}|${colOv.background}:${colOv.opacity.toFixed(2)}|${effOv.opacity}:${effOv.maskImage}:${fxTick}|${activePresetList.join(',')}|${vigOv.background}:${vigOv.opacity}|${pose.flashAlpha.toFixed(2)}`;
      if (styleSig !== this.lastDirectStyleSig) {
        this.lastDirectStyleSig = styleSig;
        if (holdStandbyBehind) {
          standbyVideo.style.zIndex = '1';
          standbyVideo.style.opacity = '1';
        } else {
          this.pendingParkStandby = false;
          this.parkVideoElement(standbyVideo);
        }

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

      if (!this.isPlaying) {
        const params = this.buildRenderParamsForClip(hit.clip, hit.localTime, timeSec, activeVideo);
        if (params) this.renderer.preparePausedSource(params);
      }
      // Reveal hardware layer ONLY AFTER styles & decoded texture on activeVideo are applied!
      this.setRenderMode('hardware');
      this.visualDirty = false;
      this.renderTextOverlayAt(timeSec);
      return;
    }

    // ---- WEBGL2 SHADER PATH (HSL, Curves, Color Wheels, Lightroom Masks, Effects, Blur BG, Overlays) ----
    // Smart frame deduplication during live playback:
    // If no time-varying animation/keyframe/effect/overlay is active and the video decoder has NOT produced
    // a new frame since the previous rAF (e.g. 30fps video on a 60Hz/120Hz display), skip redundant GPU upload!
    const activeEffectList =
      effectPresets && effectPresets.length > 0 ? effectPresets : [effectPreset];
    const hasAnimatedVisual =
      overlays.length > 0 ||
      (hit.clip.keyframes && hit.clip.keyframes.length > 1) ||
      hit.clip.animation.inType !== 'none' ||
      hit.clip.animation.outType !== 'none' ||
      adjustments.grain > 0 ||
      activeEffectList.includes('retro-vhs') ||
      activeEffectList.includes('rgb-glitch') ||
      activeEffectList.includes('noir-grain');

    const frameToken = `${hit.clip.id}:${this.activeSlot}:${hit.clip.isFreezeFrame ? 0 : this.getSourceFrameId(activeVideo)}`;
    if (
      this.renderMode === 'webgl' &&
      this.isPlaying &&
      !this.visualDirty &&
      !hasAnimatedVisual
    ) {
      if (frameToken === this.lastRenderedSig && effective === this.lastRenderedEffective) {
        this.renderTextOverlayAt(timeSec);
        return;
      }
      this.lastRenderedSig = frameToken;
    } else {
      this.lastRenderedSig = frameToken;
    }
    this.lastRenderedEffective = effective;

    // Build & draw new WebGL frame BEFORE hiding hardware `<video>` so mode switches are strictly glitch/black-free!
    if (this.isPlaying && !hit.clip.isFreezeFrame && activeVideo.seeking) {
      this.renderTextOverlayAt(timeSec);
      return;
    }

    const params = this.buildRenderParamsForClip(
      hit.clip,
      hit.localTime,
      timeSec,
      activeVideo,
    );
    if (!params) {
      this.renderTextOverlayAt(timeSec);
      return;
    }

    this.renderer.renderFrame(params, overlays);
    const finishedAt = performance.now();
    this.renderer.recordPreviewTiming(finishedAt - renderStartedAt, this.lastFrameGapMs, finishedAt);
    this.setRenderMode('webgl');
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
    this.previewSuspended = true;
    this.resetAudioPreparation(true);
    this.pause();
    this.stopLiveVarispeedAudio();
    this.decodedClipRangeCache.clear();
    this.decodingClipRangePending.clear();
    this.clearVarispeedWavCache();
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
    this.preparedSourceKey = null;
    this.preloadedTargetClipId = null;
    this.prerollingClipId = null;
    for (const entry of this.overlayVideos.values()) {
      this.releaseOverlayVideo(entry);
    }
    this.overlayVideos.clear();
  }

  /**
   * Restores live preview decoders after ExportModal closes.
   */
  public resumeFromExport() {
    this.previewSuspended = false;
    this.audioPreparationSuspended = false;
    if (this.project) {
      this.syncAudioPoolElements(this.project);
      this.refreshDuckingEnvelopesIfNeeded(this.project);
      this.prewarmVarispeedAudioIfNeeded(this.project);
    }
    this.visualDirty = true;
    this.lastDirectStyleSig = '';
    if (this.project) {
      this.syncOverlayVideoElements();
      this.renderAtTime(this.currentTime, true);
    }
  }

  public dispose() {
    document.removeEventListener?.('visibilitychange', this.onVisibilityChange);
    window.removeEventListener?.('pagehide', this.onPageHide);
    backgroundMediaWork.setBusy(this, false);
    this.statusListeners.clear();
    this.audioPreparationListeners.clear();
    this.cancelPausedSeek();
    this.invalidatePlayRequest('A');
    this.invalidatePlayRequest('B');
    this.previewSuspended = true;
    this.resetAudioPreparation(true);
    for (const [video, id] of this.videoFrameCallbacks) {
      video.cancelVideoFrameCallback?.(id);
    }
    this.videoFrameCallbacks.clear();
    this.previewAdjustmentCache.clear();
    this.pause();
    this.stopAllExternalAudioVoices();
    this.decodedExternalAudioCache.clear();
    if (this.externalAudioCtx) {
      this.externalAudioCtx.close().catch(() => {});
      this.externalAudioCtx = null;
    }
    this.stopLiveVarispeedAudio();
    this.clearVarispeedWavCache();
    if (this.silentUnlockWavUrl) {
      try {
        URL.revokeObjectURL(this.silentUnlockWavUrl);
      } catch {
        // ignore
      }
      this.silentUnlockWavUrl = null;
    }
    this.decodedClipRangeCache.clear();
    this.decodingClipRangePending.clear();
    this.mp4AudioTrackCache.clear();
    this.decodeOfflineCtx = null;
    this.varispeedAudioEl.remove();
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
      this.releaseOverlayVideo(entry);
    }
    this.audioElements.clear();
    this.overlayVideos.clear();
    this.imageCache.clear();
    this.domHost.remove();
    this.listeners.clear();
  }
}
