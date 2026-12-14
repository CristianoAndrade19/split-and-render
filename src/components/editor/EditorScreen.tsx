import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link2, Maximize2, Pause, Play, Redo2, Undo2 } from 'lucide-react';
import { getMissingMediaRefs, getTotalProjectDuration } from '../../engine/math/timelineOps';
import { PlaybackController } from '../../engine/playback/PlaybackController';
import type { PlaybackStatus } from '../../engine/playback/playbackStatus';
import { backgroundMediaWork } from '../../engine/media/backgroundMediaWork';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import { formatTimePrecise } from '../../utils/format';
import { AdjustPanel } from './AdjustPanel';
import { AnimationPanel } from './AnimationPanel';
import { AudioTextEffectPanels } from './AudioTextEffectPanels';
import { CanvasBackgroundPanel } from './CanvasBackgroundPanel';
import { ClipToolsBar } from './ClipToolsBar';
import { ColorMatchPanel } from './ColorMatchPanel';
import { CropTransformPanel } from './CropTransformPanel';
import { ExportModal } from './ExportModal';
import { KeyframeZoomPanel } from './KeyframeZoomPanel';
import { MaskPanel } from './MaskPanel';
import { OverlayPanel } from './OverlayPanel';
import { PreviewStage } from './PreviewStage';
import { RelinkMediaModal } from './RelinkMediaModal';
import { SpeedRampPanel } from './SpeedRampPanel';
import { Timeline } from './Timeline';
import { TopBar } from './TopBar';
import { TransitionPanel } from './TransitionPanel';

export const EditorScreen: React.FC = () => {
  const project = useEditorStore(getActiveProjectFromStore);
  const mediaMap = useEditorStore((s) => s.mediaMap);
  const undoStackLen = useEditorStore((s) => s.undoStack.length);
  const redoStackLen = useEditorStore((s) => s.redoStack.length);
  const isFullscreenPreview = useEditorStore((s) => s.isFullscreenPreview);
  const showExportModal = useEditorStore((s) => s.showExportModal);
  const setIsFullscreenPreview = useEditorStore((s) => s.setIsFullscreenPreview);
  const setShowRelinkModal = useEditorStore((s) => s.setShowRelinkModal);
  const undo = useEditorStore((s) => s.undo);
  const redo = useEditorStore((s) => s.redo);

  const [playback, setPlayback] = useState<PlaybackController | null>(null);
  const timeTextRef = useRef<HTMLSpanElement | null>(null);
  const lastTimeStrRef = useRef(formatTimePrecise(0));
  const isPlayingRef = useRef(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackStatus, setPlaybackStatus] = useState<PlaybackStatus>({ phase: 'paused', message: null });
  const [diagnosticCopied, setDiagnosticCopied] = useState(false);

  useEffect(() => { setDiagnosticCopied(false); }, [playbackStatus.phase]);

  useEffect(() => {
    // Media elements/decoders are external resources. Construct them in the
    // owning effect so StrictMode never leaks a render-created controller or
    // reuses one whose callbacks/audio have already been disposed.
    const controller = new PlaybackController();
    setPlayback(controller);
    return () => controller.dispose();
  }, []);

  useEffect(() => {
    if (!playback) return;
    const unsubStatus = playback.subscribeStatus(setPlaybackStatus);
    const unsub = playback.subscribe((t, playing) => {
      // Update timecode directly on DOM node (0 React re-renders during playback!)
      const formatted = formatTimePrecise(t);
      if (formatted !== lastTimeStrRef.current) {
        lastTimeStrRef.current = formatted;
        if (timeTextRef.current) {
          timeTextRef.current.textContent = formatted;
        }
      }
      if (playing !== isPlayingRef.current) {
        backgroundMediaWork.setBusy(playback, playing);
        isPlayingRef.current = playing;
        setIsPlaying(playing);
      }
    });
    return () => {
      unsub();
      unsubStatus();
      backgroundMediaWork.setBusy(playback, false);
    };
  }, [playback]);

  useEffect(() => {
    const exportOwner = {};
    backgroundMediaWork.setBusy(exportOwner, showExportModal);
    return () => backgroundMediaWork.setBusy(exportOwner, false);
  }, [showExportModal]);

  const missingMedia = useMemo(
    () => (project ? getMissingMediaRefs(project, mediaMap) : []),
    [project, mediaMap],
  );

  if (!project || !playback) return null;
  const totalDuration = getTotalProjectDuration(project);

  return (
    <div
      data-testid="editor-screen"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        background: '#000000',
        position: 'relative',
      }}
    >
      {!isFullscreenPreview && <TopBar playback={playback} />}

      {!isFullscreenPreview && missingMedia.length > 0 && (
        <div
          data-testid="missing-media-banner"
          style={{
            background: 'rgba(245, 158, 11, 0.14)',
            borderTop: '1px solid rgba(245, 158, 11, 0.35)',
            borderBottom: '1px solid rgba(245, 158, 11, 0.35)',
            padding: '6px 12px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <Link2 size={14} color="#fbbf24" style={{ flexShrink: 0 }} />
            <span
              style={{
                fontSize: 11,
                fontWeight: 600,
                color: '#fde68a',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {missingMedia.length === 1
                ? `Falta reconectar "${missingMedia[0].meta.name}"`
                : `${missingMedia.length} arquivos precisam ser reconectados`}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setShowRelinkModal(true)}
            style={{
              background: '#fbbf24',
              color: '#000000',
              border: 'none',
              borderRadius: 999,
              padding: '4px 10px',
              fontSize: 11,
              fontWeight: 800,
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            Reconectar
          </button>
        </div>
      )}

      <PreviewStage playback={playback} />

      {/* Transport Bar */}
      <div
        style={{
          height: 40,
          padding: '0 12px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          background: '#000000',
          borderTop: '1px solid rgba(255,255,255,0.05)',
          flexShrink: 0,
        }}
      >
        <div
          className="tabular-nums"
          style={{ fontSize: 11, fontWeight: 600, color: '#9ca3af', minWidth: 94 }}
        >
          <span ref={timeTextRef} data-testid="timecode-current" style={{ color: '#ffffff' }}>
            {lastTimeStrRef.current}
          </span>
          <span> / {formatTimePrecise(totalDuration)}</span>
        </div>

        <button
          type="button"
          data-testid="play-pause-btn"
          className="cc-icon-btn"
          onClick={() => playback.togglePlay()}
          style={{
            width: 34,
            height: 34,
            borderRadius: '50%',
            background: 'rgba(255,255,255,0.08)',
          }}
          aria-label={isPlaying ? 'Pausar' : 'Reproduzir'}
        >
          {isPlaying ? <Pause size={17} fill="#ffffff" /> : <Play size={17} fill="#ffffff" />}
        </button>

        <div style={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 94, justifyContent: 'flex-end' }}>
          <button
            type="button"
            data-testid="undo-btn"
            className="cc-icon-btn"
            disabled={undoStackLen === 0}
            onClick={undo}
            aria-label="Desfazer"
          >
            <Undo2 size={17} />
          </button>
          <button
            type="button"
            data-testid="redo-btn"
            className="cc-icon-btn"
            disabled={redoStackLen === 0}
            onClick={redo}
            aria-label="Refazer"
          >
            <Redo2 size={17} />
          </button>
          <button
            type="button"
            className="cc-icon-btn"
            onClick={() => setIsFullscreenPreview(!isFullscreenPreview)}
            aria-label="Tela cheia"
          >
            <Maximize2 size={16} />
          </button>
        </div>
      </div>

      {playbackStatus.message && (
        <div data-testid="playback-status" role={playbackStatus.phase === 'error' ? 'alert' : 'status'}
          style={{ padding: '5px 12px', fontSize: 11, color: playbackStatus.phase === 'error' ? '#ff8a80' : '#a1a1aa', flexShrink: 0 }}>
          {playbackStatus.message}
          {playbackStatus.phase === 'error' && (
            <button type="button" data-testid="copy-playback-diagnostics" onClick={async () => {
              const report = JSON.stringify({ version: __APP_VERSION__, ...playback.getFailureDiagnostics() }, null, 2);
              try {
                await navigator.clipboard.writeText(report);
                setDiagnosticCopied(true);
              } catch {
                window.prompt('Diagnóstico da reprodução — copie este texto:', report);
              }
            }} style={{ marginLeft: 8, padding: '6px 10px', fontSize: 11, color: '#e4e4e7',
              background: '#27272a', border: '1px solid #52525b', borderRadius: 6 }}>
              {diagnosticCopied ? 'Copiado' : 'Copiar diagnóstico'}
            </button>
          )}
        </div>
      )}

      {!isFullscreenPreview && (
        <>
          <Timeline playback={playback} />
          <AdjustPanel />
          <ColorMatchPanel playback={playback} />
          <AnimationPanel playback={playback} />
          <KeyframeZoomPanel playback={playback} />
          <CropTransformPanel />
          <SpeedRampPanel />
          <MaskPanel />
          <TransitionPanel playback={playback} />
          <OverlayPanel playback={playback} />
          <CanvasBackgroundPanel />
          <AudioTextEffectPanels playback={playback} />
          <ClipToolsBar playback={playback} />
        </>
      )}

      <ExportModal playback={playback} />
      <RelinkMediaModal />
    </div>
  );
};
