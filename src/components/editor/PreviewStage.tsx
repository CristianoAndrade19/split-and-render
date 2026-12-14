import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Move, RotateCw, SplitSquareHorizontal } from 'lucide-react';
import { hasAnyAdjustment } from '../../constants/adjustments';
import { resolveAspectNumber } from '../../engine/export/exportSettings';
import {
  MAX_KEYFRAME_ZOOM,
  getClipDuration,
  keyframePoseToViewportRect,
  resizeViewportRectFromCorner,
  resolveEditableKeyframePose,
  viewportRectToKeyframePose,
  type KeyframeViewportRect,
} from '../../engine/math/timelineOps';
import type { PlaybackController } from '../../engine/playback/PlaybackController';
import {
  VideoRenderer,
  computePreview480pDimensions,
} from '../../engine/webgl/VideoRenderer';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import type { MaskConfig } from '../../types/editor';

interface PreviewStageProps {
  playback: PlaybackController;
}

export const PreviewStage: React.FC<PreviewStageProps> = ({ playback }) => {
  const project = useEditorStore(getActiveProjectFromStore);
  const mediaMap = useEditorStore((s) => s.mediaMap);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const selectedLayer = useEditorStore((s) => s.selectedLayer);
  const activeDrawer = useEditorStore((s) => s.activeDrawer);
  const maskTarget = useEditorStore((s) => s.maskTarget);
  const showMaskOverlay = useEditorStore((s) => s.showMaskOverlay);
  const keyframeViewMode = useEditorStore((s) => s.keyframeViewMode);
  const isFullscreenPreview = useEditorStore((s) => s.isFullscreenPreview);
  const setIsFullscreenPreview = useEditorStore((s) => s.setIsFullscreenPreview);
  const updateClipCrop = useEditorStore((s) => s.updateClipCrop);
  const upsertClipKeyframe = useEditorStore((s) => s.upsertClipKeyframe);
  const updateActiveMask = useEditorStore((s) => s.updateActiveMask);
  const updateOverlayClip = useEditorStore((s) => s.updateOverlayClip);
  const commitHistorySnapshot = useEditorStore((s) => s.commitHistorySnapshot);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoStageRef = useRef<HTMLDivElement | null>(null);
  const colorOverlayRef = useRef<HTMLDivElement | null>(null);
  const effectOverlayRef = useRef<HTMLDivElement | null>(null);
  const vignetteOverlayRef = useRef<HTMLDivElement | null>(null);
  const flashOverlayRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<VideoRenderer | null>(null);

  const [comparing, setComparing] = useState(false);
  const [renderMode, setRenderMode] = useState<'hardware' | 'webgl'>(playback.getRenderMode());
  const [turboMode, setTurboMode] = useState(playback.getTurboMode());
  const [isPlaying, setIsPlaying] = useState(playback.getIsPlaying());
  const [playheadSec, setPlayheadSec] = useState(playback.getTime());
  const [canvasCssSize, setCanvasCssSize] = useState({ w: 200, h: 356 });

  const cropDragRef = useRef<{
    edge: 'left' | 'right' | 'top' | 'bottom';
    startX: number;
    startY: number;
    initVal: number;
    beforeSnap: NonNullable<typeof project>;
  } | null>(null);

  const maskDragRef = useRef<{
    mode: 'move' | 'rotate';
    startX: number;
    startY: number;
    initX: number;
    initY: number;
    centerClientX: number;
    centerClientY: number;
    beforeSnap: NonNullable<typeof project>;
  } | null>(null);

  const overlayDragRef = useRef<{
    overlayId: string;
    startX: number;
    startY: number;
    initX: number;
    initY: number;
    beforeSnap: NonNullable<typeof project>;
  } | null>(null);

  const kfPointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const kfDragRef = useRef<{
    mode: 'move-rect' | 'corner' | 'pan-preview' | 'pinch';
    corner?: 'nw' | 'ne' | 'sw' | 'se';
    clipId: string;
    kfTime: number;
    kfId?: string;
    easing: 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out';
    rotationDeg: number;
    startX: number;
    startY: number;
    moved: boolean;
    initRect: KeyframeViewportRect;
    initPinchDist: number;
    initMidX: number;
    initMidY: number;
    beforeSnap: NonNullable<typeof project>;
  } | null>(null);

  const previewAspect = useMemo(() => project ? resolveAspectNumber(project.aspectRatio, project, mediaMap) : null,
    [project?.aspectRatio, project?.clips, mediaMap]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const overlay = overlayRef.current;
    const videoStage = videoStageRef.current;
    const colorOverlay = colorOverlayRef.current;
    const effectOverlay = effectOverlayRef.current;
    const vignetteOverlay = vignetteOverlayRef.current;
    const flashOverlay = flashOverlayRef.current;
    if (!canvas) return;
    const renderer = new VideoRenderer(canvas);
    rendererRef.current = renderer;
    playback.attachVideoStage(
      videoStage,
      flashOverlay,
      canvas,
      colorOverlay,
      vignetteOverlay,
      effectOverlay,
    );
    playback.attachRenderer(renderer, overlay);
    const unsubMode = playback.subscribeRenderMode((mode, turbo) => {
      setRenderMode(mode);
      setTurboMode(turbo);
    });
    const unsubTime = playback.subscribe((_, playing) => {
      setIsPlaying(playing);
    });

    return () => {
      unsubTime();
      unsubMode();
      playback.attachVideoStage(null, null, null, null, null, null);
      playback.attachRenderer(null, null);
      renderer.dispose();
      rendererRef.current = null;
    };
  }, [playback]);

  useEffect(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    const overlay = overlayRef.current;
    if (!stage || !canvas || previewAspect === null) return;

    const updateCanvasSize = () => {
      const rect = stage.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const aspect = previewAspect;
      const maxW = Math.max(120, rect.width - 12);
      const maxH = Math.max(120, rect.height - 8);

      let cssW = maxW;
      let cssH = cssW / aspect;
      if (cssH > maxH) {
        cssH = maxH;
        cssW = cssH * aspect;
      }

      const dpr = Math.min(2, window.devicePixelRatio || 1);
      // Strict 480p cap for live playback fluidity (export remains full chosen 1080p60)
      const { width: targetW, height: targetH } = computePreview480pDimensions(
        aspect,
        cssW * dpr,
        cssH * dpr,
      );

      const roundW = Math.round(cssW);
      const roundH = Math.round(cssH);
      setCanvasCssSize((previous) => previous.w === roundW && previous.h === roundH
        ? previous : { w: roundW, h: roundH });

      canvas.style.width = `${roundW}px`;
      canvas.style.height = `${roundH}px`;
      if (overlay) {
        overlay.style.width = `${roundW}px`;
        overlay.style.height = `${roundH}px`;
      }

      rendererRef.current?.setPreviewSize(targetW, targetH);
      if (overlay && (overlay.width !== targetW || overlay.height !== targetH)) {
        overlay.width = targetW;
        overlay.height = targetH;
      }
      playback.markVisualDirty();
      if (!playback.getIsPlaying()) playback.renderCurrentFrame();
    };

    updateCanvasSize();
    const ro = new ResizeObserver(updateCanvasSize);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [previewAspect, activeDrawer, isFullscreenPreview, playback]);

  useEffect(() => {
    playback.updateScene(project, mediaMap);
  }, [project, mediaMap, playback]);

  useEffect(() => {
    if (activeDrawer !== 'keyframes') return;
    setPlayheadSec(playback.getTime());
    let lastUpdate = 0;
    return playback.subscribe((t, playing) => {
      const now = performance.now();
      if (!playing || now - lastUpdate >= 66) {
        lastUpdate = now;
        setPlayheadSec(t);
      }
    });
  }, [playback, activeDrawer]);

  useEffect(() => {
    playback.setShowMaskOverlay(activeDrawer === 'mask' && showMaskOverlay);
  }, [activeDrawer, showMaskOverlay, playback]);

  useEffect(() => {
    playback.setBypassKeyframeTransform(
      activeDrawer === 'keyframes' && keyframeViewMode === 'frame' && !isPlaying,
    );
    return () => {
      playback.setBypassKeyframeTransform(false);
    };
  }, [activeDrawer, keyframeViewMode, isPlaying, playback]);

  const activeMask: MaskConfig | null = useMemo(() => {
    if (!project || activeDrawer !== 'mask') return null;
    if (maskTarget === 'overlay' && selectedLayer?.kind === 'overlay') {
      return (project.overlayClips || []).find((ov) => ov.id === selectedLayer.id)?.mask ?? null;
    }
    if (maskTarget === 'layer' && selectedLayer?.kind === 'adjustment') {
      return (project.adjustmentClips || []).find((l) => l.id === selectedLayer.id)?.mask ?? null;
    }
    if (maskTarget === 'clip' && selectedClipId) {
      return project.clips.find((c) => c.id === selectedClipId)?.mask ?? null;
    }
    return project.globalMask ?? null;
  }, [project, activeDrawer, maskTarget, selectedLayer, selectedClipId]);

  const selectedOverlay = useMemo(() => {
    if (!project || activeDrawer !== 'overlay' || selectedLayer?.kind !== 'overlay') return null;
    return (project.overlayClips || []).find((ov) => ov.id === selectedLayer.id) ?? null;
  }, [project, activeDrawer, selectedLayer]);

  // Direct hardware mode CSS background (matches Pass 2 solid/gradient/image background behind <video>)
  const directBgStyle = useMemo<React.CSSProperties>(() => {
    const bg = project?.canvasBackground;
    if (!bg || bg.mode === 'black' || bg.mode === 'blur') return { background: '#000000' };
    if (bg.mode === 'color') return { background: bg.color || '#000000' };
    if (bg.mode === 'gradient') {
      return {
        background: `linear-gradient(${bg.gradientAngleDeg ?? 135}deg, ${bg.color || '#0f172a'}, ${bg.gradientColor2 || '#1e1b4b'})`,
      };
    }
    if (bg.mode === 'image' && bg.imageMediaId && mediaMap[bg.imageMediaId]?.objectUrl) {
      return {
        backgroundImage: `url(${mediaMap[bg.imageMediaId].objectUrl})`,
        backgroundSize: 'cover',
        backgroundPosition: 'center',
      };
    }
    return { background: '#000000' };
  }, [project?.canvasBackground, mediaMap]);

  const selectedClip = project?.clips.find((c) => c.id === selectedClipId);
  const kfClipDur = selectedClip ? getClipDuration(selectedClip) : 0;
  const isKfStageVisible =
    activeDrawer === 'keyframes' && Boolean(selectedClip) && !isPlaying;
  const kfLocalTime = selectedClip
    ? Math.max(0, Math.min(kfClipDur, playheadSec - selectedClip.timelineStart))
    : 0;
  const kfEditState = isKfStageVisible && selectedClip
    ? resolveEditableKeyframePose(selectedClip.keyframes, kfLocalTime)
    : null;
  const kfViewRect = kfEditState ? keyframePoseToViewportRect(kfEditState.pose) : null;
  const showCompareBtn =
    !!project &&
    (project.hasGlobalAdjustmentLayer ||
      (project.adjustmentClips || []).length > 0 ||
      (project.overlayClips || []).some((ov) => ov.adjustments && hasAnyAdjustment(ov.adjustments)) ||
      (selectedClip ? hasAnyAdjustment(selectedClip.adjustments) : false) ||
      project.clips.some(
        (c) => hasAnyAdjustment(c.adjustments) || (c.effectPresets?.length ?? 0) > 0,
      ));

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

  // Interactive Lightroom Mask pin drag & rotation
  const startMaskDrag = (
    e: React.PointerEvent<HTMLDivElement>,
    mode: 'move' | 'rotate',
  ) => {
    if (!project || !activeMask) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const canvasRect = canvasRef.current?.getBoundingClientRect();
    const cx = canvasRect ? canvasRect.left + activeMask.x * canvasRect.width : e.clientX;
    const cy = canvasRect ? canvasRect.top + activeMask.y * canvasRect.height : e.clientY;
    maskDragRef.current = {
      mode,
      startX: e.clientX,
      startY: e.clientY,
      initX: activeMask.x,
      initY: activeMask.y,
      centerClientX: cx,
      centerClientY: cy,
      beforeSnap: structuredClone(project),
    };
  };

  const moveMaskDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = maskDragRef.current;
    if (!drag) return;
    e.stopPropagation();
    if (drag.mode === 'move') {
      const dx = (e.clientX - drag.startX) / Math.max(80, canvasCssSize.w);
      const dy = (e.clientY - drag.startY) / Math.max(80, canvasCssSize.h);
      updateActiveMask({
        x: Math.max(0, Math.min(1, Number((drag.initX + dx).toFixed(3)))),
        y: Math.max(0, Math.min(1, Number((drag.initY + dy).toFixed(3)))),
      });
    } else {
      const ang =
        (Math.atan2(e.clientY - drag.centerClientY, e.clientX - drag.centerClientX) * 180) /
          Math.PI +
        90;
      let norm = ((ang + 180) % 360) - 180;
      if (norm < -180) norm += 360;
      updateActiveMask({ angleDeg: Math.round(norm) });
    }
  };

  const endMaskDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = maskDragRef.current;
    if (!drag) return;
    e.stopPropagation();
    commitHistorySnapshot(drag.beforeSnap);
    maskDragRef.current = null;
  };

  // Interactive Overlay (PiP) drag on preview
  const startOverlayDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!project || !selectedOverlay) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    overlayDragRef.current = {
      overlayId: selectedOverlay.id,
      startX: e.clientX,
      startY: e.clientY,
      initX: selectedOverlay.x,
      initY: selectedOverlay.y,
      beforeSnap: structuredClone(project),
    };
  };

  const moveOverlayDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = overlayDragRef.current;
    if (!drag) return;
    e.stopPropagation();
    const dx = (e.clientX - drag.startX) / Math.max(80, canvasCssSize.w);
    const dy = (e.clientY - drag.startY) / Math.max(80, canvasCssSize.h);
    updateOverlayClip(drag.overlayId, {
      x: Math.max(0, Math.min(1, Number((drag.initX + dx).toFixed(3)))),
      y: Math.max(0, Math.min(1, Number((drag.initY + dy).toFixed(3)))),
    });
  };

  const endOverlayDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = overlayDragRef.current;
    if (!drag) return;
    e.stopPropagation();
    commitHistorySnapshot(drag.beforeSnap);
    overlayDragRef.current = null;
  };

  // Direct Video Viewport & Pinch manipulation for Zoom / Keyframes
  const startKfInteraction = (
    e: React.PointerEvent<HTMLDivElement>,
    mode: 'move-rect' | 'corner' | 'pan-preview',
    corner?: 'nw' | 'ne' | 'sw' | 'se',
  ) => {
    if (!project || !selectedClip || !kfEditState || !kfViewRect) return;
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic pointers
    }
    kfPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (kfPointersRef.current.size === 2) {
      const pts = Array.from(kfPointersRef.current.values());
      const dist = Math.max(12, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      const midX = (pts[0].x + pts[1].x) * 0.5;
      const midY = (pts[0].y + pts[1].y) * 0.5;
      kfDragRef.current = {
        mode: 'pinch',
        clipId: selectedClip.id,
        kfTime: kfEditState.activeKf ? kfEditState.activeKf.time : kfLocalTime,
        kfId: kfEditState.activeKf?.id,
        easing: kfEditState.easing,
        rotationDeg: kfEditState.pose.rotationDeg || 0,
        startX: midX,
        startY: midY,
        moved: true,
        initRect: kfViewRect,
        initPinchDist: dist,
        initMidX: midX,
        initMidY: midY,
        beforeSnap: kfDragRef.current?.beforeSnap ?? structuredClone(project),
      };
      return;
    }

    if (kfPointersRef.current.size === 1) {
      kfDragRef.current = {
        mode,
        corner,
        clipId: selectedClip.id,
        kfTime: kfEditState.activeKf ? kfEditState.activeKf.time : kfLocalTime,
        kfId: kfEditState.activeKf?.id,
        easing: kfEditState.easing,
        rotationDeg: kfEditState.pose.rotationDeg || 0,
        startX: e.clientX,
        startY: e.clientY,
        moved: false,
        initRect: kfViewRect,
        initPinchDist: 1,
        initMidX: e.clientX,
        initMidY: e.clientY,
        beforeSnap: structuredClone(project),
      };
    }
  };

  const moveKfInteraction = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!kfPointersRef.current.has(e.pointerId)) return;
    kfPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const drag = kfDragRef.current;
    if (!drag) return;
    e.stopPropagation();

    const w = Math.max(80, canvasCssSize.w);
    const h = Math.max(80, canvasCssSize.h);

    if (drag.mode === 'pinch' && kfPointersRef.current.size >= 2) {
      const pts = Array.from(kfPointersRef.current.values());
      const dist = Math.max(12, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      const midX = (pts[0].x + pts[1].x) * 0.5;
      const midY = (pts[0].y + pts[1].y) * 0.5;
      const scaleFactor = dist / drag.initPinchDist;

      let nextZoom = drag.initRect.zoom;
      let dx = 0;
      let dy = 0;
      if (keyframeViewMode === 'frame') {
        // Spreading fingers enlarges the rectangle (zoom out toward 1x); pinching shrinks it (zoom in)!
        const nextSize = Math.max(1 / MAX_KEYFRAME_ZOOM, Math.min(1, drag.initRect.width * scaleFactor));
        nextZoom = 1 / nextSize;
        dx = (midX - drag.initMidX) / w;
        dy = (midY - drag.initMidY) / h;
      } else {
        // Direct preview pinch: spreading fingers zooms IN on video!
        nextZoom = Math.max(1, Math.min(MAX_KEYFRAME_ZOOM, drag.initRect.zoom * scaleFactor));
        dx = -(midX - drag.initMidX) / (w * drag.initRect.zoom);
        dy = -(midY - drag.initMidY) / (h * drag.initRect.zoom);
      }
      const next = viewportRectToKeyframePose(drag.initRect.cx + dx, drag.initRect.cy + dy, nextZoom, true);
      upsertClipKeyframe(
        drag.clipId,
        {
          id: drag.kfId,
          time: drag.kfTime,
          zoom: next.zoom,
          panX: next.panX,
          panY: next.panY,
          rotationDeg: drag.rotationDeg,
          easing: drag.easing,
        },
        false,
      );
      return;
    }

    if (drag.mode === 'pinch') return;

    const rawDxPx = e.clientX - drag.startX;
    const rawDyPx = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(rawDxPx, rawDyPx) > 3) {
      drag.moved = true;
    }
    if (!drag.moved) return;

    if (drag.mode === 'move-rect') {
      const dx = rawDxPx / w;
      const dy = rawDyPx / h;
      const next = viewportRectToKeyframePose(
        drag.initRect.cx + dx,
        drag.initRect.cy + dy,
        drag.initRect.zoom,
        true,
      );
      upsertClipKeyframe(
        drag.clipId,
        {
          id: drag.kfId,
          time: drag.kfTime,
          zoom: next.zoom,
          panX: next.panX,
          panY: next.panY,
          rotationDeg: drag.rotationDeg,
          easing: drag.easing,
        },
        false,
      );
      return;
    }

    if (drag.mode === 'corner' && drag.corner) {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const normX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const normY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
      const next = resizeViewportRectFromCorner(drag.initRect, drag.corner, normX, normY);
      upsertClipKeyframe(
        drag.clipId,
        {
          id: drag.kfId,
          time: drag.kfTime,
          zoom: next.zoom,
          panX: next.panX,
          panY: next.panY,
          rotationDeg: drag.rotationDeg,
          easing: drag.easing,
        },
        false,
      );
      return;
    }

    if (drag.mode === 'pan-preview') {
      // Dragging the zoomed video directly right reveals more of the left side of source (`cx` decreases)
      const dx = -(rawDxPx / w) / Math.max(1, drag.initRect.zoom);
      const dy = -(rawDyPx / h) / Math.max(1, drag.initRect.zoom);
      const next = viewportRectToKeyframePose(
        drag.initRect.cx + dx,
        drag.initRect.cy + dy,
        drag.initRect.zoom,
        true,
      );
      upsertClipKeyframe(
        drag.clipId,
        {
          id: drag.kfId,
          time: drag.kfTime,
          zoom: next.zoom,
          panX: next.panX,
          panY: next.panY,
          rotationDeg: drag.rotationDeg,
          easing: drag.easing,
        },
        false,
      );
    }
  };

  const endKfInteraction = (e: React.PointerEvent<HTMLDivElement>) => {
    kfPointersRef.current.delete(e.pointerId);
    const drag = kfDragRef.current;
    if (!drag) return;
    e.stopPropagation();
    if (kfPointersRef.current.size === 0) {
      if (drag.moved) {
        commitHistorySnapshot(drag.beforeSnap);
      } else if (drag.mode === 'pan-preview') {
        playback.togglePlay();
      }
      kfDragRef.current = null;
    }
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
        onClick={() => playback.togglePlay()}
        style={{
          position: 'relative',
          width: canvasCssSize.w,
          height: canvasCssSize.h,
          borderRadius: 4,
          overflow: 'hidden',
          boxShadow: '0 0 0 1px rgba(255,255,255,0.06)',
          cursor: 'pointer',
          ...directBgStyle,
        }}
      >
        {/* Native video stage for scenes that do not require shader composition. */}
        <div
          ref={videoStageRef}
          data-testid="direct-video-stage"
          style={{
            position: 'absolute',
            inset: 0,
            overflow: 'hidden',
            pointerEvents: 'none',
            zIndex: 1,
          }}
        />

        {/* DOM overlays used by native video composition. */}
        <div
          ref={colorOverlayRef}
          data-testid="color-overlay-layer"
          style={{
            position: 'absolute',
            inset: 0,
            pointerEvents: 'none',
            zIndex: 3,
            transform: 'translateZ(0)',
          }}
        />
        <div
          ref={effectOverlayRef}
          data-testid="effect-overlay-layer"
          style={{
            position: 'absolute',
            inset: 0,
            pointerEvents: 'none',
            zIndex: 3,
            transform: 'translateZ(0)',
          }}
        />
        <div
          ref={vignetteOverlayRef}
          style={{
            position: 'absolute',
            inset: 0,
            pointerEvents: 'none',
            zIndex: 3,
            transform: 'translateZ(0)',
          }}
        />

        {/* WebGL2 Full Shader Canvas (transparent when Hardware Direct Mode is active) */}
        <canvas
          ref={canvasRef}
          data-testid="preview-canvas"
          style={{
            position: 'relative',
            zIndex: 4,
            display: 'block',
            borderRadius: 4,
            background: '#000000',
            pointerEvents: 'none',
          }}
        />

        {/* Flash animation overlay for Direct Hardware Mode */}
        <div
          ref={flashOverlayRef}
          style={{
            position: 'absolute',
            inset: 0,
            pointerEvents: 'none',
            zIndex: 5,
            transform: 'translateZ(0)',
          }}
        />

        {/* 2D Subtitles / Text Overlay Canvas */}
        <canvas
          ref={overlayRef}
          style={{
            position: 'absolute',
            inset: 0,
            pointerEvents: 'none',
            borderRadius: 4,
            zIndex: 6,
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
              zIndex: 10,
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

        {/* Interactive Lightroom-style Mask Guide when Máscara drawer is open */}
        {activeDrawer === 'mask' && activeMask && activeMask.type !== 'none' && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              pointerEvents: 'none',
              overflow: 'hidden',
              borderRadius: 4,
              zIndex: 10,
            }}
          >
            <div
              style={{
                position: 'absolute',
                left: `${activeMask.x * 100}%`,
                top: `${activeMask.y * 100}%`,
                transform: `translate(-50%, -50%) rotate(${activeMask.angleDeg}deg)`,
                width:
                  activeMask.type === 'linear' || activeMask.type === 'split'
                    ? '140%'
                    : `${activeMask.width * 200}%`,
                height:
                  activeMask.type === 'linear'
                    ? 2
                    : activeMask.type === 'split'
                      ? `${activeMask.height * 200}%`
                      : `${activeMask.height * 200}%`,
                border:
                  activeMask.type === 'linear'
                    ? 'none'
                    : activeMask.type === 'split'
                      ? 'none'
                      : '1.5px dashed rgba(0, 229, 223, 0.92)',
                borderTop:
                  activeMask.type === 'linear' || activeMask.type === 'split'
                    ? '2px solid rgba(0, 229, 223, 0.95)'
                    : undefined,
                borderBottom:
                  activeMask.type === 'split'
                    ? '2px solid rgba(0, 229, 223, 0.95)'
                    : undefined,
                borderRadius: activeMask.type === 'radial' ? '50%' : 2,
                boxShadow:
                  activeMask.type === 'linear'
                    ? '0 0 8px rgba(0,229,223,0.65)'
                    : 'inset 0 0 0 1px rgba(0,0,0,0.45)',
              }}
            />
            {/* Draggable Center Pin */}
            <div
              onPointerDown={(e) => startMaskDrag(e, 'move')}
              onPointerMove={moveMaskDrag}
              onPointerUp={endMaskDrag}
              onPointerCancel={endMaskDrag}
              title="Arraste para mover a máscara"
              style={{
                position: 'absolute',
                left: `${activeMask.x * 100}%`,
                top: `${activeMask.y * 100}%`,
                transform: 'translate(-50%, -50%)',
                width: 28,
                height: 28,
                borderRadius: '50%',
                background: 'rgba(0, 229, 223, 0.92)',
                border: '2px solid #000',
                color: '#000',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                pointerEvents: 'auto',
                touchAction: 'none',
                cursor: 'move',
                boxShadow: '0 2px 10px rgba(0,0,0,0.65)',
              }}
            >
              <Move size={13} strokeWidth={2.6} />
            </div>
            {/* Draggable Rotation Handle */}
            <div
              onPointerDown={(e) => startMaskDrag(e, 'rotate')}
              onPointerMove={moveMaskDrag}
              onPointerUp={endMaskDrag}
              onPointerCancel={endMaskDrag}
              title="Arraste para girar a máscara"
              style={{
                position: 'absolute',
                left: `calc(${activeMask.x * 100}% + ${Math.sin((activeMask.angleDeg * Math.PI) / 180) * 44}px)`,
                top: `calc(${activeMask.y * 100}% - ${Math.cos((activeMask.angleDeg * Math.PI) / 180) * 44}px)`,
                transform: 'translate(-50%, -50%)',
                width: 22,
                height: 22,
                borderRadius: '50%',
                background: '#ffffff',
                border: '1.5px solid #000',
                color: '#000',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                pointerEvents: 'auto',
                touchAction: 'none',
                cursor: 'grab',
                boxShadow: '0 2px 8px rgba(0,0,0,0.6)',
              }}
            >
              <RotateCw size={11} strokeWidth={2.5} />
            </div>
          </div>
        )}

        {/* Interactive Zoom & Keyframe Viewport Rectangle (1x full source behind translucent mask) */}
        {isKfStageVisible && kfViewRect && keyframeViewMode === 'frame' && (
          <div
            data-testid="kf-viewport-stage"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => startKfInteraction(e, 'move-rect')}
            onPointerMove={moveKfInteraction}
            onPointerUp={endKfInteraction}
            onPointerCancel={endKfInteraction}
            style={{
              position: 'absolute',
              inset: 0,
              overflow: 'hidden',
              borderRadius: 4,
              zIndex: 11,
              touchAction: 'none',
            }}
          >
            <div
              data-testid="kf-viewport-rect"
              onPointerDown={(e) => startKfInteraction(e, 'move-rect')}
              onPointerMove={moveKfInteraction}
              onPointerUp={endKfInteraction}
              onPointerCancel={endKfInteraction}
              title="Arraste para posicionar o enquadramento; puxe os cantos para ajustar o zoom"
              style={{
                position: 'absolute',
                left: `${kfViewRect.left * 100}%`,
                top: `${kfViewRect.top * 100}%`,
                width: `${kfViewRect.width * 100}%`,
                height: `${kfViewRect.height * 100}%`,
                border: '2px solid #00E5DF',
                boxShadow: '0 0 0 9999px rgba(0, 0, 0, 0.56)',
                boxSizing: 'border-box',
                cursor: 'move',
                touchAction: 'none',
              }}
            >
              {/* Rule of thirds guides */}
              <div style={{ position: 'absolute', left: '33.33%', top: 0, bottom: 0, width: 1, background: 'rgba(255,255,255,0.22)', pointerEvents: 'none' }} />
              <div style={{ position: 'absolute', left: '66.66%', top: 0, bottom: 0, width: 1, background: 'rgba(255,255,255,0.22)', pointerEvents: 'none' }} />
              <div style={{ position: 'absolute', top: '33.33%', left: 0, right: 0, height: 1, background: 'rgba(255,255,255,0.22)', pointerEvents: 'none' }} />
              <div style={{ position: 'absolute', top: '66.66%', left: 0, right: 0, height: 1, background: 'rgba(255,255,255,0.22)', pointerEvents: 'none' }} />

              {/* Center crosshair + zoom readout */}
              <div
                style={{
                  position: 'absolute',
                  left: '50%',
                  top: '50%',
                  width: 12,
                  height: 12,
                  transform: 'translate(-50%, -50%)',
                  pointerEvents: 'none',
                }}
              >
                <div style={{ position: 'absolute', left: '50%', top: 0, bottom: 0, width: 1.5, background: '#00E5DF', transform: 'translateX(-50%)' }} />
                <div style={{ position: 'absolute', top: '50%', left: 0, right: 0, height: 1.5, background: '#00E5DF', transform: 'translateY(-50%)' }} />
              </div>

              <div
                className="tabular-nums"
                style={{
                  position: 'absolute',
                  top: 4,
                  left: '50%',
                  transform: 'translateX(-50%)',
                  background: 'rgba(0, 0, 0, 0.78)',
                  border: '1px solid rgba(0, 229, 223, 0.5)',
                  color: '#00E5DF',
                  borderRadius: 999,
                  padding: '1px 6px',
                  fontSize: 9.5,
                  fontWeight: 800,
                  pointerEvents: 'none',
                  whiteSpace: 'nowrap',
                }}
              >
                {kfViewRect.zoom.toFixed(2).replace(/\.00$/, '')}x
              </div>

              {/* 4 Interior Corner Handles (never clipped by overflow: hidden even at 1.0x) */}
              {(['nw', 'ne', 'sw', 'se'] as const).map((corner) => {
                const isNorth = corner === 'nw' || corner === 'ne';
                const isWest = corner === 'nw' || corner === 'sw';
                return (
                  <div
                    key={corner}
                    data-testid={`kf-handle-${corner}`}
                    onPointerDown={(e) => startKfInteraction(e, 'corner', corner)}
                    onPointerMove={moveKfInteraction}
                    onPointerUp={endKfInteraction}
                    onPointerCancel={endKfInteraction}
                    style={{
                      position: 'absolute',
                      top: isNorth ? 0 : undefined,
                      bottom: !isNorth ? 0 : undefined,
                      left: isWest ? 0 : undefined,
                      right: !isWest ? 0 : undefined,
                      width: 28,
                      height: 28,
                      cursor: corner === 'nw' || corner === 'se' ? 'nwse-resize' : 'nesw-resize',
                      touchAction: 'none',
                      zIndex: 3,
                      display: 'flex',
                      alignItems: isNorth ? 'flex-start' : 'flex-end',
                      justifyContent: isWest ? 'flex-start' : 'flex-end',
                      padding: 2,
                    }}
                  >
                    <div
                      style={{
                        width: 14,
                        height: 14,
                        borderTop: isNorth ? '3px solid #00E5DF' : undefined,
                        borderBottom: !isNorth ? '3px solid #00E5DF' : undefined,
                        borderLeft: isWest ? '3px solid #00E5DF' : undefined,
                        borderRight: !isWest ? '3px solid #00E5DF' : undefined,
                        borderRadius: corner === 'nw' ? '4px 0 0 0' : corner === 'ne' ? '0 4px 0 0' : corner === 'sw' ? '0 0 0 4px' : '0 0 4px 0',
                        filter: 'drop-shadow(0 1px 3px rgba(0,0,0,0.85))',
                      }}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Direct Zoomed Video Pan/Pinch Stage when in Prévia mode */}
        {isKfStageVisible && kfViewRect && keyframeViewMode === 'preview' && (
          <div
            data-testid="kf-direct-preview-stage"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => startKfInteraction(e, 'pan-preview')}
            onPointerMove={moveKfInteraction}
            onPointerUp={endKfInteraction}
            onPointerCancel={endKfInteraction}
            title="Arraste para mover o enquadramento ou use 2 dedos para zoom"
            style={{
              position: 'absolute',
              inset: 0,
              borderRadius: 4,
              border: '1.5px solid rgba(0, 229, 223, 0.55)',
              zIndex: 11,
              cursor: kfViewRect.zoom > 1.01 ? 'grab' : 'pointer',
              touchAction: 'none',
            }}
          />
        )}

        {/* Interactive Overlay (Sobreposição / PiP) Drag Box */}
        {activeDrawer === 'overlay' && selectedOverlay && (
          <div
            onPointerDown={startOverlayDrag}
            onPointerMove={moveOverlayDrag}
            onPointerUp={endOverlayDrag}
            onPointerCancel={endOverlayDrag}
            title="Arraste para mover a sobreposição"
            style={{
              position: 'absolute',
              left: `${selectedOverlay.x * 100}%`,
              top: `${selectedOverlay.y * 100}%`,
              width: `${Math.max(18, Math.min(95, selectedOverlay.scale * 100))}%`,
              height: `${Math.max(18, Math.min(95, selectedOverlay.scale * 100))}%`,
              transform: `translate(-50%, -50%) rotate(${selectedOverlay.rotationDeg}deg)`,
              border: '2px dashed #38bdf8',
              borderRadius: 6,
              background: 'rgba(56, 189, 248, 0.08)',
              pointerEvents: 'auto',
              touchAction: 'none',
              cursor: 'move',
              zIndex: 10,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <div
              style={{
                width: 24,
                height: 24,
                borderRadius: '50%',
                background: 'rgba(56, 189, 248, 0.92)',
                color: '#000',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                boxShadow: '0 2px 8px rgba(0,0,0,0.6)',
              }}
            >
              <Move size={12} strokeWidth={2.6} />
            </div>
          </div>
        )}
      </div>

      {/* Turbo lowers the preview shader resolution while retaining every edit. */}
      <button
        type="button"
        data-testid="preview-480p-badge"
        onClick={(e) => {
          e.stopPropagation();
          playback.setTurboMode(!turboMode);
        }}
        title={
          turboMode
            ? 'Turbo ativo: reduz a resolução interna durante a reprodução e mantém efeitos, máscaras e sobreposições. Pausa e exportação mantêm sua resolução. Toque para voltar ao Auto.'
            : 'Ativar Turbo: resolução interna menor para reduzir o custo da prévia, preservando todas as edições. A fluidez depende do dispositivo e do vídeo.'
        }
        style={{
          position: 'absolute',
          left: 10,
          top: 8,
          background: turboMode ? 'rgba(16, 185, 129, 0.22)' : 'rgba(18, 18, 22, 0.78)',
          border: turboMode
            ? '1px solid rgba(52, 211, 153, 0.65)'
            : '1px solid rgba(255, 255, 255, 0.14)',
          borderRadius: 999,
          padding: '3px 8px',
          fontSize: 9.5,
          fontWeight: 800,
          color: turboMode ? '#6ee7b7' : '#d1d5db',
          letterSpacing: '0.03em',
          cursor: 'pointer',
          backdropFilter: 'blur(6px)',
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
        }}
      >
        {turboMode ? (
          <>
            <span>⚡ TURBO</span>
            <span style={{ color: '#34d399' }}>{isPlaying ? 'PRÉVIA LEVE' : 'PAUSADO'}</span>
          </>
        ) : renderMode === 'hardware' ? (
          <>
            <span>DIRETO</span>
            <span style={{ color: '#34d399' }}>VÍDEO</span>
          </>
        ) : !isPlaying ? (
          <>
            <span>GPU</span>
            <span style={{ color: '#00E5DF' }}>PRÉVIA</span>
          </>
        ) : (
          <>
            <span>GPU</span>
            <span style={{ color: '#00E5DF' }}>AO VIVO</span>
            <span style={{ color: '#9ca3af', fontWeight: 600 }}>· ⚡Turbo</span>
          </>
        )}
      </button>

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
