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
  const updateClipCrop = useEditorStore((s) => s.updateClipCrop);
  const commitHistorySnapshot = useEditorStore((s) => s.commitHistorySnapshot);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<VideoRenderer | null>(null);

  const [comparing, setComparing] = useState(false);
  const [canvasCssSize, setCanvasCssSize] = useState({ w: 200, h: 356 });

  const cropDragRef = useRef<{
    edge: 'left' | 'right' | 'top' | 'bottom';
    startX: number;
    startY: number;
    initVal: number;
    beforeSnap: NonNullable<typeof project>;
  } | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const overlay = overlayRef.current;
    if (!canvas) return;
    const renderer = new VideoRenderer(canvas);
    rendererRef.current = renderer;
    playback.attachRenderer(renderer, overlay);

    return () => {
      playback.attachRenderer(null, null);
      renderer.dispose();
      rendererRef.current = null;
    };
  }, [playback]);

  useEffect(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    const overlay = overlayRef.current;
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

      const roundW = Math.round(cssW);
      const roundH = Math.round(cssH);
      setCanvasCssSize({ w: roundW, h: roundH });

      canvas.style.width = `${roundW}px`;
      canvas.style.height = `${roundH}px`;
      if (overlay) {
        overlay.style.width = `${roundW}px`;
        overlay.style.height = `${roundH}px`;
      }

      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      if (overlay && (overlay.width !== targetW || overlay.height !== targetH)) {
        overlay.width = targetW;
        overlay.height = targetH;
      }
      playback.renderCurrentFrame();
    };

    updateCanvasSize();
    const ro = new ResizeObserver(updateCanvasSize);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [project, mediaMap, activeDrawer, isFullscreenPreview, playback]);

  useEffect(() => {
    playback.updateScene(project, mediaMap);
  }, [project, mediaMap, playback]);

  const selectedClip = project?.clips.find((c) => c.id === selectedClipId);
  const showCompareBtn =
    !!project &&
    (project.hasGlobalAdjustmentLayer ||
      (project.adjustmentClips || []).length > 0 ||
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

  const startCropEdge = (
    e: React.PointerEvent<HTMLDivElement>,
    edge: 'left' | 'right' | 'top' | 'bottom',
  ) => {
    if (!project || !selectedClip) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    cropDragRef.current = {
      edge,
      startX: e.clientX,
      startY: e.clientY,
      initVal: selectedClip.crop?.[edge] ?? 0,
      beforeSnap: structuredClone(project),
    };
  };

  const moveCropEdge = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = cropDragRef.current;
    if (!drag || !selectedClip) return;
    e.stopPropagation();
    const dx = (e.clientX - drag.startX) / Math.max(80, canvasCssSize.w);
    const dy = (e.clientY - drag.startY) / Math.max(80, canvasCssSize.h);
    let nextVal = drag.initVal;
    if (drag.edge === 'left') nextVal = drag.initVal + dx;
    else if (drag.edge === 'right') nextVal = drag.initVal - dx;
    else if (drag.edge === 'top') nextVal = drag.initVal + dy;
    else if (drag.edge === 'bottom') nextVal = drag.initVal - dy;

    updateClipCrop(selectedClip.id, {
      [drag.edge]: Math.max(0, Math.min(0.45, Number(nextVal.toFixed(3)))),
      preset: 'free',
    });
  };

  const endCropEdge = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = cropDragRef.current;
    if (!drag) return;
    e.stopPropagation();
    commitHistorySnapshot(drag.beforeSnap);
    cropDragRef.current = null;
  };

  return (
    <div
      ref={stageRef}
      style={{
        flex: 1,
        minHeight: 140,
        background: '#000000',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          position: 'relative',
          width: canvasCssSize.w,
          height: canvasCssSize.h,
        }}
      >
        <canvas
          ref={canvasRef}
          data-testid="preview-canvas"
          onClick={() => playback.togglePlay()}
          style={{
            display: 'block',
            borderRadius: 4,
            background: '#000000',
            boxShadow: '0 0 0 1px rgba(255,255,255,0.06)',
            cursor: 'pointer',
          }}
        />
        <canvas
          ref={overlayRef}
          style={{
            position: 'absolute',
            inset: 0,
            pointerEvents: 'none',
            borderRadius: 4,
          }}
        />

        {/* Interactive Crop Guides when Recortar drawer is open */}
        {activeDrawer === 'crop' && selectedClip && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              border: '2px solid #00E5DF',
              borderRadius: 4,
              pointerEvents: 'none',
            }}
          >
            {/* Rule of thirds grid */}
            <div style={{ position: 'absolute', left: '33.3%', top: 0, bottom: 0, width: 1, background: 'rgba(255,255,255,0.22)' }} />
            <div style={{ position: 'absolute', left: '66.6%', top: 0, bottom: 0, width: 1, background: 'rgba(255,255,255,0.22)' }} />
            <div style={{ position: 'absolute', top: '33.3%', left: 0, right: 0, height: 1, background: 'rgba(255,255,255,0.22)' }} />
            <div style={{ position: 'absolute', top: '66.6%', left: 0, right: 0, height: 1, background: 'rgba(255,255,255,0.22)' }} />

            {/* 4 Draggable Edge Handles */}
            {(['left', 'right', 'top', 'bottom'] as const).map((edge) => {
              const isHoriz = edge === 'left' || edge === 'right';
              return (
                <div
                  key={edge}
                  onPointerDown={(e) => startCropEdge(e, edge)}
                  onPointerMove={moveCropEdge}
                  onPointerUp={endCropEdge}
                  onPointerCancel={endCropEdge}
                  style={{
                    position: 'absolute',
                    pointerEvents: 'auto',
                    touchAction: 'none',
                    cursor: isHoriz ? 'ew-resize' : 'ns-resize',
                    background: '#00E5DF',
                    borderRadius: 999,
                    ...(edge === 'left'
                      ? { left: -6, top: '50%', width: 8, height: 34, transform: 'translateY(-50%)' }
                      : edge === 'right'
                        ? { right: -6, top: '50%', width: 8, height: 34, transform: 'translateY(-50%)' }
                        : edge === 'top'
                          ? { top: -6, left: '50%', width: 34, height: 8, transform: 'translateX(-50%)' }
                          : { bottom: -6, left: '50%', width: 34, height: 8, transform: 'translateX(-50%)' }),
                  }}
                />
              );
            })}
          </div>
        )}
      </div>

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
