import { throwIfExportAborted, waitForExportDelay, waitForExportOperation } from './exportAbort';

export type AudioActivationRequest = (activate: () => Promise<void>) => Promise<void>;

export interface CanvasRecordingOptions {
  canvas: HTMLCanvasElement;
  audioBuffer: AudioBuffer | null;
  duration: number;
  fps: number;
  bitrate: number;
  renderFrame: (timeSec: number, signal: AbortSignal) => Promise<void>;
  onProgress: (timeSec: number, renderedFrames: number) => void;
  signal?: AbortSignal;
  onAudioActivationRequired?: AudioActivationRequest;
}

export function selectRecordingMimeType(hasAudio: boolean): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  const candidates = hasAudio
    ? ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    : ['video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  return candidates.find((mime) => MediaRecorder.isTypeSupported(mime));
}

async function waitForAudioClock(context: AudioContext, signal: AbortSignal): Promise<boolean> {
  const start = context.currentTime;
  for (let i = 0; i < 25; i++) {
    await waitForExportDelay(20, signal);
    if (context.state === 'running' && context.currentTime > start + 0.001) return true;
  }
  return false;
}

async function ensureRecordingAudioClock(context: AudioContext, signal: AbortSignal) {
  if (await waitForAudioClock(context, signal)) return;
  // Safari can report running after resume without processing audio. Recover
  // once before starting either recording clock; never accept a silent export.
  await waitForExportOperation(context.suspend(), signal, 1500, 'O dispositivo de áudio não respondeu.');
  await waitForExportOperation(context.resume(), signal, 1500, 'O dispositivo de áudio não respondeu.');
  if (!await waitForAudioClock(context, signal)) {
    throw new Error('O relógio de áudio não iniciou. Tente exportar novamente.');
  }
}

/** Compatibility recording uses one real-time clock for the mixed audio and canvas frames. */
export async function recordCanvasExport(options: CanvasRecordingOptions): Promise<{
  blob: Blob;
  mimeType: string;
  renderedFrames: number;
}> {
  const { canvas, audioBuffer, duration, fps, bitrate, renderFrame, onProgress } = options;
  throwIfExportAborted(options.signal);
  if (typeof MediaRecorder === 'undefined' || typeof canvas.captureStream !== 'function') {
    throw new Error('Este navegador não oferece um formato de exportação que preserve a mixagem de áudio.');
  }
  let stream: MediaStream | null = null;
  let audioContext: AudioContext | null = null;
  let audioDestination: MediaStreamAudioDestinationNode | null = null;
  let audioSource: AudioBufferSourceNode | null = null;
  let recorder: MediaRecorder | null = null;
  let onAudioStateChange: (() => void) | undefined;
  const lifecycle = new AbortController();
  const signal = lifecycle.signal;
  const frames = new AbortController();
  const onExternalAbort = () => lifecycle.abort();
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const chunks: Blob[] = [];
  let renderedFrames = 0;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let audioWatchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    // Decode the first picture before starting either clock.
    await waitForExportOperation(renderFrame(0, signal), signal);
    renderedFrames++;
    stream = canvas.captureStream(fps);
    if (audioBuffer) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) throw new Error('Web Audio não está disponível para gravar a mixagem.');
      audioContext = new AudioCtx({ sampleRate: audioBuffer.sampleRate });
      audioDestination = audioContext.createMediaStreamDestination();
      audioSource = audioContext.createBufferSource();
      audioSource.buffer = audioBuffer;
      audioSource.connect(audioDestination);
      const audioTracks = audioDestination.stream.getAudioTracks();
      if (audioTracks.length === 0) throw new Error('O navegador não criou a faixa de áudio da exportação.');
      for (const track of audioTracks) stream.addTrack(track);
      if (audioContext.state !== 'running' && options.onAudioActivationRequired) {
        const contextToActivate = audioContext;
        await waitForExportOperation(options.onAudioActivationRequired(() => {
          throwIfExportAborted(signal);
          return waitForExportOperation(contextToActivate.resume(), signal, 5000,
            'O navegador não liberou o áudio. Tente novamente.');
        }), signal, 0);
      } else {
        await waitForExportOperation(audioContext.resume(), signal, 5000,
          'O navegador bloqueou o áudio. Interaja com a página e tente exportar novamente.');
      }
      if (audioContext.state !== 'running') throw new Error('O navegador ainda não liberou o áudio para exportar.');
      await ensureRecordingAudioClock(audioContext, signal);
    }
    const mimeType = selectRecordingMimeType(Boolean(audioBuffer));
    // A default recorder still receives both tracks if MIME negotiation is delegated to the browser.
    recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: bitrate,
      ...(audioBuffer ? { audioBitsPerSecond: 192_000 } : {}) });
    const activeRecorder = recorder;
    let rejectRecording: (error: Error) => void = () => {};
    const recordingFailed = new Promise<never>((_resolve, reject) => { rejectRecording = reject; });
    // The handler can reject while another browser operation is pending.
    void recordingFailed.catch(() => {});
    const stopped = new Promise<void>((resolve) => { activeRecorder.onstop = () => resolve(); });
    activeRecorder.ondataavailable = (event) => { if (event.data.size > 0) chunks.push(event.data); };
    activeRecorder.onerror = () => rejectRecording(new Error('O navegador interrompeu a gravação do vídeo.'));
    if (audioContext) {
      onAudioStateChange = () => {
        if (activeRecorder.state === 'recording' && audioContext?.state !== 'running') {
          rejectRecording(new Error('O navegador interrompeu o áudio. Mantenha o aplicativo aberto e a tela desbloqueada ao exportar.'));
        }
      };
      audioContext.addEventListener('statechange', onAudioStateChange);
    }

    activeRecorder.start(250);
    const clock = audioContext ? () => audioContext!.currentTime : () => performance.now() / 1000;
    const startedAt = clock();
    audioSource?.start(startedAt, 0, duration);
    const elapsed = () => Math.max(0, clock() - startedAt);
    let reachedEnd = false;
    const finishAtDeadline = () => {
      // Wall time can overtake a stalled audio device. Stop on the audio clock;
      // the watchdog below rejects if it never reaches the end of the mix.
      const remaining = duration - elapsed();
      if (audioContext && remaining > 0.001) {
        deadlineTimer = setTimeout(finishAtDeadline, Math.max(4, Math.min(50, remaining * 1000)));
        return;
      }
      reachedEnd = true;
      if (activeRecorder.state !== 'inactive') activeRecorder.stop();
      frames.abort();
    };
    deadlineTimer = setTimeout(finishAtDeadline, duration * 1000);
    if (audioContext) {
      let lastAudioTime = clock();
      let lastAdvance = performance.now();
      const watchAudio = () => {
        const current = clock();
        if (current > lastAudioTime + 0.001) {
          lastAudioTime = current;
          lastAdvance = performance.now();
        } else if (performance.now() - lastAdvance >= 1000) {
          rejectRecording(new Error('O áudio parou durante a exportação. Tente novamente com o aplicativo aberto.'));
          return;
        }
        if (!reachedEnd) audioWatchdog = setTimeout(watchAudio, 100);
      };
      audioWatchdog = setTimeout(watchAudio, 100);
    }
    const run = async () => {
      while (!reachedEnd && elapsed() < duration) {
        throwIfExportAborted(signal);
        // Wait until the next frame boundary. Rendering cost is not added to the timeline duration.
        const nextFrameTime = (Math.floor(elapsed() * fps) + 1) / fps;
        await waitForExportDelay(Math.min(duration - elapsed(), nextFrameTime - elapsed()) * 1000, signal);
        const time = elapsed();
        if (time >= duration) break;
        try {
          await waitForExportOperation(renderFrame(Math.min(duration - 0.0005, time), frames.signal), frames.signal);
        } catch (error) {
          if (reachedEnd && error instanceof DOMException && error.name === 'AbortError') break;
          throw error;
        }
        renderedFrames++;
        onProgress(Math.min(duration, elapsed()), renderedFrames);
      }
      throwIfExportAborted(signal);
      if (!reachedEnd) finishAtDeadline();
      await waitForExportOperation(stopped, signal, 10_000, 'O navegador não finalizou a gravação.');
    };
    await waitForExportOperation(Promise.race([run(), recordingFailed]), signal,
      Math.max(30_000, duration * 1000 + 30_000), 'O navegador deixou de avançar a gravação.');
    const actualMime = activeRecorder.mimeType || mimeType;
    if (!actualMime || (!actualMime.includes('mp4') && !actualMime.includes('webm'))) {
      throw new Error('O navegador retornou um formato de vídeo não reconhecido.');
    }
    const blob = new Blob(chunks, { type: actualMime });
    if (!blob.size) throw new Error('O navegador não produziu dados de vídeo.');
    return { blob, mimeType: actualMime, renderedFrames };
  } finally {
    lifecycle.abort();
    frames.abort();
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    if (audioWatchdog !== undefined) clearTimeout(audioWatchdog);
    options.signal?.removeEventListener('abort', onExternalAbort);
    if (onAudioStateChange) audioContext?.removeEventListener('statechange', onAudioStateChange);
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onerror = null;
      recorder.onstop = null;
      if (recorder.state !== 'inactive') {
        try { recorder.stop(); } catch { /* already stopped by the browser */ }
      }
    }
    try { audioSource?.stop(); } catch { /* not started, or already ended */ }
    audioSource?.disconnect();
    audioDestination?.disconnect();
    const tracks = new Set([...(stream?.getTracks() || []), ...(audioDestination?.stream.getTracks() || [])]);
    for (const track of tracks) track.stop();
    if (audioContext && audioContext.state !== 'closed') {
      await waitForExportOperation(audioContext.close(), undefined, 3000).catch(() => {});
    }
  }
}
