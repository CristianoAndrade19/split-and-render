import { throwIfAudioAborted, yieldAudioWork } from './audioTaskQueue';
import type { SpeedRampConfig, SpeedRampPoint } from '../../types/editor';
import { computeSpeedRampDuration } from '../math/speedRamp';

function sanitizeRampPoints(
  constantSpeed: number,
  ramp?: SpeedRampConfig,
): SpeedRampPoint[] {
  if (!ramp || !ramp.enabled || !ramp.points || ramp.points.length < 2) {
    const spd = Math.max(0.2, Math.min(5.0, constantSpeed || 1));
    return [
      { t: 0, speed: spd },
      { t: 1, speed: spd },
    ];
  }
  const sorted = [...ramp.points]
    .map((p) => ({
      t: Math.max(0, Math.min(1, p.t)),
      speed: Math.max(0.2, Math.min(5.0, p.speed || 1)),
    }))
    .sort((a, b) => a.t - b.t);
  sorted[0].t = 0;
  sorted[sorted.length - 1].t = 1;
  return sorted;
}

function segmentDuration(ds: number, v0: number, v1: number): number {
  if (ds <= 1e-6) return 0;
  if (Math.abs(v1 - v0) < 1e-4) return ds / v0;
  return (ds * Math.log(v1 / v0)) / (v1 - v0);
}

/**
 * 4-point Catmull-Rom cubic interpolation for clean varispeed audio resampling
 * (tape-style pitch shift: slow = deeper/grave, fast = higher/agudo, smooth glide on curves).
 */
function sampleCatmullRom(data: Float32Array, pos: number): number {
  const len = data.length;
  if (len === 0) return 0;
  if (pos <= 0) return data[0];
  if (pos >= len - 1) return data[len - 1];

  const i1 = Math.floor(pos);
  const f = pos - i1;
  const i0 = i1 > 0 ? i1 - 1 : 0;
  const i2 = i1 + 1 < len ? i1 + 1 : len - 1;
  const i3 = i1 + 2 < len ? i1 + 2 : len - 1;

  const y0 = data[i0];
  const y1 = data[i1];
  const y2 = data[i2];
  const y3 = data[i3];

  const f2 = f * f;
  const f3 = f2 * f;

  const sample =
    0.5 *
    (2 * y1 +
      (-y0 + y2) * f +
      (2 * y0 - 5 * y1 + 4 * y2 - y3) * f2 +
      (-y0 + 3 * y1 - 3 * y2 + y3) * f3);

  return Math.max(-1, Math.min(1, sample));
}

export interface VarispeedResampleParams {
  srcChannels: Float32Array[];
  srcSampleRate: number;
  outSampleRate: number;
  trimStart: number;
  trimEnd: number;
  speed: number;
  speedRamp?: SpeedRampConfig;
  reversed?: boolean;
}

/**
 * Pure sample-accurate varispeed audio resampler.
 * Produces true pitch shifting proportional to instantaneous speed:
 * - Constant speed (e.g. 0.5x = -1 octave / grave, 2.0x = +1 octave / agudo)
 * - Speed Ramp (continuous pitch curve glued sample-for-sample to the video speed curve)
 * - Reversed playback (including reversed + speed ramp simultaneously)
 */
export interface VarispeedResult {
  channels: Float32Array[];
  sampleRate: number;
  duration: number;
}

function* resamplePcmVarispeedSteps(params: VarispeedResampleParams): Generator<void, VarispeedResult, void> {
  const {
    srcChannels,
    srcSampleRate,
    outSampleRate,
    trimStart,
    trimEnd,
    speed,
    speedRamp,
    reversed = false,
  } = params;

  const numChannels = Math.max(1, srcChannels.length);
  const sourceSpan = Math.max(1e-6, trimEnd - trimStart);
  const outDuration = computeSpeedRampDuration(sourceSpan, speed, speedRamp);
  const totalOutSamples = Math.max(1, Math.round(outDuration * outSampleRate));

  const outChannels: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) {
    outChannels.push(new Float32Array(totalOutSamples));
  }

  const pts = sanitizeRampPoints(speed, speedRamp);
  const dt = 1 / outSampleRate;

  let outIdx = 0;
  let accTimeSec = 0;

  for (let seg = 0; seg < pts.length - 1 && outIdx < totalOutSamples; seg++) {
    const p0 = pts[seg];
    const p1 = pts[seg + 1];
    const s0 = p0.t * sourceSpan;
    const ds = (p1.t - p0.t) * sourceSpan;
    const segDur = segmentDuration(ds, p0.speed, p1.speed);
    if (segDur <= 1e-6 || ds <= 1e-6) continue;

    const isLastSeg = seg === pts.length - 2;
    const segEndIdx = isLastSeg
      ? totalOutSamples
      : Math.min(totalOutSamples, Math.round((accTimeSec + segDur) * outSampleRate));
    accTimeSec += segDur;

    const dv = p1.speed - p0.speed;
    // Exact recurrence for v(tau) = v0 * exp(tau * dv / ds) -> zero Math.exp() inside inner loop!
    const mult = Math.abs(dv) < 1e-4 ? 1 : Math.exp(dv / (ds * outSampleRate));

    let v = p0.speed;
    let sInSeg = 0;

    for (; outIdx < segEndIdx; outIdx++) {
      if (outIdx > 0 && (outIdx & 16383) === 0) yield;
      const clampedOffset = Math.max(0, Math.min(sourceSpan, s0 + sInSeg));
      const srcSec = reversed ? trimEnd - clampedOffset : trimStart + clampedOffset;
      const srcPos = srcSec * srcSampleRate;

      for (let ch = 0; ch < numChannels; ch++) {
        outChannels[ch][outIdx] = sampleCatmullRom(srcChannels[ch], srcPos);
      }

      const vNext = v * mult;
      sInSeg += 0.5 * (v + vNext) * dt;
      v = vNext;
    }
  }

  return {
    channels: outChannels,
    sampleRate: outSampleRate,
    duration: totalOutSamples / outSampleRate,
  };
}

export function resamplePcmVarispeed(params: VarispeedResampleParams): VarispeedResult {
  const work = resamplePcmVarispeedSteps(params);
  let step = work.next();
  while (!step.done) step = work.next();
  return step.value;
}

/** Main-thread fallback processes at most 16K samples before yielding to playback/input. */
export async function resamplePcmVarispeedCooperative(params: VarispeedResampleParams, signal?: AbortSignal): Promise<VarispeedResult> {
  throwIfAudioAborted(signal);
  const work = resamplePcmVarispeedSteps(params);
  let step = work.next();
  while (!step.done) {
    await yieldAudioWork(signal);
    step = work.next();
  }
  return step.value;
}

/**
 * Convenience wrapper returning an AudioBuffer ready to schedule on an OfflineAudioContext at playbackRate = 1.0.
 */
export function buildVarispeedAudioBuffer(
  ctx: OfflineAudioContext,
  srcBuffer: AudioBuffer,
  trimStart: number,
  trimEnd: number,
  speed: number,
  speedRamp?: SpeedRampConfig,
  reversed = false,
): AudioBuffer {
  const srcChannels: Float32Array[] = [];
  for (let ch = 0; ch < srcBuffer.numberOfChannels; ch++) {
    srcChannels.push(srcBuffer.getChannelData(ch));
  }

  const res = resamplePcmVarispeed({
    srcChannels,
    srcSampleRate: srcBuffer.sampleRate,
    outSampleRate: ctx.sampleRate,
    trimStart,
    trimEnd,
    speed,
    speedRamp,
    reversed,
  });

  const outBuf = ctx.createBuffer(res.channels.length, res.channels[0].length, ctx.sampleRate);
  for (let ch = 0; ch < res.channels.length; ch++) {
    outBuf.getChannelData(ch).set(res.channels[ch]);
  }
  return outBuf;
}

/**
 * Encodes multi-channel Float32 PCM buffers into a standard 16-bit little-endian WAV Blob
 * so native HTMLAudioElement can play sample-accurate speed curves on iOS Safari (even under mute switch).
 */
function* encodePcmToWavSteps(channels: Float32Array[], sampleRate: number): Generator<void, Blob, void> {
  const numChannels = Math.max(1, Math.min(2, channels.length));
  const numFrames = channels[0]?.length ?? 0;
  const sr = Math.max(8000, Math.round(sampleRate));
  const bytesPerSample = 2;
  const dataBytes = numFrames * numChannels * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) {
      view.setUint8(offset + i, s.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sr, true);
  view.setUint32(28, sr * numChannels * bytesPerSample, true);
  view.setUint16(32, numChannels * bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  let pos = 44;
  for (let i = 0; i < numFrames; i++) {
    if (i > 0 && (i & 16383) === 0) yield;
    for (let ch = 0; ch < numChannels; ch++) {
      const sample = channels[ch][i] ?? 0;
      const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
      const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      view.setInt16(pos, int16, true);
      pos += 2;
    }
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

export function encodePcmToWavBlob(channels: Float32Array[], sampleRate: number): Blob {
  const work = encodePcmToWavSteps(channels, sampleRate);
  let step = work.next();
  while (!step.done) step = work.next();
  return step.value;
}

export async function encodePcmToWavBlobCooperative(channels: Float32Array[], sampleRate: number, signal?: AbortSignal): Promise<Blob> {
  throwIfAudioAborted(signal);
  const work = encodePcmToWavSteps(channels, sampleRate);
  let step = work.next();
  while (!step.done) {
    await yieldAudioWork(signal);
    step = work.next();
  }
  return step.value;
}

/**
 * Generates a tiny silent WAV Blob (~2 KB) used to unlock the varispeed HTMLAudioElement inside user gesture.
 */
export function buildSilentWavBlob(durationSec = 0.05, sampleRate = 22050): Blob {
  const frames = Math.max(64, Math.round(durationSec * sampleRate));
  return encodePcmToWavBlob([new Float32Array(frames)], sampleRate);
}
