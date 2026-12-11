import { throwIfAudioAborted, yieldAudioWork } from './audioTaskQueue';
export type BeatSensitivity = 'low' | 'medium' | 'high';

export interface BeatDetectionResult {
  beats: number[]; // timestamps in seconds
  bpm: number;
}

/**
 * Pure PCM onset / bass-weighted energy beat detector (unit-testable & fast on mobile).
 */
function* detectBeatsSteps(
  samples: Float32Array,
  sampleRate: number,
  sensitivity: BeatSensitivity = 'medium',
): Generator<void, BeatDetectionResult, void> {
  if (samples.length === 0 || sampleRate <= 0) {
    return { beats: [], bpm: 0 };
  }

  // Hop ~23ms (1024 samples @ 44.1k/48k)
  const hopSize = Math.max(256, Math.round(sampleRate * 0.023));
  const frameCount = Math.floor(samples.length / hopSize);
  if (frameCount < 4) return { beats: [], bpm: 0 };

  // Low-pass IIR (~220Hz) to emphasize kick drum + raw RMS for snare/transients
  const energies = new Float32Array(frameCount);
  const rc = 1 / (2 * Math.PI * 220);
  const dt = 1 / sampleRate;
  const alpha = dt / (rc + dt);
  let lp = 0;

  for (let f = 0; f < frameCount; f++) {
    if (f > 0 && f % 16 === 0) yield;
    const start = f * hopSize;
    let bassSum = 0;
    let fullSum = 0;
    for (let i = 0; i < hopSize; i++) {
      const s = samples[start + i];
      lp += alpha * (s - lp);
      bassSum += lp * lp;
      fullSum += s * s;
    }
    energies[f] = Math.sqrt((bassSum * 0.7 + fullSum * 0.3) / hopSize);
  }

  // Positive onset flux (half-wave rectified first difference)
  const flux = new Float32Array(frameCount);
  for (let f = 1; f < frameCount; f++) {
    const diff = energies[f] - energies[f - 1];
    flux[f] = diff > 0 ? diff : 0;
  }

  // Adaptive local moving average threshold
  const mult = sensitivity === 'high' ? 1.28 : sensitivity === 'low' ? 1.85 : 1.52;
  const winHalf = 18; // ~0.4s window each side
  const minGapFrames = Math.max(4, Math.round(0.24 / (hopSize / sampleRate))); // max ~250 BPM

  // Compute global mean energy to ignore silent sections
  let globalMean = 0;
  for (let f = 0; f < frameCount; f++) globalMean += energies[f];
  globalMean /= frameCount;
  const silenceFloor = Math.max(0.008, globalMean * 0.25);

  const beats: number[] = [];
  let lastBeatFrame = -minGapFrames;

  for (let f = 2; f < frameCount - 2; f++) {
    if (f % 128 === 0) yield;
    if (energies[f] < silenceFloor) continue;
    if (f - lastBeatFrame < minGapFrames) continue;

    // Local peak check
    if (flux[f] < flux[f - 1] || flux[f] < flux[f + 1]) continue;

    const wStart = Math.max(0, f - winHalf);
    const wEnd = Math.min(frameCount - 1, f + winHalf);
    let localAvg = 0;
    for (let k = wStart; k <= wEnd; k++) localAvg += flux[k];
    localAvg /= wEnd - wStart + 1;

    if (flux[f] > Math.max(0.004, localAvg * mult)) {
      const timeSec = Number(((f * hopSize) / sampleRate).toFixed(3));
      beats.push(timeSec);
      lastBeatFrame = f;
    }
  }

  // Estimate BPM from median inter-beat interval
  let bpm = 0;
  if (beats.length >= 2) {
    const intervals: number[] = [];
    for (let i = 1; i < beats.length; i++) {
      const delta = beats[i] - beats[i - 1];
      if (delta >= 0.25 && delta <= 2.0) {
        intervals.push(delta);
      }
    }
    if (intervals.length > 0) {
      intervals.sort((a, b) => a - b);
      const median = intervals[Math.floor(intervals.length / 2)];
      let est = 60 / median;
      while (est < 72) est *= 2;
      while (est > 175) est /= 2;
      bpm = Math.round(est);
    }
  }

  return { beats, bpm };
}

export function detectBeatsFromPcm(samples: Float32Array, sampleRate: number, sensitivity: BeatSensitivity = 'medium'): BeatDetectionResult {
  const work = detectBeatsSteps(samples, sampleRate, sensitivity);
  let step = work.next();
  while (!step.done) step = work.next();
  return step.value;
}

export async function detectBeatsFromPcmCooperative(samples: Float32Array, sampleRate: number, sensitivity: BeatSensitivity = 'medium', signal?: AbortSignal): Promise<BeatDetectionResult> {
  throwIfAudioAborted(signal);
  const work = detectBeatsSteps(samples, sampleRate, sensitivity);
  let step = work.next();
  while (!step.done) {
    await yieldAudioWork(signal);
    step = work.next();
  }
  return step.value;
}
