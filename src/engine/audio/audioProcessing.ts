import type { BeatDetectionResult, BeatSensitivity } from './beatDetectionMath';
import { AudioTaskQueue, audioAbortError, throwIfAudioAborted, yieldAudioWork } from './audioTaskQueue';
import { encodePcmToWavBlobCooperative, resamplePcmVarispeedCooperative, type VarispeedResampleParams } from './varispeedResampler';

export type AudioProcessingTask =
  | { kind: 'varispeed'; params: VarispeedResampleParams }
  | { kind: 'beats'; channels: Float32Array[]; sampleRate: number; sensitivity: BeatSensitivity };
export type AudioProcessingResult = { blob: Blob; duration: number } | BeatDetectionResult;

const processingQueue = new AudioTaskQueue();

async function processInWorker(task: AudioProcessingTask, signal?: AbortSignal): Promise<AudioProcessingResult> {
  throwIfAudioAborted(signal);
  // Transferring live Web Audio storage would detach it. Copy in small slices
  // so sending a long song to a worker does not itself become one long UI task.
  const channels: Float32Array[] = [];
  for (const source of task.kind === 'varispeed' ? task.params.srcChannels : task.channels) {
    throwIfAudioAborted(signal);
    const copy = new Float32Array(source.length);
    for (let start = 0; start < source.length; start += 262144) {
      if (start > 0) await yieldAudioWork(signal);
      copy.set(source.subarray(start, Math.min(source.length, start + 262144)), start);
    }
    channels.push(copy);
  }
  throwIfAudioAborted(signal);
  // Install handlers before yielding again, including for worker startup errors.
  const worker = new Worker(new URL('./audioProcessing.worker.ts', import.meta.url), { type: 'module' });
  try {
    return await new Promise<AudioProcessingResult>((resolve, reject) => {
      const finish = (error?: Error, result?: AudioProcessingResult) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        if (error) reject(error); else resolve(result!);
      };
      const aborted = () => finish(audioAbortError());
      const timer = setTimeout(() => finish(new Error('O processamento de áudio demorou demais.')), 120_000);
      worker.onmessage = (event: MessageEvent<{ result?: AudioProcessingResult; error?: string }>) => {
        finish(event.data.error ? new Error(event.data.error) : undefined, event.data.result);
      };
      worker.onerror = () => finish(new Error('O navegador não iniciou o processamento de áudio em segundo plano.'));
      signal?.addEventListener('abort', aborted, { once: true });
      try {
        throwIfAudioAborted(signal);
        const payload = task.kind === 'varispeed' ? { ...task, params: { ...task.params, srcChannels: channels } } : { ...task, channels };
        worker.postMessage(payload, channels.map((ch) => ch.buffer));
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  } finally {
    worker.terminate();
  }
}

async function processCooperatively(task: AudioProcessingTask, signal?: AbortSignal): Promise<AudioProcessingResult> {
  if (task.kind === 'varispeed') {
    const pcm = await resamplePcmVarispeedCooperative(task.params, signal);
    const blob = await encodePcmToWavBlobCooperative(pcm.channels, pcm.sampleRate, signal);
    return { blob, duration: pcm.duration };
  }
  const mono = new Float32Array(task.channels[0]?.length || 0);
  for (let start = 0; start < mono.length; start += 16384) {
    if (start > 0) await yieldAudioWork(signal);
    const end = Math.min(mono.length, start + 16384);
    for (let i = start; i < end; i++) mono[i] = task.channels.length > 1
      ? (task.channels[0][i] + task.channels[1][i]) * 0.5 : task.channels[0][i];
  }
  const { detectBeatsFromPcmCooperative } = await import('./beatDetectionMath');
  return await detectBeatsFromPcmCooperative(mono, task.sampleRate, task.sensitivity, signal);
}

function processAudio(task: AudioProcessingTask, signal?: AbortSignal): Promise<AudioProcessingResult> {
  return processingQueue.run(async () => {
    if (typeof Worker !== 'undefined') {
      try { return await processInWorker(task, signal); } catch { throwIfAudioAborted(signal); }
    }
    return await processCooperatively(task, signal);
  }, signal);
}

export async function buildVarispeedWavAsync(params: VarispeedResampleParams, signal?: AbortSignal): Promise<{ blob: Blob; duration: number }> {
  return await processAudio({ kind: 'varispeed', params }, signal) as { blob: Blob; duration: number };
}

export async function detectAudioBeatsAsync(channels: Float32Array[], sampleRate: number, sensitivity: BeatSensitivity, signal?: AbortSignal): Promise<BeatDetectionResult> {
  return await processAudio({ kind: 'beats', channels, sampleRate, sensitivity }, signal) as BeatDetectionResult;
}
