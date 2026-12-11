import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Download, Play, Share2, X } from 'lucide-react';
import type { ExportProgress, ExportResult } from '../../engine/export/VideoExporter';
import { getBitrateBps } from '../../engine/export/exportSettings';
import type { PlaybackController } from '../../engine/playback/PlaybackController';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import { formatBytes } from '../../utils/format';

export const IOS_SAFE_WEBSHARE_MAX_BYTES = 75 * 1024 * 1024;
export function shouldPreferDirectDownloadForSize(sizeBytes: number): boolean {
  return sizeBytes > IOS_SAFE_WEBSHARE_MAX_BYTES;
}

interface ExportModalProps {
  playback: PlaybackController;
}

export const ExportModal: React.FC<ExportModalProps> = ({ playback }) => {
  const showExportModal = useEditorStore((s) => s.showExportModal);
  const setShowExportModal = useEditorStore((s) => s.setShowExportModal);
  const setExportSettings = useEditorStore((s) => s.setExportSettings);
  const showToast = useEditorStore((s) => s.showToast);
  const project = useEditorStore(getActiveProjectFromStore);
  const mediaMap = useEditorStore((s) => s.mediaMap);

  const [progress, setProgress] = useState<ExportProgress>({
    percent: 0,
    currentFrame: 0,
    totalFrames: 1,
    fpsSpeed: 0,
    stage: 'preparing',
  });
  const [result, setResult] = useState<ExportResult | null>(null);
  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [showLargePreview, setShowLargePreview] = useState(false);
  const [isSharing, setIsSharing] = useState(false);
  const [activateAudio, setActivateAudio] = useState<(() => void) | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const resultCleanupRef = useRef<(() => void) | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);

  const releasePreviewVideo = () => {
    const v = previewVideoRef.current;
    if (v) {
      try {
        v.pause();
        v.removeAttribute('src');
        v.load();
      } catch {
        // ignore
      }
    }
    setShowLargePreview(false);
  };

  useEffect(() => {
    if (!showExportModal || !project) return;

    const controller = new AbortController();
    abortRef.current = controller;
    if (resultCleanupRef.current) {
      resultCleanupRef.current();
      resultCleanupRef.current = null;
    }
    setResult(null);
    setResultUrl(null);
    setErrorMsg(null);
    setShowLargePreview(false);
    setIsSharing(false);
    setActivateAudio(null);
    setProgress({
      percent: 0,
      currentFrame: 0,
      totalFrames: 1,
      fpsSpeed: 0,
      stage: 'preparing',
    });

    let createdUrl: string | null = null;
    // Free live 4K preview hardware decoders & audio caches BEFORE starting 1080p60 export on iPhone!
    playback.suspendForExport();

    const requestAudioActivation = (activate: () => Promise<void>) => new Promise<void>((resolve, reject) => {
      let started = false;
      let finished = false;
      const finish = (error?: unknown) => {
        if (finished) return;
        finished = true;
        controller.signal.removeEventListener('abort', onAbort);
        setActivateAudio((current) => current === start ? null : current);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => finish(new DOMException('Exportação cancelada.', 'AbortError'));
      const start = () => {
        if (started || finished) return;
        started = true;
        // Call resume synchronously within this click, preserving user activation.
        try { void activate().then(() => finish(), finish); } catch (error) { finish(error); }
      };
      if (controller.signal.aborted) onAbort();
      else {
        controller.signal.addEventListener('abort', onAbort, { once: true });
        setActivateAudio(() => start);
      }
    });

    import('../../engine/export/VideoExporter')
      .then(({ exportProjectVideo }) => {
        controller.signal.throwIfAborted();
        return exportProjectVideo(project, mediaMap, (p) => {
          if (!controller.signal.aborted) setProgress(p);
        }, controller.signal, requestAudioActivation);
      })
      .then((res) => {
        if (controller.signal.aborted) {
          res.cleanup?.();
          return;
        }
        createdUrl = URL.createObjectURL(res.blob);
        resultCleanupRef.current = res.cleanup ?? null;
        setResult(res);
        setResultUrl(createdUrl);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
      });

    return () => {
      controller.abort();
      if (createdUrl) URL.revokeObjectURL(createdUrl);
      if (resultCleanupRef.current) {
        resultCleanupRef.current();
        resultCleanupRef.current = null;
      }
      playback.resumeFromExport();
    };
  }, [showExportModal, playback, retryNonce]);

  const canShareFiles = useMemo(() => {
    if (!result || typeof navigator === 'undefined') return false;
    if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') {
      return false;
    }
    try {
      // Probe capability using a 1-byte dummy File — NEVER copy the multi-hundred-MB exported Blob just to check!
      const probeFile = new File([new Uint8Array([0])], `video.${result.extension}`, {
        type: result.mimeType,
      });
      return navigator.canShare({ files: [probeFile] });
    } catch {
      return false;
    }
  }, [result?.extension, result?.mimeType]);

  if (!showExportModal || !project) return null;

  const targetMbps = Number((getBitrateBps(project.exportSettings) / 1_000_000).toFixed(1));
  const thumb =
    project.thumbnailDataUrl ||
    (project.clips[0] ? mediaMap[project.clips[0].mediaId]?.thumbnails[0] : undefined);

  const preferDirectDownload = Boolean(result && shouldPreferDirectDownloadForSize(result.blob.size));

  const handleClose = () => {
    releasePreviewVideo();
    abortRef.current?.abort();
    if (resultUrl) URL.revokeObjectURL(resultUrl);
    if (resultCleanupRef.current) {
      resultCleanupRef.current();
      resultCleanupRef.current = null;
    }
    setResultUrl(null);
    setShowExportModal(false);
  };

  const handleDownload = () => {
    if (!result || !resultUrl) return;
    const safeName = project.name.replace(/[^a-zA-Z0-9_-]/g, '_') || 'capcut_video';
    const a = document.createElement('a');
    a.href = resultUrl;
    a.download = `${safeName}_${result.width}x${result.height}_${result.fps}fps.${result.extension}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    showToast('Download iniciado! Toque na seta ↓ do Safari → Compartilhar → Salvar Vídeo');
  };

  const handleShare = async () => {
    if (!result || isSharing) return;
    setIsSharing(true);
    try {
      releasePreviewVideo();
      await new Promise((r) => window.setTimeout(r, 120));

      const safeName = project.name.replace(/[^a-zA-Z0-9_-]/g, '_') || 'capcut_video';
      const targetName = `${safeName}.${result.extension}`;
      const file =
        result.blob instanceof File &&
        result.blob.type === result.mimeType &&
        result.blob.name === targetName
          ? result.blob
          : new File([result.blob], targetName, { type: result.mimeType });

      if (navigator.share && navigator.canShare?.({ files: [file] })) {
        try {
          // Omit title/text so iOS Safari displays the native "Save Video" to Photos option
          await navigator.share({ files: [file] });
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') return;
        }
      } else {
        handleDownload();
      }
    } finally {
      setIsSharing(false);
    }
  };

  return (
    <div
      data-testid="export-modal"
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 70,
        background: '#000000',
        display: 'flex',
        flexDirection: 'column',
        padding: '14px 18px 22px',
      }}
    >
      {/* Top Bar */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <button
          type="button"
          className="cc-icon-btn"
          onClick={handleClose}
          aria-label="Fechar exportação"
        >
          <X size={22} />
        </button>
        <span style={{ fontSize: 14, fontWeight: 700 }}>
          {result ? 'Pronto para compartilhar' : errorMsg ? 'Erro ao exportar' : 'Exportando'}
        </span>
        <div style={{ width: 34 }} />
      </div>

      {/* Center Content */}
      <div
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 18,
        }}
      >
        {errorMsg ? (
          <div style={{ textAlign: 'center', maxWidth: 300 }}>
            <AlertCircle size={42} color="#ff453a" style={{ margin: '0 auto 10px' }} />
            <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 6 }}>
              Não foi possível exportar
            </div>
            <div style={{ fontSize: 12, color: '#9ca3af', lineHeight: 1.4, marginBottom: 16 }}>
              {errorMsg}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <button
                type="button"
                className="cc-btn-cyan"
                onClick={() => setRetryNonce((n) => n + 1)}
                style={{ padding: '10px 16px', fontSize: 13 }}
              >
                Tentar novamente
              </button>
              <button
                type="button"
                onClick={() => {
                  setExportSettings({ resolution: '720p', fps: 30, bitratePreset: 'recommended' });
                  setRetryNonce((n) => n + 1);
                }}
                style={{
                  background: '#1c1c21',
                  color: '#ffffff',
                  border: '1px solid rgba(255,255,255,0.12)',
                  borderRadius: 8,
                  padding: '9px 14px',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Exportar em 720p 30fps (modo leve)
              </button>
            </div>
          </div>
        ) : activateAudio ? (
          <div style={{ textAlign: 'center', maxWidth: 300 }}>
            <p style={{ color: '#d1d5db', fontSize: 14 }}>Toque para continuar a exportação com áudio.</p>
            <button type="button" className="cc-btn-cyan" onClick={activateAudio}
              data-testid="activate-export-audio" style={{ padding: '12px 18px' }}>
              Continuar com áudio
            </button>
          </div>
        ) : result && resultUrl ? (
          <>
            <div
              style={{
                width: 196,
                aspectRatio: '9 / 16',
                maxHeight: '44dvh',
                borderRadius: 16,
                overflow: 'hidden',
                border: '2px solid #00E5DF',
                background: '#111',
                boxShadow: '0 14px 40px rgba(0, 229, 223, 0.2)',
                position: 'relative',
              }}
            >
              {!preferDirectDownload || showLargePreview ? (
                <video
                  ref={previewVideoRef}
                  src={resultUrl}
                  controls
                  playsInline
                  preload={preferDirectDownload ? 'none' : 'metadata'}
                  poster={thumb}
                  style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                />
              ) : (
                <div style={{ width: '100%', height: '100%', position: 'relative' }}>
                  {thumb && (
                    <img
                      src={thumb}
                      alt=""
                      style={{ width: '100%', height: '100%', objectFit: 'cover', opacity: 0.55 }}
                    />
                  )}
                  <div
                    style={{
                      position: 'absolute',
                      inset: 0,
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 8,
                      padding: 12,
                      background: 'rgba(0,0,0,0.35)',
                    }}
                  >
                    <button
                      type="button"
                      data-testid="preview-large-video-btn"
                      onClick={() => setShowLargePreview(true)}
                      style={{
                        background: 'rgba(20, 20, 24, 0.88)',
                        color: '#ffffff',
                        border: '1px solid rgba(0, 229, 223, 0.45)',
                        borderRadius: 999,
                        padding: '8px 14px',
                        fontSize: 12,
                        fontWeight: 600,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        cursor: 'pointer',
                      }}
                    >
                      <Play size={13} fill="#00E5DF" color="#00E5DF" />
                      <span>Pré-visualizar</span>
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div style={{ textAlign: 'center' }}>
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  color: '#00E5DF',
                  fontSize: 15,
                  fontWeight: 700,
                }}
              >
                <CheckCircle2 size={18} />
                <span>Vídeo pronto para salvar</span>
              </div>
              <div className="tabular-nums" style={{ fontSize: 12, color: '#9ca3af', marginTop: 4 }}>
                {result.width}×{result.height} · {result.fps} fps{result.usedFallback ? ' (alvo)' : ''} · {result.bitrateMbps} Mbps ·{' '}
                {formatBytes(result.blob.size)} · {result.extension.toUpperCase()}
              </div>
              {result.usedFallback && (
                <p style={{ fontSize: 12, color: '#d1d5db', maxWidth: 310, margin: '8px auto' }}>
                  Modo de compatibilidade em tempo real. Confira a prévia antes de salvar o arquivo {result.extension.toUpperCase()}.
                </p>
              )}
              {result.diagnostics && (
                <details
                  data-testid="export-diagnostics"
                  className="tabular-nums"
                  style={{
                    fontSize: 10,
                    color: '#6b7280',
                    marginTop: 4,
                    maxWidth: 310,
                    lineHeight: 1.35,
                    wordBreak: 'break-word',
                  }}
                >
                  <summary style={{ cursor: 'pointer' }}>Detalhes da exportação</summary>
                  {result.diagnostics}
                </details>
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, width: '100%', maxWidth: 290 }}>
              {canShareFiles && preferDirectDownload ? (
                <>
                  <button
                    type="button"
                    data-testid="download-exported-btn"
                    className="cc-btn-cyan"
                    onClick={handleDownload}
                    style={{
                      padding: '12px 18px',
                      fontSize: 14,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 8,
                    }}
                  >
                    <Download size={17} />
                    Baixar Vídeo no iPhone (.{result.extension.toUpperCase()})
                  </button>

                  <div
                    style={{
                      fontSize: 11,
                      color: '#9ca3af',
                      textAlign: 'center',
                      lineHeight: 1.4,
                    }}
                  >
                    Qualidade máxima ({formatBytes(result.blob.size)}): baixe em Arquivos sem travar o Safari. Depois toque na seta ↓ (Downloads) → Compartilhar → Salvar Vídeo (Fotos).
                  </div>

                  <button
                    type="button"
                    data-testid="share-save-photos-btn"
                    disabled={isSharing}
                    onClick={handleShare}
                    style={{
                      background: '#1c1c21',
                      color: '#d1d5db',
                      border: '1px solid rgba(255,255,255,0.12)',
                      borderRadius: 8,
                      padding: '10px 16px',
                      fontSize: 12,
                      fontWeight: 600,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 8,
                      cursor: isSharing ? 'wait' : 'pointer',
                      opacity: isSharing ? 0.65 : 1,
                    }}
                  >
                    <Share2 size={15} />
                    {isSharing ? 'Preparando compartilhamento...' : 'Tentar Compartilhar direto (Fotos)'}
                  </button>
                </>
              ) : canShareFiles ? (
                <>
                  <button
                    type="button"
                    data-testid="share-save-photos-btn"
                    disabled={isSharing}
                    className="cc-btn-cyan"
                    onClick={handleShare}
                    style={{
                      padding: '12px 18px',
                      fontSize: 14,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 8,
                      opacity: isSharing ? 0.65 : 1,
                      cursor: isSharing ? 'wait' : 'pointer',
                    }}
                  >
                    <Share2 size={17} />
                    {isSharing ? 'Abrindo...' : 'Salvar no iPhone / Compartilhar'}
                  </button>

                  <button
                    type="button"
                    data-testid="download-exported-btn"
                    onClick={handleDownload}
                    style={{
                      background: '#1c1c21',
                      color: '#ffffff',
                      border: '1px solid rgba(255,255,255,0.12)',
                      borderRadius: 8,
                      padding: '11px 18px',
                      fontSize: 13,
                      fontWeight: 600,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 8,
                      cursor: 'pointer',
                    }}
                  >
                    <Download size={16} />
                    Baixar em Arquivos (.{result.extension.toUpperCase()})
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  data-testid="download-exported-btn"
                  className="cc-btn-cyan"
                  onClick={handleDownload}
                  style={{
                    padding: '12px 18px',
                    fontSize: 14,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 8,
                  }}
                >
                  <Download size={17} />
                  Salvar no dispositivo ({result.extension.toUpperCase()})
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            {/* CapCut Signature Glowing Progress Border Around Thumbnail */}
            <div
              style={{
                width: 176,
                height: 286,
                borderRadius: 18,
                padding: 3,
                background: `conic-gradient(#00E5DF ${progress.percent * 3.6}deg, rgba(255,255,255,0.1) 0deg)`,
                boxShadow: '0 0 32px rgba(0, 229, 223, 0.2)',
              }}
            >
              <div
                style={{
                  width: '100%',
                  height: '100%',
                  borderRadius: 15,
                  overflow: 'hidden',
                  background: '#141418',
                  position: 'relative',
                }}
              >
                {thumb && (
                  <img
                    src={thumb}
                    alt=""
                    style={{ width: '100%', height: '100%', objectFit: 'cover', opacity: 0.68 }}
                  />
                )}
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: 'rgba(0,0,0,0.35)',
                  }}
                >
                  <span
                    data-testid="export-percent"
                    className="tabular-nums"
                    style={{ fontSize: 34, fontWeight: 800, color: '#ffffff' }}
                  >
                    {progress.percent}%
                  </span>
                  <span className="tabular-nums" style={{ fontSize: 11, color: '#00E5DF', fontWeight: 600 }}>
                    {progress.currentFrame}/{progress.totalFrames} quadros
                  </span>
                </div>
              </div>
            </div>

            <div style={{ textAlign: 'center', maxWidth: 270 }}>
              <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 4 }}>
                {progress.stage === 'audio'
                  ? 'Mixando áudio...'
                  : progress.stage === 'finalizing'
                    ? 'Finalizando arquivo...'
                    : 'Exportando vídeo...'}
              </div>
              <div className="tabular-nums" style={{ fontSize: 11, color: '#00E5DF', marginBottom: 8 }}>
                {project.exportSettings.resolution.toUpperCase()} · {project.exportSettings.fps} fps ·{' '}
                {targetMbps} Mbps
                {progress.fpsSpeed > 0 ? ` · ${progress.fpsSpeed} qps` : ''}
              </div>
              <div style={{ fontSize: 12, color: '#9ca3af', lineHeight: 1.4 }}>
                Mantenha o CapCut aberto e não bloqueie a tela.
              </div>
            </div>

            <button
              type="button"
              onClick={handleClose}
              style={{
                background: '#1c1c21',
                color: '#e5e7eb',
                border: '1px solid rgba(255,255,255,0.1)',
                borderRadius: 999,
                padding: '9px 24px',
                fontSize: 13,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Cancelar
            </button>
          </>
        )}
      </div>
    </div>
  );
};
