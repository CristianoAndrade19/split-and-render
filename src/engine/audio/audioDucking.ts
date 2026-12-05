import type { AudioTrackClip, MediaAsset, Project } from '../../types/editor';
import {
  evaluateVolumeKeyframes,
  getAudioClipDuration,
  getClipDuration,
  getTotalTimelineDuration,
} from '../math/timelineOps';

export interface SpeechEnvelope {
  fps: number; // samples per second (20 Hz)
  rms: Float32Array;
}

/**
 * Computes a smooth attack/release ducking gain envelope (0..1) from a timeline RMS speech signal.
 */
export function computeDuckingGainEnvelope(
  speech: SpeechEnvelope | null,
  reductionPct: number,
  threshold: number,
  attackSec: number,
  releaseSec: number,
): Float32Array | null {
  if (!speech || speech.rms.length === 0) return null;
  const n = speech.rms.length;
  const out = new Float32Array(n);
  const minGain = Math.max(0.05, Math.min(1, 1 - reductionPct / 100));
  const dt = 1 / speech.fps;
  const attackStep = dt / Math.max(0.02, attackSec);
  const releaseStep = dt / Math.max(0.05, releaseSec);

  // Hold speech active slightly (~120ms lookahead/hold) to avoid pumping between syllables
  const holdFrames = Math.max(1, Math.round(0.14 * speech.fps));
  let holdCounter = 0;
  let currentGain = 1;

  for (let i = 0; i < n; i++) {
    const isSpeaking = speech.rms[i] >= threshold;
    if (isSpeaking) {
      holdCounter = holdFrames;
    } else if (holdCounter > 0) {
      holdCounter--;
    }

    const targetGain = holdCounter > 0 ? minGain : 1;
    if (targetGain < currentGain) {
      currentGain = Math.max(targetGain, currentGain - attackStep * (1 - minGain));
    } else if (targetGain > currentGain) {
      currentGain = Math.min(targetGain, currentGain + releaseStep * (1 - minGain));
    }
    out[i] = currentGain;
  }

  return out;
}

/**
 * Evaluates full gain (0..2) for an AudioTrackClip at timeline timeSec, combining:
 * - clip base volume / volumeKeyframes
 * - fade-in / fade-out
 * - automatic speech ducking envelope (when enabled)
 */
export function evaluateAudioClipGainAtTime(
  clip: AudioTrackClip,
  timeSec: number,
  duckingEnvelope: Float32Array | null,
  envelopeFps = 20,
): number {
  if (clip.muted) return 0;
  const dur = getAudioClipDuration(clip);
  const local = Math.max(0, Math.min(dur, timeSec - clip.timelineStart));
  const rem = dur - local;

  let gain = evaluateVolumeKeyframes(clip.volume, clip.volumeKeyframes, local);

  if (clip.fadeIn > 0.02 && local < clip.fadeIn) {
    gain *= Math.max(0, Math.min(1, local / clip.fadeIn));
  }
  if (clip.fadeOut > 0.02 && rem < clip.fadeOut) {
    gain *= Math.max(0, Math.min(1, rem / clip.fadeOut));
  }

  if (clip.ducking?.enabled && duckingEnvelope && duckingEnvelope.length > 0) {
    const idx = Math.max(
      0,
      Math.min(duckingEnvelope.length - 1, Math.floor(timeSec * envelopeFps)),
    );
    gain *= duckingEnvelope[idx];
  }

  return Math.max(0, Math.min(2, gain));
}

/**
 * Analyzes the project's primary video clips' audio tracks to produce a 20 Hz speech RMS timeline envelope.
 */
export async function analyzeProjectVideoSpeechEnvelope(
  project: Project,
  mediaMap: Record<string, MediaAsset>,
): Promise<SpeechEnvelope | null> {
  const fps = 20;
  const totalDur = getTotalTimelineDuration(project.clips);
  if (totalDur <= 0 || project.globalMuted) return null;

  const totalFrames = Math.max(1, Math.ceil(totalDur * fps));
  const rms = new Float32Array(totalFrames);

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return { fps, rms };

  const ctx = new AudioCtx();
  const decodedCache = new Map<string, AudioBuffer | null>();

  try {
    for (const clip of project.clips) {
      if (clip.muted || clip.isFreezeFrame || clip.volume <= 0.01) continue;
      const asset = mediaMap[clip.mediaId];
      if (!asset || asset.kind === 'image' || asset.sizeBytes > 120 * 1024 * 1024) continue;

      let decoded = decodedCache.get(asset.id);
      if (decoded === undefined) {
        try {
          const buf = await asset.blob.arrayBuffer();
          decoded = await ctx.decodeAudioData(buf);
        } catch {
          decoded = null;
        }
        decodedCache.set(asset.id, decoded);
      }
      if (!decoded) continue;

      const ch = decoded.getChannelData(0);
      const sr = decoded.sampleRate;
      const clipDur = getClipDuration(clip);
      const startIdx = Math.max(0, Math.floor(clip.timelineStart * fps));
      const endIdx = Math.min(totalFrames - 1, Math.ceil((clip.timelineStart + clipDur) * fps));

      for (let f = startIdx; f <= endIdx; f++) {
        const local = Math.max(0, f / fps - clip.timelineStart);
        const srcTime = clip.reversed
          ? clip.trimEnd - local * clip.speed
          : clip.trimStart + local * clip.speed;
        const centerSample = Math.floor(srcTime * sr);
        const win = Math.max(64, Math.floor(sr / fps));
        const s0 = Math.max(0, centerSample);
        const s1 = Math.min(ch.length, centerSample + win);
        if (s1 <= s0) continue;

        let sumSq = 0;
        const stride = Math.max(1, Math.floor((s1 - s0) / 128));
        let count = 0;
        for (let i = s0; i < s1; i += stride) {
          const v = ch[i];
          sumSq += v * v;
          count++;
        }
        const val = count > 0 ? Math.sqrt(sumSq / count) * clip.volume : 0;
        if (val > rms[f]) rms[f] = val;
      }
    }
  } finally {
    ctx.close().catch(() => {});
  }

  return { fps, rms };
}
