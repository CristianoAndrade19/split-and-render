import React, { useEffect, useRef, useState } from 'react';
import { SplitSquareHorizontal } from 'lucide-react';
import { hasAnyAdjustment } from '../../constants/adjustments';
import { resolveAspectNumber } from '../../engine/export/VideoExporter';
import type { PlaybackController } from '../../engine/playback/PlaybackController';
import { VideoRenderer } from '../../engine/webgl/VideoRenderer';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';

interface PreviewStageProps {
  playback: PlaybackController;
}

export const PreviewStage: React.FC<PreviewStageProps> = ({ playback }) => {
  const project = useEditorStore(getActiveProjectFromStore);
  const mediaMap = useEditorStore((s) => s.mediaMap);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const activeDrawer = useEditorStore((s) => s.activeDrawer);
  const isFullscreenPreview = useEditorStore((s) => s.isFullscreenPreview);
  const setIsFullscreenPreview = useEditorStore((s) => s.setIsFullscreenPreview);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<VideoRenderer | null>(null);

  const [comparing, setComparing] = useState(false);

  // Initialize WebGL2 VideoRenderer once on mount
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const renderer = new VideoRenderer(canvas);
    rendererRef.current = renderer;
    playback.attachRenderer(renderer);

    return () => {
      playback.attachRenderer(null);
      renderer.dispose();
      rendererRef.current = null;
    };
  }, [playback]);

  // Resize canvas to match stage bounds and project aspect ratio cleanly
  useEffect(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas || !project) return;

    const updateCanvasSize = () => {
      const rect = stage.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const aspect = resolveAspectNumber(project.aspectRatio, project, mediaMap);
      const maxW = Math.max(120, rect.width - 12);
      const maxH = Math.max(120, rect.height - 8);

      let cssW = maxW;
      let cssH = cssW / aspect;
      if (cssH > maxH) {
        cssH = maxH;
        cssW = cssH * aspect;
      }

      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const targetW = Math.max(2, Math.round(cssW * dpr) & ~1);
      const targetH = Math.max(2, Math.round(cssH * dpr) & ~1);

      canvas.style.width = `${Math.round(cssW)}px`;
      canvas.style.height = `${Math.round(cssH)}px`;

      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      playback.renderCurrentFrame();
    };

    updateCanvasSize();
    const ro = new ResizeObserver(updateCanvasSize);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [project, mediaMap, activeDrawer, isFullscreenPreview, playback]);

  // Sync project/media changes to PlaybackController
  useEffect(() => {
    playback.updateScene(project, mediaMap);
  }, [project, mediaMap, playback]);

  const selectedClip = project?.clips.find((c) => c.id === selectedClipId);
  const showCompareBtn =
    !!project &&
    (project.hasGlobalAdjustmentLayer ||
      (selectedClip ? hasAnyAdjustment(selectedClip.adjustments) : false) ||
      project.clips.some((c) => hasAnyAdjustment(c.adjustments)));

  const startCompare = () => {
    setComparing(true);
    playback.setBypassAdjustments(true);
  };

  const endCompare = () => {
    setComparing(false);
    playback.setBypassAdjustments(false);
  };

  return (
    <div
      ref={stageRef}
      style={{
        flex: 1,
        minHeight: 150,
        background: '#000000',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      <canvas
        ref={canvasRef}
        data-testid="preview-canvas"
        onClick={() => playback.togglePlay()}
        style={{
          borderRadius: 4,
          background: '#000000',
          boxShadow: '0 0 0 1px rgba(255,255,255,0.06)',
          cursor: 'pointer',
        }}
      />

      {comparing && (
        <div
          style={{
            position: 'absolute',
            top: 10,
            left: '50%',
            transform: 'translateX(-50%)',
            background: 'rgba(0,0,0,0.75)',
            border: '1px solid rgba(255,255,255,0.2)',
            borderRadius: 999,
            padding: '3px 12px',
            fontSize: 11,
            fontWeight: 700,
            color: '#ffffff',
            pointerEvents: 'none',
          }}
        >
          Original (Antes)
        </div>
      )}

      {showCompareBtn && (
        <button
          type="button"
          data-testid="compare-btn"
          title="Segure para comparar Antes / Depois"
          onPointerDown={startCompare}
          onPointerUp={endCompare}
          onPointerCancel={endCompare}
          onPointerLeave={endCompare}
          style={{
            position: 'absolute',
            right: 12,
            bottom: 10,
            background: comparing ? '#00E5DF' : 'rgba(22, 22, 26, 0.85)',
            color: comparing ? '#000000' : '#ffffff',
            border: '1px solid rgba(255,255,255,0.16)',
            borderRadius: 999,
            padding: '5px 10px',
            fontSize: 11,
            fontWeight: 600,
            display: 'flex',
            alignItems: 'center',
            gap: 5,
            cursor: 'pointer',
            backdropFilter: 'blur(8px)',
            touchAction: 'none',
          }}
        >
          <SplitSquareHorizontal size={14} />
          <span>Comparar</span>
        </button>
      )}

      {isFullscreenPreview && (
        <button
          type="button"
          onClick={() => setIsFullscreenPreview(false)}
          style={{
            position: 'absolute',
            top: 12,
            right: 12,
            background: 'rgba(20,20,24,0.85)',
            color: '#fff',
            border: '1px solid rgba(255,255,255,0.18)',
            borderRadius: 999,
            padding: '6px 12px',
            fontSize: 12,
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          Sair da tela cheia
        </button>
      )}
    </div>
  );
};
