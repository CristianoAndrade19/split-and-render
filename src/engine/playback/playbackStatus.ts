export interface PlaybackStatus {
  phase: 'paused' | 'starting' | 'playing' | 'buffering' | 'error';
  message: string | null;
}

export interface MediaPlaybackState {
  time: number;
  readyState: number;
  paused: boolean;
  seeking: boolean;
  ended: boolean;
  errorCode: number | null;
}

export interface PlaybackFailureDiagnostics {
  reason: string;
  timelineTime: number;
  timelineStalledMs: number;
  activeSlot: 'A' | 'B';
  video: MediaPlaybackState;
  audio: {
    state: string;
    contextTime: number | null;
    waitingMs: number;
    requestPending: boolean;
    bufferVoices: number;
    streamCount: number;
    streams: MediaPlaybackState[];
  };
}

export function mediaPlaybackState(media: HTMLMediaElement): MediaPlaybackState {
  return { time: media.currentTime, readyState: media.readyState, paused: media.paused,
    seeking: media.seeking, ended: media.ended, errorCode: media.error?.code ?? null };
}

export function playbackErrorMessage(error: unknown): string {
  const name = error && typeof error === 'object' && 'name' in error ? error.name : '';
  if (name === 'NotAllowedError') return 'O navegador bloqueou a reprodução. Toque em Play para tentar novamente.';
  if (name === 'NotSupportedError') return 'Este arquivo não pôde ser reproduzido. Reconecte a mídia ou use outro formato.';
  if (name === 'AudioTimeoutError') return 'O áudio do navegador não retomou. Toque em Play para reiniciar o áudio.';
  if (name === 'VideoTimeoutError') return 'O vídeo não avançou. Toque em Play para tentar novamente.';
  if (name === 'TimeoutError') return 'A mídia não respondeu. Toque em Play para tentar novamente.';
  return 'Não foi possível reproduzir este trecho. Toque em Play para tentar novamente.';
}
