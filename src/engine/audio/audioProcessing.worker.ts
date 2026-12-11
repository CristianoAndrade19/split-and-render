import type { AudioProcessingTask, AudioProcessingResult } from './audioProcessing';
import { detectBeatsFromPcm } from './beatDetectionMath';
import { encodePcmToWavBlob, resamplePcmVarispeed } from './varispeedResampler';

self.onmessage = (event: MessageEvent<AudioProcessingTask>) => {
  try {
    const task = event.data;
    let result: AudioProcessingResult;
    if (task.kind === 'varispeed') {
      const pcm = resamplePcmVarispeed(task.params);
      result = { blob: encodePcmToWavBlob(pcm.channels, pcm.sampleRate), duration: pcm.duration };
    } else {
      const mono = task.channels[0];
      if (task.channels.length > 1) {
        for (let i = 0; i < mono.length; i++) mono[i] = (mono[i] + task.channels[1][i]) * 0.5;
      }
      result = detectBeatsFromPcm(mono, task.sampleRate, task.sensitivity);
    }
    self.postMessage({ result });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
