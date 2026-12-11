import { canDecodeAudioInMemory, decodeAudioBlobCached } from './audioDecodeCache';
import { detectAudioBeatsAsync } from './audioProcessing';
import type { BeatDetectionResult, BeatSensitivity } from './beatDetectionMath';
export { detectBeatsFromPcm, detectBeatsFromPcmCooperative } from './beatDetectionMath';
export type { BeatDetectionResult, BeatSensitivity } from './beatDetectionMath';

/** Reuse the waveform/playback decode and run PCM analysis off the UI thread. */
export async function detectBeatsFromBlob(blob: Blob, sensitivity: BeatSensitivity = 'medium', durationSec = 0): Promise<BeatDetectionResult> {
  if (!canDecodeAudioInMemory(durationSec, blob.size)) {
    throw new Error('Este áudio é longo demais para analisar inteiro na memória. Use um arquivo menor para detectar as batidas.');
  }
  const decoded = await decodeAudioBlobCached(blob);
  const channels = Array.from({ length: Math.min(2, decoded.numberOfChannels) }, (_, ch) => decoded.getChannelData(ch));
  return await detectAudioBeatsAsync(channels, decoded.sampleRate, sensitivity);
}
