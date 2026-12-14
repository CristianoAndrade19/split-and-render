export interface PlaybackStatus {
  phase: 'paused' | 'starting' | 'playing' | 'buffering' | 'error';
  message: string | null;
}

export function playbackErrorMessage(error: unknown): string {
  const name = error && typeof error === 'object' && 'name' in error ? error.name : '';
  if (name === 'NotAllowedError') return 'O navegador bloqueou a reprodução. Toque em Play para tentar novamente.';
  if (name === 'NotSupportedError') return 'Este arquivo não pôde ser reproduzido. Reconecte a mídia ou use outro formato.';
  if (name === 'TimeoutError') return 'A mídia não respondeu. Toque em Play para tentar novamente.';
  return 'Não foi possível reproduzir este trecho. Toque em Play para tentar novamente.';
}
