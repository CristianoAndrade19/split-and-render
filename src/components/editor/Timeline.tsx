import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckSquare,
  Film,
  GripVertical,
  Layers,
  Maximize2,
  Music,
  Plus,
  ShieldCheck,
  Snowflake,
  Sparkles,
  Type,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  assignTimelineLanes,
  collectTimelineSnapTargets,
  computeFitTimelinePxPerSec,
  computeFreeLayerBlockBounds,
  computeTimelineTickStepSec,
  computeUniformTileDropIndex,
  computeUniformTileShiftPx,
  computeUniformTileStripLayout,
  getAudioClipDuration,
  getClipDuration,
  getOverlayClipDuration,
  getTotalProjectDuration,
  getTotalTimelineDuration,
  isClipWithBakedEffects,
  reorderVideoClipBlock,
  reorderVideoClips,
  snapMoveSpanToTargets,
  snapTimeToTargets,
  snapTrimSpanToTargets,
} from '../../engine/math/timelineOps';
import type { PlaybackController } from '../../engine/playback/PlaybackController';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import type { Project, SelectedLayerItem } from '../../types/editor';
import { formatTimeShort } from '../../utils/format';
import {
  createTimelineIntervalIndex,
  getVisibleReorderIndices,
  getVisibleTimelineCells,
  getVisibleTimelineLanes,
  resolveTimelineRenderWindow,
} from './timelineVirtualization';

interface TimelineProps {
  playback: PlaybackController;
}

const REORDER_TILE_W = 64;
const REORDER_TILE_H = 64;
const REORDER_TILE_GAP = 10;
const REORDER_TILE_PAD_X = 24;
const LONG_PRESS_REORDER_MS = 320;
const LONG_PRESS_MOVE_TOLERANCE_PX = 8;

interface UniformReorderState {
  pointerId: number;
  clipId: string;
  movingIds: string[];
  remainingClips: Project['clips'];
  fromIndex: number;
  toIndex: number;
  pointerLocalX: number;
  scrollX: number;
}

type ActiveDragOp =
  | {
      kind: 'video-trim';
      clipId: string;
      edge: 'start' | 'end';
      startX: number;
      initTrimStart: number;
      initTrimEnd: number;
      beforeSnapshot: Project;
    }
  | {
      kind: 'overlay-trim';
      clipId: string;
      edge: 'start' | 'end';
      startX: number;
      initStart: number;
      initTrimStart: number;
      initTrimEnd: number;
      beforeSnapshot: Project;
    }
  | {
      kind: 'overlay-move';
      clipId: string;
      startX: number;
      initStart: number;
      moved: boolean;
      beforeSnapshot: Project;
    }
  | {
      kind: 'adj-trim';
      clipId: string;
      edge: 'start' | 'end';
      startX: number;
      initStart: number;
      initDuration: number;
      beforeSnapshot: Project;
    }
  | {
      kind: 'adj-move';
      clipId: string;
      startX: number;
      initStart: number;
      moved: boolean;
      beforeSnapshot: Project;
    }
  | {
      kind: 'audio-trim';
      clipId: string;
      edge: 'start' | 'end';
      startX: number;
      initStart: number;
      initTrimStart: number;
      initTrimEnd: number;
      beforeSnapshot: Project;
    }
  | {
      kind: 'audio-move';
      clipId: string;
      startX: number;
      initStart: number;
      moved: boolean;
      beforeSnapshot: Project;
    }
  | {
      kind: 'text-trim';
      clipId: string;
      edge: 'start' | 'end';
      startX: number;
      initStart: number;
      initDuration: number;
      beforeSnapshot: Project;
    }
  | {
      kind: 'text-move';
      clipId: string;
      startX: number;
      initStart: number;
      moved: boolean;
      beforeSnapshot: Project;
    }
  | {
      kind: 'multi-free-move';
      tappedItem: SelectedLayerItem;
      items: SelectedLayerItem[];
      initStarts: Record<string, number>;
      blockMinStart: number;
      blockDuration: number;
      excludeSet: Set<string>;
      startX: number;
      moved: boolean;
      beforeSnapshot: Project;
    };

export const Timeline: React.FC<TimelineProps> = ({ playback }) => {
  const project = useEditorStore(getActiveProjectFromStore);
  return project ? <ProjectTimeline key={project.id} project={project} playback={playback} /> : null;
};

const ProjectTimeline: React.FC<TimelineProps & { project: Project }> = ({ playback, project }) => {
  const mediaMap = useEditorStore((s) => s.mediaMap);
  const selectedLayer = useEditorStore((s) => s.selectedLayer);
  const multiSelectMode = useEditorStore((s) => s.multiSelectMode);
  const multiSelectedLayers = useEditorStore((s) => s.multiSelectedLayers);
  const pxPerSec = useEditorStore((s) => s.pxPerSec);

  const selectClip = useEditorStore((s) => s.selectClip);
  const selectLayer = useEditorStore((s) => s.selectLayer);
  const setMultiSelectMode = useEditorStore((s) => s.setMultiSelectMode);
  const toggleMultiSelectItem = useEditorStore((s) => s.toggleMultiSelectItem);
  const setPxPerSec = useEditorStore((s) => s.setPxPerSec);
  const trimClipAbsolute = useEditorStore((s) => s.trimClipAbsolute);
  const reorderClips = useEditorStore((s) => s.reorderClips);
  const reorderSelectedClipBlock = useEditorStore((s) => s.reorderSelectedClipBlock);
  const openTransitionForClip = useEditorStore((s) => s.openTransitionForClip);
  const trimOverlayClipAbsolute = useEditorStore((s) => s.trimOverlayClipAbsolute);
  const moveOverlayClipAbsolute = useEditorStore((s) => s.moveOverlayClipAbsolute);
  const setAdjustmentClipSpan = useEditorStore((s) => s.setAdjustmentClipSpan);
  const moveAdjustmentClipAbsolute = useEditorStore((s) => s.moveAdjustmentClipAbsolute);
  const trimAudioClipAbsolute = useEditorStore((s) => s.trimAudioClipAbsolute);
  const moveAudioClipAbsolute = useEditorStore((s) => s.moveAudioClipAbsolute);
  const setTextClipSpan = useEditorStore((s) => s.setTextClipSpan);
  const moveTextClipAbsolute = useEditorStore((s) => s.moveTextClipAbsolute);
  const moveFreeLayerBlockAbsolute = useEditorStore((s) => s.moveFreeLayerBlockAbsolute);
  const commitHistorySnapshot = useEditorStore((s) => s.commitHistorySnapshot);
  const showToast = useEditorStore((s) => s.showToast);
  const toggleGlobalMuted = useEditorStore((s) => s.toggleGlobalMuted);
  const setShowMediaPicker = useEditorStore((s) => s.setShowMediaPicker);
  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const addAdjustmentLayerAt = useEditorStore((s) => s.addAdjustmentLayerAt);
  const addTextClipAt = useEditorStore((s) => s.addTextClipAt);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(390);
  const [renderWindow, setRenderWindow] = useState(() =>
    resolveTimelineRenderWindow(null, playback.getTime(), 390, pxPerSec),
  );
  const visibleWindow = resolveTimelineRenderWindow(renderWindow, playback.getTime(), containerWidth, pxPerSec);
  const renderWindowRef = useRef(visibleWindow);
  renderWindowRef.current = visibleWindow;
  const tracksViewportRef = useRef<HTMLDivElement | null>(null);
  const tracksScrollTopRef = useRef(0);
  const [verticalWindow, setVerticalWindow] = useState({ start: -128, end: 436 });
  const verticalWindowRef = useRef(verticalWindow);
  const [pinnedClipId, setPinnedClipId] = useState<string | null>(null);
  const [uniformReorder, setUniformReorder] = useState<UniformReorderState | null>(null);
  const [activeSnapSec, setActiveSnapSec] = useState<number | null>(null);
  const lastSnapSecRef = useRef<number | null>(null);

  // Direct GPU-composited refs for 60fps zero-re-render timeline scrolling during playback!
  const stripRefs = useRef<(HTMLDivElement | null)[]>([]);
  const centerOffsetRef = useRef(195);
  const pxPerSecRef = useRef(pxPerSec);
  const uniformReorderRef = useRef<UniformReorderState | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressCandidateRef = useRef<{
    pointerId: number;
    clipId: string;
    clipIdx: number;
    startX: number;
    startY: number;
  } | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const suppressClickUntilRef = useRef<number>(0);
  centerOffsetRef.current = containerWidth / 2;
  pxPerSecRef.current = pxPerSec;

  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const panStateRef = useRef<{
    startX: number;
    startTime: number;
    moved: boolean;
  } | null>(null);
  const pinchStartRef = useRef<{ dist: number; pxPerSec: number } | null>(null);
  const dragOpRef = useRef<ActiveDragOp | null>(null);

  const applyTrackTransform = (timeSec: number) => {
    const offsetPx = centerOffsetRef.current - timeSec * pxPerSecRef.current;
    const tx = `translate3d(${offsetPx.toFixed(2)}px, 0, 0)`;
    const strips = stripRefs.current;
    for (let i = 0; i < strips.length; i++) {
      const el = strips[i];
      if (el) el.style.transform = tx;
    }
  };

  useEffect(() => {
    return playback.subscribe((t) => {
      applyTrackTransform(t);
      // Normal frames only move the strips. React updates when entering the overscan buffer.
      const next = resolveTimelineRenderWindow(
        renderWindowRef.current, t, centerOffsetRef.current * 2, pxPerSecRef.current,
      );
      if (next !== renderWindowRef.current) {
        renderWindowRef.current = next;
        setRenderWindow(next);
      }
    });
  }, [playback]);

  useLayoutEffect(() => {
    applyTrackTransform(playback.getTime());
  });

  useLayoutEffect(() => {
    setRenderWindow(renderWindowRef.current);
  }, [containerWidth, pxPerSec]);

  const updateVerticalWindow = (el: HTMLDivElement) => {
    const top = el.scrollTop;
    const bottom = top + el.clientHeight;
    tracksScrollTopRef.current = top;
    const current = verticalWindowRef.current;
    if (top < current.start + 64 || bottom > current.end - 64) {
      const next = { start: top - 128, end: bottom + 128 };
      verticalWindowRef.current = next;
      setVerticalWindow(next);
    }
  };

  const isReordering = uniformReorder !== null;
  useLayoutEffect(() => {
    const el = tracksViewportRef.current;
    if (!el) return;
    el.scrollTop = tracksScrollTopRef.current;
    updateVerticalWindow(el);
    const ro = new ResizeObserver(() => updateVerticalWindow(el));
    ro.observe(el);
    return () => ro.disconnect();
  }, [isReordering]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => setContainerWidth(el.clientWidth || 390);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressCandidateRef.current = null;
  };

  const stopAutoScroll = () => {
    if (autoScrollRafRef.current !== null) {
      cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      clearLongPress();
      stopAutoScroll();
    };
  }, []);

  const totalDuration = useMemo(
    () => (project ? getTotalProjectDuration(project) : 0),
    [project],
  );
  const videoTrackEnd = useMemo(
    () => (project ? getTotalTimelineDuration(project.clips) : 0),
    [project],
  );

  const tickStepSec = computeTimelineTickStepSec(pxPerSec);
  const ticks = useMemo(() => {
    const arr: { t: number; major: boolean }[] = [];
    const maxT = Math.max(8, Math.ceil(totalDuration + Math.max(4, tickStepSec)));
    const startSec = Math.max(0, Math.floor(visibleWindow.start / tickStepSec) * tickStepSec);
    const endSec = Math.min(maxT, Math.ceil(visibleWindow.end / tickStepSec) * tickStepSec);
    for (let t = startSec; t <= endSec + 0.001; t += tickStepSec) {
      const rounded = Number(t.toFixed(2));
      const major = Math.round(rounded / tickStepSec) % 2 === 0;
      arr.push({ t: rounded, major });
    }
    return arr;
  }, [totalDuration, tickStepSec, visibleWindow.start, visibleWindow.end]);

  const centerOffsetPx = containerWidth / 2;
  const initialTrackTransform = `translate3d(${(centerOffsetPx - playback.getTime() * pxPerSec).toFixed(2)}px, 0, 0)`;

  const selectedKeySet = useMemo(
    () => new Set(multiSelectedLayers.map((x) => `${x.kind}:${x.id}`)),
    [multiSelectedLayers],
  );
  const selectedVideoIdSet = useMemo(
    () => new Set(multiSelectedLayers.filter((x) => x.kind === 'video').map((x) => x.id)),
    [multiSelectedLayers],
  );
  const selectedFreeItems = useMemo(
    () => multiSelectedLayers.filter((x) => x.kind !== 'video'),
    [multiSelectedLayers],
  );

  const enterUniformReorder = (
    clipId: string,
    clipIdx: number,
    clientX: number,
    pointerId: number,
  ) => {
    if (project.clips.length < 2) return;
    const el = containerRef.current;
    if (!el) return;

    const isBlockReorder = selectedVideoIdSet.has(clipId) && selectedVideoIdSet.size >= 2;
    const movingIds = isBlockReorder
      ? project.clips.filter((c) => selectedVideoIdSet.has(c.id)).map((c) => c.id)
      : [clipId];
    const movingSet = new Set(movingIds);
    const remainingClips = project.clips.filter((c) => !movingSet.has(c.id));
    if (remainingClips.length === 0) {
      showToast('Todos os clipes já estão no bloco');
      return;
    }

    clearLongPress();
    panStateRef.current = null;
    pinchStartRef.current = null;
    if (playback.getIsPlaying()) playback.pause();
    if (!isBlockReorder) {
      selectClip(clipId);
    }

    const firstMovingIdx = project.clips.findIndex((c) => movingSet.has(c.id));
    const initialSlot = isBlockReorder
      ? project.clips.slice(0, firstMovingIdx).filter((c) => !movingSet.has(c.id)).length
      : clipIdx;
    const tileCount = isBlockReorder ? remainingClips.length + 1 : project.clips.length;

    const rect = el.getBoundingClientRect();
    const w = rect.width || containerWidth || 390;
    const pointerLocalX = Math.max(0, Math.min(w, clientX - rect.left));
    const layout = computeUniformTileStripLayout(
      tileCount,
      w,
      REORDER_TILE_W,
      REORDER_TILE_GAP,
      REORDER_TILE_PAD_X,
    );
    const idealScrollX =
      layout.baseOffsetX + initialSlot * layout.stride + REORDER_TILE_W * 0.5 - pointerLocalX;
    const initialScrollX = Math.max(0, Math.min(layout.maxScrollX, idealScrollX));

    const nextState: UniformReorderState = {
      pointerId,
      clipId,
      movingIds,
      remainingClips,
      fromIndex: initialSlot,
      toIndex: initialSlot,
      pointerLocalX,
      scrollX: initialScrollX,
    };
    uniformReorderRef.current = nextState;
    setUniformReorder(nextState);
    try {
      navigator.vibrate?.(14);
    } catch {
      // ignore
    }
  };

  const ensureEdgeAutoScroll = () => {
    if (autoScrollRafRef.current !== null) return;
    const tick = () => {
      const cur = uniformReorderRef.current;
      const el = containerRef.current;
      if (!cur || !el) {
        autoScrollRafRef.current = null;
        return;
      }
      const w = el.clientWidth || containerWidth || 390;
      const edgeZone = 52;
      let deltaScroll = 0;
      if (cur.pointerLocalX < edgeZone) {
        deltaScroll = -Math.max(2, ((edgeZone - cur.pointerLocalX) / edgeZone) * 8);
      } else if (cur.pointerLocalX > w - edgeZone) {
        deltaScroll = Math.max(2, ((cur.pointerLocalX - (w - edgeZone)) / edgeZone) * 8);
      }
      if (deltaScroll === 0) {
        autoScrollRafRef.current = null;
        return;
      }
      const tileCount =
        cur.movingIds.length >= 2 ? cur.remainingClips.length + 1 : project.clips.length;
      const layout = computeUniformTileStripLayout(
        tileCount,
        w,
        REORDER_TILE_W,
        REORDER_TILE_GAP,
        REORDER_TILE_PAD_X,
      );
      const nextScrollX = Math.max(0, Math.min(layout.maxScrollX, cur.scrollX + deltaScroll));
      if (nextScrollX !== cur.scrollX) {
        const nextTo = computeUniformTileDropIndex(
          cur.pointerLocalX,
          layout.baseOffsetX,
          nextScrollX,
          REORDER_TILE_W,
          REORDER_TILE_GAP,
          tileCount,
        );
        if (nextTo !== cur.toIndex) {
          try {
            navigator.vibrate?.(6);
          } catch {
            // ignore
          }
        }
        const updated: UniformReorderState = {
          ...cur,
          scrollX: nextScrollX,
          toIndex: nextTo,
        };
        uniformReorderRef.current = updated;
        setUniformReorder(updated);
      }
      autoScrollRafRef.current = requestAnimationFrame(tick);
    };
    autoScrollRafRef.current = requestAnimationFrame(tick);
  };

  const handleContainerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('[data-trim-handle="true"]')) return;
    if ((e.target as HTMLElement).closest('button')) return;

    const gripEl = (e.target as HTMLElement).closest('[data-reorder-grip="true"]') as HTMLElement | null;
    if ((e.target as HTMLElement).closest('[data-layer-drag="true"]') && !gripEl) return;

    const el = containerRef.current;
    if (!el) return;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic or cancelled pointer ids
    }
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (gripEl && activePointersRef.current.size === 1 && project.clips.length > 1) {
      const idxAttr = gripEl.getAttribute('data-grip-idx');
      const idAttr = gripEl.getAttribute('data-grip-clip-id');
      const idx = idxAttr !== null ? Number(idxAttr) : -1;
      if (idAttr && idx >= 0 && idx < project.clips.length) {
        enterUniformReorder(idAttr, idx, e.clientX, e.pointerId);
        return;
      }
    }

    if (activePointersRef.current.size === 2) {
      clearLongPress();
      const pts = Array.from(activePointersRef.current.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      pinchStartRef.current = { dist: Math.max(10, dist), pxPerSec };
      panStateRef.current = null;
      return;
    }

    if (activePointersRef.current.size === 1) {
      if (playback.getIsPlaying()) playback.pause();
      panStateRef.current = {
        startX: e.clientX,
        startTime: playback.getTime(),
        moved: false,
      };

      const videoEl = (e.target as HTMLElement).closest('[data-video-clip-idx]') as HTMLElement | null;
      if (videoEl && project.clips.length > 1) {
        const idxAttr = videoEl.getAttribute('data-video-clip-idx');
        const clipIdAttr = videoEl.getAttribute('data-video-clip-id');
        const clipIdx = idxAttr !== null ? Number(idxAttr) : -1;
        if (clipIdAttr && clipIdx >= 0 && clipIdx < project.clips.length) {
          clearLongPress();
          longPressCandidateRef.current = {
            pointerId: e.pointerId,
            clipId: clipIdAttr,
            clipIdx,
            startX: e.clientX,
            startY: e.clientY,
          };
          const pid = e.pointerId;
          const cx = e.clientX;
          longPressTimerRef.current = window.setTimeout(() => {
            const cand = longPressCandidateRef.current;
            if (!cand || cand.pointerId !== pid) return;
            if (activePointersRef.current.size !== 1) return;
            enterUniformReorder(cand.clipId, cand.clipIdx, cx, pid);
          }, LONG_PRESS_REORDER_MS);
        }
      }
    }
  };

  const handleContainerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const activeReorder = uniformReorderRef.current;
    if (activeReorder && e.pointerId === activeReorder.pointerId) {
      const el = containerRef.current;
      const rect = el?.getBoundingClientRect();
      const w = rect?.width || containerWidth || 390;
      const pointerLocalX = Math.max(0, Math.min(w, e.clientX - (rect?.left ?? 0)));
      const tileCount =
        activeReorder.movingIds.length >= 2
          ? activeReorder.remainingClips.length + 1
          : project.clips.length;
      const layout = computeUniformTileStripLayout(
        tileCount,
        w,
        REORDER_TILE_W,
        REORDER_TILE_GAP,
        REORDER_TILE_PAD_X,
      );
      const nextTo = computeUniformTileDropIndex(
        pointerLocalX,
        layout.baseOffsetX,
        activeReorder.scrollX,
        REORDER_TILE_W,
        REORDER_TILE_GAP,
        tileCount,
      );
      if (nextTo !== activeReorder.toIndex) {
        try {
          navigator.vibrate?.(6);
        } catch {
          // ignore
        }
      }
      const updated: UniformReorderState = {
        ...activeReorder,
        pointerLocalX,
        toIndex: nextTo,
      };
      uniformReorderRef.current = updated;
      setUniformReorder(updated);

      if (pointerLocalX < 52 || pointerLocalX > w - 52) {
        ensureEdgeAutoScroll();
      } else {
        stopAutoScroll();
      }
      return;
    }

    if (!activePointersRef.current.has(e.pointerId)) return;
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (
      longPressCandidateRef.current &&
      e.pointerId === longPressCandidateRef.current.pointerId
    ) {
      const dist = Math.hypot(
        e.clientX - longPressCandidateRef.current.startX,
        e.clientY - longPressCandidateRef.current.startY,
      );
      if (dist > LONG_PRESS_MOVE_TOLERANCE_PX) {
        clearLongPress();
      }
    }

    if (activePointersRef.current.size === 2 && pinchStartRef.current) {
      clearLongPress();
      const pts = Array.from(activePointersRef.current.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const ratio = Math.max(0.05, dist / pinchStartRef.current.dist);
      const scaleFactor = ratio < 1 ? Math.pow(ratio, 1.45) : Math.pow(ratio, 1.2);
      setPxPerSec(pinchStartRef.current.pxPerSec * scaleFactor);
      return;
    }

    if (activePointersRef.current.size === 1 && panStateRef.current) {
      const dx = e.clientX - panStateRef.current.startX;
      if (Math.abs(dx) > 3) {
        panStateRef.current.moved = true;
      }
      const nextTime = Math.max(
        0,
        Math.min(totalDuration, panStateRef.current.startTime - dx / pxPerSec),
      );
      playback.seek(nextTime);
    }
  };

  const handleContainerPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    clearLongPress();
    stopAutoScroll();
    activePointersRef.current.delete(e.pointerId);

    const activeReorder = uniformReorderRef.current;
    if (activeReorder && e.pointerId === activeReorder.pointerId) {
      uniformReorderRef.current = null;
      setUniformReorder(null);
      panStateRef.current = null;
      suppressClickUntilRef.current = performance.now() + 260;
      if (activeReorder.movingIds.length >= 2) {
        const res = reorderVideoClipBlock(
          project.clips,
          activeReorder.movingIds,
          activeReorder.toIndex,
        );
        if (res.moved) {
          reorderSelectedClipBlock(activeReorder.toIndex);
          const movedAnchor = res.anchorClipId
            ? res.clips.find((c) => c.id === res.anchorClipId)
            : null;
          if (movedAnchor) {
            playback.seek(
              movedAnchor.timelineStart + Math.min(0.15, getClipDuration(movedAnchor) * 0.25),
            );
          }
        }
      } else if (activeReorder.toIndex !== activeReorder.fromIndex) {
        const previewReordered = reorderVideoClips(
          project.clips,
          activeReorder.fromIndex,
          activeReorder.toIndex,
        );
        reorderClips(activeReorder.fromIndex, activeReorder.toIndex);
        const moved = previewReordered[activeReorder.toIndex];
        if (moved) {
          playback.seek(moved.timelineStart + Math.min(0.15, getClipDuration(moved) * 0.25));
        }
      }
      return;
    }

    if (activePointersRef.current.size < 2) {
      pinchStartRef.current = null;
    }
    if (activePointersRef.current.size === 0 && panStateRef.current) {
      if (!panStateRef.current.moved) {
        const clickedClip = (e.target as HTMLElement).closest('[data-clip-id]');
        if (!clickedClip && !multiSelectMode) {
          selectLayer(null);
        }
      }
      panStateRef.current = null;
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      setPxPerSec(pxPerSec * (e.deltaY < 0 ? 1.18 : 0.82));
      return;
    }
    const deltaX = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    const nextTime = Math.max(0, Math.min(totalDuration, playback.getTime() + deltaX / pxPerSec));
    playback.seek(nextTime);
  };

  // Unified drag handlers for trim & move on all 4 layers
  const beginDragOp = (e: React.PointerEvent<HTMLElement>, op: ActiveDragOp) => {
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic or cancelled pointer ids
    }
    if (playback.getIsPlaying()) playback.pause();
    dragOpRef.current = op;
    setPinnedClipId(op.kind === 'multi-free-move' ? op.tappedItem.id : op.clipId);
  };

  const updateSnapGuide = (snappedTo: number | null) => {
    if (snappedTo !== lastSnapSecRef.current) {
      lastSnapSecRef.current = snappedTo;
      setActiveSnapSec(snappedTo);
      if (snappedTo !== null) {
        try {
          navigator.vibrate?.(7);
        } catch {
          // ignore
        }
      }
    }
  };

  const moveDragOp = (e: React.PointerEvent<HTMLElement>) => {
    const op = dragOpRef.current;
    if (!op) return;
    e.stopPropagation();
    const totalDx = e.clientX - op.startX;
    const totalDeltaSec = totalDx / pxPerSec;

    if (op.kind === 'video-trim') {
      updateSnapGuide(null);
      trimClipAbsolute(op.clipId, op.edge, op.initTrimStart, op.initTrimEnd, totalDeltaSec);
      return;
    }

    if (op.kind === 'multi-free-move') {
      if (Math.abs(totalDx) > 4) op.moved = true;
      if (op.moved) {
        const targets = collectTimelineSnapTargets(project, playback.getTime(), op.excludeSet);
        const snap = snapMoveSpanToTargets(
          op.blockMinStart + totalDeltaSec,
          op.blockDuration,
          targets,
          pxPerSec,
        );
        updateSnapGuide(snap.snappedTo);
        moveFreeLayerBlockAbsolute(op.items, op.initStarts, snap.start - op.blockMinStart, false);
      }
      return;
    }

    const targets = collectTimelineSnapTargets(project, playback.getTime(), op.clipId);

    switch (op.kind) {
      case 'overlay-trim': {
        const span = op.initTrimEnd - op.initTrimStart;
        const origEdge = op.edge === 'start' ? op.initStart : op.initStart + span;
        const snap = snapTimeToTargets(origEdge + totalDeltaSec, targets, pxPerSec);
        const effDelta = snap.snappedTo !== null ? snap.snappedTo - origEdge : totalDeltaSec;
        updateSnapGuide(snap.snappedTo);
        trimOverlayClipAbsolute(
          op.clipId,
          op.edge,
          op.initStart,
          op.initTrimStart,
          op.initTrimEnd,
          effDelta,
        );
        break;
      }
      case 'overlay-move': {
        if (Math.abs(totalDx) > 4) op.moved = true;
        if (op.moved) {
          const item = (project.overlayClips || []).find((o) => o.id === op.clipId);
          const dur = item ? getOverlayClipDuration(item) : 1;
          const snap = snapMoveSpanToTargets(op.initStart + totalDeltaSec, dur, targets, pxPerSec);
          updateSnapGuide(snap.snappedTo);
          moveOverlayClipAbsolute(op.clipId, snap.start, 0);
        }
        break;
      }
      case 'adj-trim': {
        const snap = snapTrimSpanToTargets(
          op.initStart,
          op.initDuration,
          op.edge,
          totalDeltaSec,
          targets,
          pxPerSec,
        );
        updateSnapGuide(snap.snappedTo);
        setAdjustmentClipSpan(op.clipId, snap.timelineStart, snap.duration, false);
        break;
      }
      case 'adj-move': {
        if (Math.abs(totalDx) > 4) op.moved = true;
        if (op.moved) {
          const item = (project.adjustmentClips || []).find((a) => a.id === op.clipId);
          const dur = item ? item.duration : 1;
          const snap = snapMoveSpanToTargets(op.initStart + totalDeltaSec, dur, targets, pxPerSec);
          updateSnapGuide(snap.snappedTo);
          moveAdjustmentClipAbsolute(op.clipId, snap.start, 0);
        }
        break;
      }
      case 'audio-trim': {
        const span = op.initTrimEnd - op.initTrimStart;
        const origEdge = op.edge === 'start' ? op.initStart : op.initStart + span;
        const snap = snapTimeToTargets(origEdge + totalDeltaSec, targets, pxPerSec);
        const effDelta = snap.snappedTo !== null ? snap.snappedTo - origEdge : totalDeltaSec;
        updateSnapGuide(snap.snappedTo);
        trimAudioClipAbsolute(
          op.clipId,
          op.edge,
          op.initStart,
          op.initTrimStart,
          op.initTrimEnd,
          effDelta,
        );
        break;
      }
      case 'audio-move': {
        if (Math.abs(totalDx) > 4) op.moved = true;
        if (op.moved) {
          const item = (project.audioClips || []).find((a) => a.id === op.clipId);
          const dur = item ? getAudioClipDuration(item) : 1;
          const snap = snapMoveSpanToTargets(op.initStart + totalDeltaSec, dur, targets, pxPerSec);
          updateSnapGuide(snap.snappedTo);
          moveAudioClipAbsolute(op.clipId, snap.start, 0);
        }
        break;
      }
      case 'text-trim': {
        const snap = snapTrimSpanToTargets(
          op.initStart,
          op.initDuration,
          op.edge,
          totalDeltaSec,
          targets,
          pxPerSec,
        );
        updateSnapGuide(snap.snappedTo);
        setTextClipSpan(op.clipId, snap.timelineStart, snap.duration, false);
        break;
      }
      case 'text-move': {
        if (Math.abs(totalDx) > 4) op.moved = true;
        if (op.moved) {
          const item = (project.textClips || []).find((t) => t.id === op.clipId);
          const dur = item ? item.duration : 1;
          const snap = snapMoveSpanToTargets(op.initStart + totalDeltaSec, dur, targets, pxPerSec);
          updateSnapGuide(snap.snappedTo);
          moveTextClipAbsolute(op.clipId, snap.start, 0);
        }
        break;
      }
    }
  };

  const endDragOp = (e: React.PointerEvent<HTMLElement>) => {
    const op = dragOpRef.current;
    if (!op) return;
    e.stopPropagation();
    updateSnapGuide(null);
    if (op.kind === 'multi-free-move' && !op.moved) {
      toggleMultiSelectItem(op.tappedItem);
    } else if (
      op.kind === 'video-trim' ||
      op.kind === 'overlay-trim' ||
      op.kind === 'adj-trim' ||
      op.kind === 'audio-trim' ||
      op.kind === 'text-trim' ||
      ('moved' in op && op.moved)
    ) {
      commitHistorySnapshot(op.beforeSnapshot);
    }
    dragOpRef.current = null;
    setPinnedClipId(null);
  };

  const handleFreeLayerPointerDown = (
    e: React.PointerEvent<HTMLElement>,
    kind: 'overlay' | 'adjustment' | 'audio' | 'text',
    id: string,
    initStart: number,
    singleMoveKind: 'overlay-move' | 'adj-move' | 'audio-move' | 'text-move',
  ) => {
    if ((e.target as HTMLElement).closest('[data-trim-handle="true"]')) return;
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      e.stopPropagation();
      if (playback.getIsPlaying()) playback.pause();
      toggleMultiSelectItem({ kind, id });
      return;
    }
    if (multiSelectMode) {
      const alreadySel = selectedKeySet.has(`${kind}:${id}`);
      if (alreadySel && selectedFreeItems.length >= 2) {
        const bounds = computeFreeLayerBlockBounds(project, selectedFreeItems);
        if (bounds) {
          beginDragOp(e, {
            kind: 'multi-free-move',
            tappedItem: { kind, id },
            items: bounds.freeItems,
            initStarts: bounds.initStarts,
            blockMinStart: bounds.minStart,
            blockDuration: Math.max(0.1, bounds.maxEnd - bounds.minStart),
            excludeSet: new Set(bounds.freeItems.map((x) => x.id)),
            startX: e.clientX,
            moved: false,
            beforeSnapshot: structuredClone(project),
          });
          return;
        }
      }
      e.stopPropagation();
      if (playback.getIsPlaying()) playback.pause();
      toggleMultiSelectItem({ kind, id });
      return;
    }
    selectLayer({ kind, id });
    beginDragOp(e, {
      kind: singleMoveKind,
      clipId: id,
      startX: e.clientX,
      initStart,
      moved: false,
      beforeSnapshot: structuredClone(project),
    });
  };

  const overlayClips = project.overlayClips || [];
  const adjClips = project.adjustmentClips || [];
  const audioClips = project.audioClips || [];
  const textClips = project.textClips || [];

  const overlayLanes = useMemo(
    () =>
      assignTimelineLanes(
        overlayClips.map((ov) => ({
          id: ov.id,
          start: ov.timelineStart,
          end: ov.timelineStart + getOverlayClipDuration(ov),
        })),
      ),
    [overlayClips],
  );
  const adjLanes = useMemo(
    () =>
      assignTimelineLanes(
        adjClips.map((adj) => ({
          id: adj.id,
          start: adj.timelineStart,
          end: adj.timelineStart + adj.duration,
        })),
      ),
    [adjClips],
  );
  const audioLanes = useMemo(
    () =>
      assignTimelineLanes(
        audioClips.map((aud) => ({
          id: aud.id,
          start: aud.timelineStart,
          end: aud.timelineStart + getAudioClipDuration(aud),
        })),
      ),
    [audioClips],
  );
  const textLanes = useMemo(
    () =>
      assignTimelineLanes(
        textClips.map((txt) => ({
          id: txt.id,
          start: txt.timelineStart,
          end: txt.timelineStart + txt.duration,
        })),
      ),
    [textClips],
  );

  const overlayTrackH = Math.max(30, overlayLanes.laneCount * 32 - 2);
  const adjTrackH = Math.max(30, adjLanes.laneCount * 32 - 2);
  const audioTrackH = Math.max(30, audioLanes.laneCount * 32 - 2);
  const textTrackH = Math.max(30, textLanes.laneCount * 32 - 2);

  const videoIndex = useMemo(
    () => createTimelineIntervalIndex(project.clips, getClipDuration), [project.clips],
  );
  const overlayIndex = useMemo(
    () => createTimelineIntervalIndex(overlayClips, getOverlayClipDuration, overlayLanes.laneById),
    [overlayClips, overlayLanes],
  );
  const adjIndex = useMemo(
    () => createTimelineIntervalIndex(adjClips, (clip) => clip.duration, adjLanes.laneById),
    [adjClips, adjLanes],
  );
  const audioIndex = useMemo(
    () => createTimelineIntervalIndex(audioClips, getAudioClipDuration, audioLanes.laneById),
    [audioClips, audioLanes],
  );
  const textIndex = useMemo(
    () => createTimelineIntervalIndex(textClips, (clip) => clip.duration, textLanes.laneById),
    [textClips, textLanes],
  );
  const videoOrderById = useMemo(
    () => new Map(project.clips.map((clip, index) => [clip.id, index])), [project.clips],
  );
  // Keep all lane geometry; filtering before lane assignment would make layers jump vertically.
  const overlayTop = 6 + 54 + 6;
  const adjTop = overlayTop + overlayTrackH + 6;
  const audioTop = adjTop + adjTrackH + 6;
  const textTop = audioTop + audioTrackH + 6;
  const lanesInView = (top: number, count: number) =>
    getVisibleTimelineLanes(top, count, verticalWindow.start, verticalWindow.end);
  const queryStart = visibleWindow.start - 12 / pxPerSec;
  const queryEnd = visibleWindow.end + 12 / pxPerSec;
  const visibleVideoClips = videoIndex.query(queryStart, queryEnd,
    verticalWindow.start <= 60 && verticalWindow.end >= 6 ? { first: 0, last: 0 } : { first: 1, last: 0 },
    pinnedClipId,
  );
  const visibleOverlays = overlayIndex.query(queryStart, queryEnd, lanesInView(overlayTop, overlayLanes.laneCount), pinnedClipId);
  const visibleAdjustments = adjIndex.query(queryStart, queryEnd, lanesInView(adjTop, adjLanes.laneCount), pinnedClipId);
  const visibleAudio = audioIndex.query(queryStart, queryEnd, lanesInView(audioTop, audioLanes.laneCount), pinnedClipId);
  const visibleText = textIndex.query(queryStart, queryEnd, lanesInView(textTop, textLanes.laneCount), pinnedClipId);
  const renderStartPx = visibleWindow.start * pxPerSec;
  const renderEndPx = visibleWindow.end * pxPerSec;
  const isMarkerVisible = (position: number) => position >= renderStartPx - 8 && position <= renderEndPx + 8;

  const reorderLayout = uniformReorder
    ? computeUniformTileStripLayout(
        uniformReorder.movingIds.length >= 2
          ? uniformReorder.remainingClips.length + 1
          : project.clips.length,
        containerWidth,
        REORDER_TILE_W,
        REORDER_TILE_GAP,
        REORDER_TILE_PAD_X,
      )
    : null;

  const reorderIndices = uniformReorder && reorderLayout
    ? getVisibleReorderIndices(
        uniformReorder.movingIds.length >= 2 ? uniformReorder.remainingClips.length : project.clips.length,
        reorderLayout.baseOffsetX, uniformReorder.scrollX, reorderLayout.stride, containerWidth,
        uniformReorder.movingIds.length >= 2 ? undefined : uniformReorder.fromIndex,
      )
    : [];
  const movingIds = uniformReorder?.movingIds;
  const reorderBlockClips = useMemo(() => {
    if (!movingIds || movingIds.length < 2) return [];
    const movingSet = new Set(movingIds);
    return project.clips.filter((clip) => movingSet.has(clip.id));
  }, [project.clips, movingIds]);

  return (
    <div
      ref={containerRef}
      data-testid="timeline-container"
      data-rendered-clips={isReordering
        ? reorderIndices.length + (reorderBlockClips.length > 0 ? 1 : 0)
        : visibleVideoClips.length + visibleOverlays.length + visibleAdjustments.length + visibleAudio.length + visibleText.length}
      data-total-clips={project.clips.length + overlayClips.length + adjClips.length + audioClips.length + textClips.length}
      className="cc-timeline-container"
      onPointerDown={handleContainerPointerDown}
      onPointerMove={handleContainerPointerMove}
      onPointerUp={handleContainerPointerUp}
      onPointerCancel={handleContainerPointerUp}
      onWheel={handleWheel}
    >
      {uniformReorder && reorderLayout ? (
        <div data-testid="clip-reorder-stage" className="cc-reorder-stage">
          {/* Focused Header */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '0 14px 10px',
              fontSize: 11,
              fontWeight: 700,
              color: '#e5e7eb',
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: '#00E5DF' }}>
              <GripVertical size={13} />
              <span>Reordenar clipes ({project.clips.length})</span>
            </span>
            <span className="tabular-nums" style={{ fontSize: 11, color: '#9ca3af', fontWeight: 600 }}>
              {uniformReorder.fromIndex !== uniformReorder.toIndex ? (
                <span style={{ color: '#00E5DF', fontWeight: 700 }}>
                  #{uniformReorder.fromIndex + 1} → #{uniformReorder.toIndex + 1} · Solte para aplicar
                </span>
              ) : (
                'Arraste esquerda/direita · Solte'
              )}
            </span>
          </div>

          {/* Uniform Equal-Width Tile Strip (Single Clip OR Multi-Clip Block!) */}
          <div style={{ position: 'relative', height: REORDER_TILE_H + 14, width: '100%' }}>
            {/* Glowing cyan target slot placeholder */}
            <div
              className="cc-reorder-slot"
              style={{
                left:
                  reorderLayout.baseOffsetX -
                  uniformReorder.scrollX +
                  uniformReorder.toIndex * reorderLayout.stride,
                top: 6,
              }}
            />

            {uniformReorder.movingIds.length >= 2 ? (
              (() => {
                const blockClips = reorderBlockClips;
                const blockDur = blockClips.reduce((acc, c) => acc + getClipDuration(c), 0);
                const firstClip = blockClips[0];
                const firstAsset = firstClip ? mediaMap[firstClip.mediaId] : undefined;
                const firstThumb = firstAsset?.thumbnails?.[0];
                const grabbedLeft = Math.max(
                  6,
                  Math.min(
                    containerWidth - REORDER_TILE_W - 6,
                    uniformReorder.pointerLocalX - REORDER_TILE_W * 0.5,
                  ),
                );
                return (
                  <>
                    {reorderIndices.map((rIdx) => {
                      const clip = uniformReorder.remainingClips[rIdx];
                      const dur = getClipDuration(clip);
                      const slot = rIdx >= uniformReorder.toIndex ? rIdx + 1 : rIdx;
                      const origIdx = videoOrderById.get(clip.id) ?? 0;
                      const thumbSrc = mediaMap[clip.mediaId]?.thumbnails?.[0];
                      const left =
                        reorderLayout.baseOffsetX -
                        uniformReorder.scrollX +
                        slot * reorderLayout.stride;
                      return (
                        <div
                          key={clip.id}
                          data-testid={`reorder-tile-${clip.id}`}
                          data-reorder-tile="true"
                          className="cc-reorder-tile"
                          style={{
                            top: 6,
                            left,
                            width: REORDER_TILE_W,
                            height: REORDER_TILE_H,
                          }}
                        >
                          {thumbSrc ? (
                            <img
                              src={thumbSrc}
                              alt=""
                              draggable={false}
                              style={{ width: '100%', height: '100%', objectFit: 'cover', pointerEvents: 'none' }}
                            />
                          ) : (
                            <div
                              style={{
                                width: '100%',
                                height: '100%',
                                background: 'linear-gradient(135deg, #1f242c, #14161a)',
                              }}
                            />
                          )}
                          <span
                            className="tabular-nums"
                            style={{
                              position: 'absolute',
                              top: 4,
                              left: 4,
                              padding: '1px 5px',
                              borderRadius: 4,
                              background: 'rgba(0,0,0,0.78)',
                              color: '#ffffff',
                              fontSize: 9,
                              fontWeight: 800,
                            }}
                          >
                            #{origIdx + 1}
                          </span>
                          <span
                            className="tabular-nums"
                            style={{
                              position: 'absolute',
                              bottom: 4,
                              left: 4,
                              right: 4,
                              textAlign: 'center',
                              padding: '1px 4px',
                              borderRadius: 4,
                              background: 'rgba(0,0,0,0.78)',
                              color: '#f3f4f6',
                              fontSize: 9,
                              fontWeight: 700,
                            }}
                          >
                            {dur.toFixed(1)}s
                          </span>
                        </div>
                      );
                    })}

                    <div
                      data-testid="reorder-block-tile"
                      data-reorder-tile="true"
                      className="cc-reorder-tile grabbed block-stack"
                      style={{
                        top: 6,
                        left: grabbedLeft,
                        width: REORDER_TILE_W,
                        height: REORDER_TILE_H,
                        transform: 'translate3d(0, -8px, 0) scale(1.08)',
                      }}
                    >
                      {firstThumb ? (
                        <img
                          src={firstThumb}
                          alt=""
                          draggable={false}
                          style={{
                            width: '100%',
                            height: '100%',
                            objectFit: 'cover',
                            borderRadius: 8,
                            pointerEvents: 'none',
                          }}
                        />
                      ) : (
                        <div
                          style={{
                            width: '100%',
                            height: '100%',
                            borderRadius: 8,
                            background: 'linear-gradient(135deg, #0d2b30, #14161a)',
                          }}
                        />
                      )}
                      <span
                        className="tabular-nums"
                        style={{
                          position: 'absolute',
                          top: 4,
                          left: 4,
                          padding: '1px 5px',
                          borderRadius: 4,
                          background: '#00E5DF',
                          color: '#000000',
                          fontSize: 8.5,
                          fontWeight: 800,
                        }}
                      >
                        Bloco · {blockClips.length}
                      </span>
                      <span
                        className="tabular-nums"
                        style={{
                          position: 'absolute',
                          bottom: 4,
                          left: 4,
                          right: 4,
                          textAlign: 'center',
                          padding: '1px 4px',
                          borderRadius: 4,
                          background: 'rgba(0,0,0,0.82)',
                          color: '#00E5DF',
                          fontSize: 9,
                          fontWeight: 800,
                        }}
                      >
                        {blockDur.toFixed(1)}s
                      </span>
                    </div>
                  </>
                );
              })()
            ) : (
              reorderIndices.map((idx) => {
                const clip = project.clips[idx];
                const dur = getClipDuration(clip);
                const asset = mediaMap[clip.mediaId];
                const thumbs = asset?.thumbnails ?? [];
                const refDur = Math.max(0.1, asset?.duration || clip.sourceDuration || 1);
                const midRatio = Math.max(
                  0,
                  Math.min(0.999, ((clip.trimStart + clip.trimEnd) * 0.5) / refDur),
                );
                const thumbSrc =
                  thumbs.length > 0
                    ? thumbs[Math.min(thumbs.length - 1, Math.floor(midRatio * thumbs.length))]
                    : undefined;

                const isGrabbed = idx === uniformReorder.fromIndex;
                const shiftPx = computeUniformTileShiftPx(
                  idx,
                  uniformReorder.fromIndex,
                  uniformReorder.toIndex,
                  reorderLayout.stride,
                );
                const baseLeft =
                  reorderLayout.baseOffsetX - uniformReorder.scrollX + idx * reorderLayout.stride;
                const grabbedLeft = Math.max(
                  6,
                  Math.min(
                    containerWidth - REORDER_TILE_W - 6,
                    uniformReorder.pointerLocalX - REORDER_TILE_W * 0.5,
                  ),
                );

                return (
                  <div
                    key={clip.id}
                    data-testid={`reorder-tile-${clip.id}`}
                    data-reorder-tile="true"
                    className={`cc-reorder-tile ${isGrabbed ? 'grabbed' : ''}`}
                    style={{
                      top: 6,
                      left: isGrabbed ? grabbedLeft : baseLeft,
                      width: REORDER_TILE_W,
                      height: REORDER_TILE_H,
                      transform: isGrabbed
                        ? 'translate3d(0, -8px, 0) scale(1.1)'
                        : `translate3d(${shiftPx}px, 0, 0)`,
                    }}
                  >
                    {thumbSrc ? (
                      <img
                        src={thumbSrc}
                        alt=""
                        draggable={false}
                        style={{
                          width: '100%',
                          height: '100%',
                          objectFit: 'cover',
                          display: 'block',
                          pointerEvents: 'none',
                        }}
                      />
                    ) : (
                      <div
                        style={{
                          width: '100%',
                          height: '100%',
                          background: 'linear-gradient(135deg, #1f242c, #14161a)',
                        }}
                      />
                    )}

                    {/* Clip Order Badge */}
                    <span
                      className="tabular-nums"
                      style={{
                        position: 'absolute',
                        top: 4,
                        left: 4,
                        padding: '1px 5px',
                        borderRadius: 4,
                        background: isGrabbed ? '#00E5DF' : 'rgba(0,0,0,0.78)',
                        color: isGrabbed ? '#000000' : '#ffffff',
                        fontSize: 9,
                        fontWeight: 800,
                        lineHeight: 1.2,
                      }}
                    >
                      #{idx + 1}
                    </span>

                    {/* Duration Pill */}
                    <span
                      className="tabular-nums"
                      style={{
                        position: 'absolute',
                        bottom: 4,
                        left: 4,
                        right: 4,
                        textAlign: 'center',
                        padding: '1px 4px',
                        borderRadius: 4,
                        background: 'rgba(0,0,0,0.78)',
                        color: '#f3f4f6',
                        fontSize: 9,
                        fontWeight: 700,
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {dur.toFixed(1)}s
                      {clip.speed !== 1 ? ` · ${clip.speed}x` : ''}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </div>
      ) : (
        <>
          {/* Fixed Center White Playhead */}
          <div className="cc-playhead-line">
            <div className="cc-playhead-cap" />
          </div>

          {/* Magnetic Snap Guide Line when aligning layers to cuts or playhead */}
          {activeSnapSec !== null && (
            <div
              data-testid="timeline-snap-guide"
              style={{
                position: 'absolute',
                left: centerOffsetPx + (activeSnapSec - playback.getTime()) * pxPerSec,
                top: 0,
                bottom: 0,
                width: 2,
                transform: 'translateX(-50%)',
                background: '#00E5DF',
                boxShadow: '0 0 10px rgba(0, 229, 223, 0.95)',
                zIndex: 42,
                pointerEvents: 'none',
              }}
            />
          )}

      {/* Multi-Select Block Toggle Pill (Top-Left of Timeline Ruler) */}
      <div
        style={{
          position: 'absolute',
          top: 3,
          left: 8,
          zIndex: 35,
          display: 'flex',
          alignItems: 'center',
        }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          data-testid="timeline-multiselect-btn"
          onClick={() => setMultiSelectMode(!multiSelectMode)}
          style={{
            background: multiSelectMode ? 'rgba(0, 229, 223, 0.2)' : 'rgba(18,18,20,0.86)',
            border: multiSelectMode
              ? '1px solid #00E5DF'
              : '1px solid rgba(255,255,255,0.12)',
            color: multiSelectMode ? '#00E5DF' : '#d1d5db',
            borderRadius: 999,
            padding: '2px 8px',
            fontSize: 10,
            fontWeight: 700,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            cursor: 'pointer',
          }}
          title="Selecionar vários clipes ou camadas para mover em bloco"
        >
          <CheckSquare size={11} />
          <span>
            {multiSelectMode ? `${multiSelectedLayers.length} sel.` : 'Selecionar'}
          </span>
        </button>
      </div>

      {/* Discrete Zoom Controls */}
      <div
        style={{
          position: 'absolute',
          top: 3,
          right: 8,
          zIndex: 35,
          display: 'flex',
          gap: 2,
          background: 'rgba(18,18,20,0.82)',
          borderRadius: 999,
          padding: '2px 4px',
          border: '1px solid rgba(255,255,255,0.08)',
        }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="cc-icon-btn"
          style={{ padding: 3 }}
          onClick={() => setPxPerSec(pxPerSec * 0.62)}
          aria-label="Diminuir zoom da timeline"
        >
          <ZoomOut size={12} color="#9ca3af" />
        </button>
        <button
          type="button"
          data-testid="timeline-zoom-fit-btn"
          className="cc-icon-btn"
          style={{ padding: 3 }}
          onClick={() => {
            if (playback.getIsPlaying()) playback.pause();
            const fitPx = computeFitTimelinePxPerSec(totalDuration, containerWidth);
            setPxPerSec(fitPx);
            if (totalDuration > 0) {
              playback.seek(totalDuration * 0.5);
            }
          }}
          title="Ajustar timeline inteira na tela"
          aria-label="Ver timeline inteira"
        >
          <Maximize2 size={11} color="#00E5DF" />
        </button>
        <button
          type="button"
          className="cc-icon-btn"
          style={{ padding: 3 }}
          onClick={() => setPxPerSec(pxPerSec * 1.6)}
          aria-label="Aumentar zoom da timeline"
        >
          <ZoomIn size={12} color="#9ca3af" />
        </button>
      </div>

      {/* Time Ruler */}
      <div
        style={{
          position: 'relative',
          height: 22,
          flexShrink: 0,
          borderBottom: '1px solid rgba(255,255,255,0.06)',
          pointerEvents: 'none',
          overflow: 'hidden',
        }}
      >
        <div
          ref={(el) => {
            stripRefs.current[0] = el;
          }}
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            height: 22,
            transform: initialTrackTransform,
            willChange: 'transform',
          }}
        >
          {ticks.map(({ t, major }) => (
            <div
              key={t}
              style={{
                position: 'absolute',
                left: t * pxPerSec,
                top: 4,
                transform: 'translateX(-50%)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
              }}
            >
              {major ? (
                <span
                  className="tabular-nums"
                  style={{ fontSize: 10, color: '#6b7280', fontWeight: 500 }}
                >
                  {formatTimeShort(t)}
                </span>
              ) : (
                <div
                  style={{
                    width: 2,
                    height: 2,
                    borderRadius: '50%',
                    background: '#4b5563',
                    marginTop: 5,
                  }}
                />
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Scrollable Multi-Layer Tracks (4 CapCut Layers: Vídeo, Efeito/Ajuste, Áudio, Legendas) */}
      <div
        ref={tracksViewportRef}
        onScroll={(e) => updateVerticalWindow(e.currentTarget)}
        className="no-scrollbar"
        style={{
          flex: 1,
          overflowY: 'auto',
          overflowX: 'hidden',
          paddingTop: 6,
          paddingBottom: 10,
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
        }}
      >
        {/* LAYER 1: VIDEO TRACK */}
        <div style={{ position: 'relative', height: 54, flexShrink: 0 }}>
          {/* Left Track Badge + Mute Button */}
          <button
            type="button"
            data-testid="mute-audio-btn"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={toggleGlobalMuted}
            style={{
              position: 'absolute',
              left: 6,
              top: 4,
              zIndex: 28,
              width: 34,
              height: 44,
              borderRadius: 8,
              background: 'rgba(18, 18, 22, 0.92)',
              border: '1px solid rgba(255,255,255,0.1)',
              color: project.globalMuted ? '#ff453a' : '#e5e7eb',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 2,
              cursor: 'pointer',
            }}
            title={project.globalMuted ? 'Ativar áudio' : 'Silenciar áudio'}
          >
            {project.globalMuted ? <VolumeX size={13} /> : <Volume2 size={13} />}
            <span style={{ fontSize: 8, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 1 }}>
              <Film size={8} />
            </span>
          </button>

          <div
            ref={(el) => {
              stripRefs.current[1] = el;
            }}
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              height: 52,
              transform: initialTrackTransform,
              willChange: 'transform',
            }}
          >
            {visibleVideoClips.map(({ item: clip, index: clipIdx }) => {
              const dur = getClipDuration(clip);
              const left = clip.timelineStart * pxPerSec;
              const width = Math.max(3, dur * pxPerSec);
              const isMultiSelected = selectedKeySet.has(`video:${clip.id}`);
              const isSelected =
                isMultiSelected ||
                (!multiSelectMode &&
                  selectedLayer?.kind === 'video' &&
                  selectedLayer.id === clip.id);
              const asset = mediaMap[clip.mediaId];
              const thumbs = asset?.thumbnails ?? [];
              const thumbCount = Math.max(1, Math.ceil(width / 42));
              const visibleThumbs = getVisibleTimelineCells(left, width, thumbCount, renderStartPx, renderEndPx);

              const inWidth =
                clip.animation.inType !== 'none'
                  ? Math.min(width * 0.45, clip.animation.inDuration * pxPerSec)
                  : 0;
              const outWidth =
                clip.animation.outType !== 'none'
                  ? Math.min(width * 0.45, clip.animation.outDuration * pxPerSec)
                  : 0;

              return (
                <div
                  key={clip.id}
                  data-clip-id={clip.id}
                  data-video-clip-idx={clipIdx}
                  data-video-clip-id={clip.id}
                  data-testid={`timeline-clip-${clip.id}`}
                  className={`cc-clip-block ${isMultiSelected ? 'multi-selected' : isSelected ? 'selected' : ''}`}
                  style={{
                    left,
                    width,
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (performance.now() < suppressClickUntilRef.current) return;
                    if (e.shiftKey || e.ctrlKey || e.metaKey || multiSelectMode) {
                      toggleMultiSelectItem({ kind: 'video', id: clip.id });
                      return;
                    }
                    selectClip(clip.id);
                  }}
                >
                  {/* Filmstrip Thumbnails */}
                  <div
                    style={{
                      position: 'absolute',
                      inset: 0,
                      display: 'flex',
                      overflow: 'hidden',
                      borderRadius: 4,
                    }}
                  >
                    {visibleThumbs.map(({ index: idx, left: cellLeft, width: cellWidth }) => {
                      const thumbSrc =
                        thumbs.length > 0
                          ? thumbs[
                              Math.min(
                                thumbs.length - 1,
                                Math.floor((idx / thumbCount) * thumbs.length),
                              )
                            ]
                          : undefined;
                      return thumbSrc ? (
                        <img
                          key={idx}
                          src={thumbSrc}
                          alt=""
                          draggable={false}
                          style={{
                            position: 'absolute',
                            left: cellLeft,
                            width: cellWidth,
                            height: '100%',
                            objectFit: 'cover',
                            pointerEvents: 'none',
                          }}
                        />
                      ) : (
                        <div
                          key={idx}
                          style={{
                            position: 'absolute',
                            left: cellLeft,
                            width: cellWidth,
                            height: '100%',
                            background: 'linear-gradient(135deg, #1f242c, #14161a)',
                          }}
                        />
                      );
                    })}
                  </div>

                  {/* Animation Indicators */}
                  {inWidth > 0 && (
                    <div
                      style={{
                        position: 'absolute',
                        left: 0,
                        bottom: 0,
                        width: inWidth,
                        height: 4,
                        background: '#34d399',
                      }}
                    />
                  )}
                  {outWidth > 0 && (
                    <div
                      style={{
                        position: 'absolute',
                        right: 0,
                        bottom: 0,
                        width: outWidth,
                        height: 4,
                        background: '#fb923c',
                      }}
                    />
                  )}

                  {/* Keyframe Diamond Markers (Vegas/CapCut Zoom Keyframes) */}
                  {(clip.keyframes || []).filter((kf) =>
                    isMarkerVisible(left + Math.max(4, Math.min(width - 4, kf.time * pxPerSec))),
                  ).map((kf) => (
                    <div
                      key={kf.id}
                      title={`Keyframe ${kf.time.toFixed(1)}s · ${Math.round(kf.zoom * 100)}%`}
                      style={{
                        position: 'absolute',
                        left: Math.max(4, Math.min(width - 4, kf.time * pxPerSec)),
                        top: '50%',
                        width: 8,
                        height: 8,
                        background: '#facc15',
                        border: '1px solid #000',
                        transform: 'translate(-50%, -50%) rotate(45deg)',
                        pointerEvents: 'none',
                        zIndex: 8,
                      }}
                    />
                  ))}

                  {/* Multi-Select Checkmark Badge + Duration */}
                  {(multiSelectMode || isMultiSelected) && width >= 18 && (
                    <span className={`cc-multi-check ${isMultiSelected ? 'checked' : ''}`}>
                      {isMultiSelected && <Check size={9} strokeWidth={3.2} />}
                    </span>
                  )}

                  {/* Duration + Feature Badges */}
                  {width >= 34 && (
                    <div
                      className="tabular-nums"
                      style={{
                        position: 'absolute',
                        top: 3,
                        left: multiSelectMode || isMultiSelected ? 22 : 5,
                        background: 'rgba(0,0,0,0.72)',
                        color: '#ffffff',
                        fontSize: 9,
                        fontWeight: 600,
                        padding: '1px 5px',
                        borderRadius: 4,
                        pointerEvents: 'none',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 3,
                      }}
                    >
                      {clip.isFreezeFrame && <Snowflake size={9} color="#38bdf8" />}
                      <span>
                        {dur.toFixed(1)}s
                        {clip.speedRamp?.enabled
                          ? ' · Curva'
                          : clip.speed !== 1
                            ? ` · ${clip.speed}x`
                            : ''}
                      </span>
                      {clip.reversed && (
                        <span style={{ color: '#fbbf24', fontWeight: 800 }}>REV</span>
                      )}
                      {clip.frameInterpolation && clip.frameInterpolation !== 'none' && (
                        <span style={{ color: '#00E5DF', fontWeight: 800 }}>
                          {clip.frameInterpolation === 'optical-flow' ? 'FO' : 'MS'}
                        </span>
                      )}
                      {clip.effectPresets && clip.effectPresets.length > 0 ? (
                        <span
                          data-testid={`clip-fx-badge-${clip.id}`}
                          style={{ color: '#c084fc', fontWeight: 800 }}
                        >
                          {clip.effectPresets.length > 1
                            ? `FX×${clip.effectPresets.length}`
                            : 'FX'}
                        </span>
                      ) : isClipWithBakedEffects(clip) ? (
                        <span
                          data-testid={`clip-baked-badge-${clip.id}`}
                          style={{ color: '#fde047', fontWeight: 800 }}
                        >
                          INC
                        </span>
                      ) : null}
                      {clip.mask?.type && clip.mask.type !== 'none' && (
                        <span
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: '50%',
                            background: '#f43f5e',
                            display: 'inline-block',
                          }}
                        />
                      )}
                    </div>
                  )}

                  {/* Drag-to-Reorder Handle on selected video clip when 2+ clips exist */}
                  {isSelected && project.clips.length > 1 && width >= 46 && (
                    <div
                      data-reorder-grip="true"
                      data-grip-idx={clipIdx}
                      data-grip-clip-id={clip.id}
                      className="cc-reorder-grip"
                      title="Segure qualquer clipe ou arraste para reordenar"
                    >
                      <GripVertical size={12} />
                    </div>
                  )}

                  {/* Draggable White Trim Handles (single clip selection only) */}
                  {isSelected && !multiSelectMode && (
                    <>
                      <div
                        data-trim-handle="true"
                        data-testid="trim-handle-left"
                        className="cc-trim-handle left"
                        onPointerDown={(e) =>
                          beginDragOp(e, {
                            kind: 'video-trim',
                            clipId: clip.id,
                            edge: 'start',
                            startX: e.clientX,
                            initTrimStart: clip.trimStart,
                            initTrimEnd: clip.trimEnd,
                            beforeSnapshot: structuredClone(project),
                          })
                        }
                        onPointerMove={moveDragOp}
                        onPointerUp={endDragOp}
                        onPointerCancel={endDragOp}
                      >
                        <div className="cc-trim-handle-bar" />
                      </div>
                      <div
                        data-trim-handle="true"
                        data-testid="trim-handle-right"
                        className="cc-trim-handle right"
                        onPointerDown={(e) =>
                          beginDragOp(e, {
                            kind: 'video-trim',
                            clipId: clip.id,
                            edge: 'end',
                            startX: e.clientX,
                            initTrimStart: clip.trimStart,
                            initTrimEnd: clip.trimEnd,
                            beforeSnapshot: structuredClone(project),
                          })
                        }
                        onPointerMove={moveDragOp}
                        onPointerUp={endDragOp}
                        onPointerCancel={endDragOp}
                      >
                        <div className="cc-trim-handle-bar" />
                      </div>
                    </>
                  )}
                </div>
              );
            })}

            {/* Transition [|] Nodes between consecutive video clips */}
            {!uniformReorder &&
              visibleVideoClips.map(({ item: clip, index: idx }) => {
                const nextClip = project.clips[idx + 1];
                if (!nextClip) return null;
                const prevW = getClipDuration(clip) * pxPerSec;
                const nextW = nextClip ? getClipDuration(nextClip) * pxPerSec : 0;
                if (prevW < 24 || nextW < 24) return null;
                const boundaryX = (clip.timelineStart + getClipDuration(clip)) * pxPerSec;
                if (!isMarkerVisible(boundaryX)) return null;
                const hasTransition =
                  !!clip.transitionOut && clip.transitionOut.type !== 'none';
                return (
                  <button
                    key={`tr_${clip.id}`}
                    type="button"
                    data-testid={`transition-node-${clip.id}`}
                    className={`cc-transition-node ${hasTransition ? 'active' : ''}`}
                    style={{ left: boundaryX }}
                    title={
                      hasTransition
                        ? `Transição: ${clip.transitionOut!.type} (${clip.transitionOut!.duration.toFixed(1)}s)`
                        : 'Adicionar transição entre cortes'
                    }
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      openTransitionForClip(clip.id);
                    }}
                  >
                    <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                      <path
                        d="M5 1V9M2 3L8 7M8 3L2 7"
                        stroke="currentColor"
                        strokeWidth={hasTransition ? '1.6' : '1.4'}
                        strokeLinecap="round"
                        opacity={hasTransition ? 1 : 0.7}
                      />
                    </svg>
                  </button>
                );
              })}

            {/* Add More Video (+) Button */}
            <button
              type="button"
              data-testid="timeline-add-clip-btn"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => setShowMediaPicker(true)}
              style={{
                position: 'absolute',
                left: videoTrackEnd * pxPerSec + 14,
                top: 10,
                width: 32,
                height: 32,
                borderRadius: 8,
                background: '#ffffff',
                color: '#000000',
                border: 'none',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
              }}
              title="Adicionar vídeo"
            >
              <Plus size={18} strokeWidth={2.8} />
            </button>
          </div>
        </div>

        {/* LAYER 2: OVERLAY / MULTI-LAYER VIDEO TRACK (N Camadas) */}
        <div style={{ position: 'relative', height: overlayTrackH, flexShrink: 0 }}>
          <button
            type="button"
            data-testid="add-video-layer-track-btn"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => setActiveDrawer('overlay')}
            style={layerPillStyle('#38bdf8')}
            title="Adicionar ou editar Camadas de Vídeo (PiP)"
          >
            <Layers size={11} />
            <span>{overlayClips.length > 1 ? `Vídeos (${overlayClips.length})` : '+ Vídeo'}</span>
          </button>

          <div
            ref={(el) => {
              stripRefs.current[2] = el;
            }}
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              height: overlayTrackH,
              transform: initialTrackTransform,
              willChange: 'transform',
            }}
          >
            {visibleOverlays.map(({ item: ov }) => {
              const dur = getOverlayClipDuration(ov);
              const left = ov.timelineStart * pxPerSec;
              const width = Math.max(6, dur * pxPerSec);
              const lane = overlayLanes.laneById[ov.id] ?? 0;
              const isMultiSelected = selectedKeySet.has(`overlay:${ov.id}`);
              const isSelected =
                !multiSelectMode &&
                selectedLayer?.kind === 'overlay' &&
                selectedLayer.id === ov.id;
              const thumb = mediaMap[ov.mediaId]?.thumbnails?.[0];
              return (
                <div
                  key={ov.id}
                  data-testid={`overlay-layer-${ov.id}`}
                  data-clip-id={ov.id}
                  data-lane={lane}
                  data-layer-drag="true"
                  className={`cc-layer-clip ${isMultiSelected ? 'multi-selected' : isSelected ? 'selected' : ''}`}
                  style={{
                    top: lane * 32,
                    left,
                    width,
                    background: 'rgba(56, 189, 248, 0.28)',
                    border: '1px solid rgba(56, 189, 248, 0.78)',
                    color: '#e0f2fe',
                    gap: 5,
                    paddingLeft: multiSelectMode || isMultiSelected ? 22 : 7,
                  }}
                  onPointerDown={(e) =>
                    handleFreeLayerPointerDown(e, 'overlay', ov.id, ov.timelineStart, 'overlay-move')
                  }
                  onPointerMove={moveDragOp}
                  onPointerUp={endDragOp}
                  onPointerCancel={endDragOp}
                >
                  {(multiSelectMode || isMultiSelected) && (
                    <span className={`cc-multi-check ${isMultiSelected ? 'checked' : ''}`}>
                      {isMultiSelected && <Check size={9} strokeWidth={3.2} />}
                    </span>
                  )}
                  {thumb && (
                    <img
                      src={thumb}
                      alt=""
                      draggable={false}
                      style={{
                        width: 20,
                        height: 20,
                        borderRadius: 3,
                        objectFit: 'cover',
                        flexShrink: 0,
                        pointerEvents: 'none',
                      }}
                    />
                  )}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {ov.name}
                    {ov.blendMode !== 'normal' ? ` · ${ov.blendMode}` : ''}
                  </span>

                  {isSelected && (
                    <>
                      <div
                        data-trim-handle="true"
                        className="cc-trim-handle compact left"
                        onPointerDown={(e) =>
                          beginDragOp(e, {
                            kind: 'overlay-trim',
                            clipId: ov.id,
                            edge: 'start',
                            startX: e.clientX,
                            initStart: ov.timelineStart,
                            initTrimStart: ov.trimStart,
                            initTrimEnd: ov.trimEnd,
                            beforeSnapshot: structuredClone(project),
                          })
                        }
                        onPointerMove={moveDragOp}
                        onPointerUp={endDragOp}
                        onPointerCancel={endDragOp}
                      >
                        <div className="cc-trim-handle-bar" />
                      </div>
                      <div
                        data-trim-handle="true"
                        className="cc-trim-handle compact right"
                        onPointerDown={(e) =>
                          beginDragOp(e, {
                            kind: 'overlay-trim',
                            clipId: ov.id,
                            edge: 'end',
                            startX: e.clientX,
                            initStart: ov.timelineStart,
                            initTrimStart: ov.trimStart,
                            initTrimEnd: ov.trimEnd,
                            beforeSnapshot: structuredClone(project),
                          })
                        }
                        onPointerMove={moveDragOp}
                        onPointerUp={endDragOp}
                        onPointerCancel={endDragOp}
                      >
                        <div className="cc-trim-handle-bar" />
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* LAYER 3: EFFECTS & COLOR ADJUSTMENTS TRACK (N Camadas) */}
        <div style={{ position: 'relative', height: adjTrackH, flexShrink: 0 }}>
          <button
            type="button"
            data-testid="add-adj-layer-track-btn"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => addAdjustmentLayerAt(playback.getTime(), 'none', false)}
            style={layerPillStyle('#a855f7')}
            title="Adicionar nova camada de Efeito / Ajuste na linha atual"
          >
            <Sparkles size={11} />
            <span>+ Efeito{adjClips.length > 0 ? ` (${adjClips.length})` : ''}</span>
          </button>

          <div
            ref={(el) => {
              stripRefs.current[3] = el;
            }}
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              height: adjTrackH,
              transform: initialTrackTransform,
              willChange: 'transform',
            }}
          >
            {visibleAdjustments.map(({ item: adj }) => {
              const left = adj.timelineStart * pxPerSec;
              const width = Math.max(6, adj.duration * pxPerSec);
              const lane = adjLanes.laneById[adj.id] ?? 0;
              const isMultiSelected = selectedKeySet.has(`adjustment:${adj.id}`);
              const isSelected =
                !multiSelectMode &&
                selectedLayer?.kind === 'adjustment' &&
                selectedLayer.id === adj.id;
              return (
                <div
                  key={adj.id}
                  data-clip-id={adj.id}
                  data-testid={`adj-layer-${adj.id}`}
                  data-lane={lane}
                  data-layer-drag="true"
                  className={`cc-layer-clip ${isMultiSelected ? 'multi-selected' : isSelected ? 'selected' : ''}`}
                  style={{
                    top: lane * 32,
                    left,
                    width,
                    background: 'rgba(139, 92, 246, 0.34)',
                    border: adj.ignoreBakedClips
                      ? '1px solid rgba(250, 204, 21, 0.72)'
                      : '1px solid rgba(168, 85, 247, 0.7)',
                    color: '#ede9fe',
                    paddingLeft: multiSelectMode || isMultiSelected ? 22 : 7,
                    gap: 4,
                  }}
                  onPointerDown={(e) =>
                    handleFreeLayerPointerDown(e, 'adjustment', adj.id, adj.timelineStart, 'adj-move')
                  }
                  onPointerMove={moveDragOp}
                  onPointerUp={endDragOp}
                  onPointerCancel={endDragOp}
                >
                  {(multiSelectMode || isMultiSelected) && (
                    <span className={`cc-multi-check ${isMultiSelected ? 'checked' : ''}`}>
                      {isMultiSelected && <Check size={9} strokeWidth={3.2} />}
                    </span>
                  )}
                  {adj.ignoreBakedClips && (
                    <ShieldCheck
                      size={10}
                      color="#fde047"
                      data-testid={`adj-ignore-baked-icon-${adj.id}`}
                      style={{ flexShrink: 0 }}
                    />
                  )}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {adj.name} ({adj.duration.toFixed(1)}s)
                  </span>

                  {isSelected && (
                    <>
                      <div
                        data-trim-handle="true"
                        className="cc-trim-handle compact left"
                        onPointerDown={(e) =>
                          beginDragOp(e, {
                            kind: 'adj-trim',
                            clipId: adj.id,
                            edge: 'start',
                            startX: e.clientX,
                            initStart: adj.timelineStart,
                            initDuration: adj.duration,
                            beforeSnapshot: structuredClone(project),
                          })
                        }
                        onPointerMove={moveDragOp}
                        onPointerUp={endDragOp}
                        onPointerCancel={endDragOp}
                      >
                        <div className="cc-trim-handle-bar" />
                      </div>
                      <div
                        data-trim-handle="true"
                        className="cc-trim-handle compact right"
                        onPointerDown={(e) =>
                          beginDragOp(e, {
                            kind: 'adj-trim',
                            clipId: adj.id,
                            edge: 'end',
                            startX: e.clientX,
                            initStart: adj.timelineStart,
                            initDuration: adj.duration,
                            beforeSnapshot: structuredClone(project),
                          })
                        }
                        onPointerMove={moveDragOp}
                        onPointerUp={endDragOp}
                        onPointerCancel={endDragOp}
                      >
                        <div className="cc-trim-handle-bar" />
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* LAYER 3: AUDIO TRACK (Multi-Camada) */}
        <div style={{ position: 'relative', height: audioTrackH, flexShrink: 0 }}>
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => setActiveDrawer('audio')}
            style={layerPillStyle('#10b981')}
            title="Adicionar ou editar faixa de Áudio"
          >
            <Music size={11} />
            <span>Áudio</span>
          </button>

          <div
            ref={(el) => {
              stripRefs.current[4] = el;
            }}
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              height: audioTrackH,
              transform: initialTrackTransform,
              willChange: 'transform',
            }}
          >
            {visibleAudio.map(({ item: aud }) => {
              const dur = getAudioClipDuration(aud);
              const left = aud.timelineStart * pxPerSec;
              const width = Math.max(6, dur * pxPerSec);
              const lane = audioLanes.laneById[aud.id] ?? 0;
              const isMultiSelected = selectedKeySet.has(`audio:${aud.id}`);
              const isSelected =
                !multiSelectMode &&
                selectedLayer?.kind === 'audio' &&
                selectedLayer.id === aud.id;
              const wave = mediaMap[aud.mediaId]?.waveform ?? [];
              const waveWidth = Math.max(0, width - 8);
              const waveCount = Math.min(wave.length, Math.max(1, Math.floor(waveWidth / 4)));
              const visibleWave = getVisibleTimelineCells(left + 4, waveWidth, waveCount, renderStartPx, renderEndPx);

              return (
                <div
                  key={aud.id}
                  data-clip-id={aud.id}
                  data-testid={`audio-layer-${aud.id}`}
                  data-lane={lane}
                  data-layer-drag="true"
                  className={`cc-layer-clip ${isMultiSelected ? 'multi-selected' : isSelected ? 'selected' : ''}`}
                  style={{
                    top: lane * 32,
                    left,
                    width,
                    background: 'rgba(16, 185, 129, 0.28)',
                    border: '1px solid rgba(16, 185, 129, 0.72)',
                    color: '#d1fae5',
                    paddingLeft: multiSelectMode || isMultiSelected ? 22 : 7,
                  }}
                  onPointerDown={(e) =>
                    handleFreeLayerPointerDown(e, 'audio', aud.id, aud.timelineStart, 'audio-move')
                  }
                  onPointerMove={moveDragOp}
                  onPointerUp={endDragOp}
                  onPointerCancel={endDragOp}
                >
                  {(multiSelectMode || isMultiSelected) && (
                    <span className={`cc-multi-check ${isMultiSelected ? 'checked' : ''}`}>
                      {isMultiSelected && <Check size={9} strokeWidth={3.2} />}
                    </span>
                  )}
                  {/* Visual Waveform Bars */}
                  {wave.length > 0 && (
                    <div
                      data-testid={`timeline-waveform-${aud.id}`}
                      data-rendered-bars={visibleWave.length}
                      style={{
                        position: 'absolute',
                        inset: '2px 4px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 2,
                        opacity: 0.45,
                        pointerEvents: 'none',
                        overflow: 'hidden',
                      }}
                    >
                      {visibleWave.map(({ index: i, left: cellLeft, width: cellWidth }) => (
                        <div
                          key={i}
                          style={{
                            position: 'absolute',
                            left: cellLeft,
                            width: Math.max(1, cellWidth - 2),
                            top: '50%',
                            transform: 'translateY(-50%)',
                            height: `${Math.round(wave[Math.min(wave.length - 1, Math.floor(i / waveCount * wave.length))] * 100)}%`,
                            background: '#34d399',
                            borderRadius: 1,
                          }}
                        />
                      ))}
                    </div>
                  )}

                  {/* Visual Fade-In / Fade-Out Ramp Indicators */}
                  {aud.fadeIn > 0.05 && width > 12 && (
                    <div
                      data-testid={`audio-fadein-bar-${aud.id}`}
                      style={{
                        position: 'absolute',
                        left: 0,
                        top: 0,
                        bottom: 0,
                        width: Math.min(width * 0.5, aud.fadeIn * pxPerSec),
                        background:
                          'linear-gradient(to right, rgba(0,0,0,0.68), rgba(0,229,223,0))',
                        borderLeft: '2px solid rgba(0, 229, 223, 0.8)',
                        pointerEvents: 'none',
                        zIndex: 1,
                      }}
                    />
                  )}
                  {aud.fadeOut > 0.05 && width > 12 && (
                    <div
                      data-testid={`audio-fadeout-bar-${aud.id}`}
                      style={{
                        position: 'absolute',
                        right: 0,
                        top: 0,
                        bottom: 0,
                        width: Math.min(width * 0.5, aud.fadeOut * pxPerSec),
                        background:
                          'linear-gradient(to left, rgba(0,0,0,0.68), rgba(251,146,60,0))',
                        borderRight: '2px solid rgba(251, 146, 60, 0.8)',
                        pointerEvents: 'none',
                        zIndex: 1,
                      }}
                    />
                  )}

                  <span
                    style={{
                      position: 'relative',
                      zIndex: 2,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                    }}
                  >
                    <span>♪ {aud.name}</span>
                    {(aud.muted || Math.abs(aud.volume - 1) > 0.02) && (
                      <span
                        style={{
                          fontSize: 8,
                          fontWeight: 800,
                          background: aud.muted
                            ? 'rgba(255,69,58,0.85)'
                            : 'rgba(52,211,153,0.9)',
                          color: '#000',
                          borderRadius: 3,
                          padding: '0 3px',
                        }}
                      >
                        {aud.muted ? 'MUDO' : `${Math.round(aud.volume * 100)}%`}
                      </span>
                    )}
                    {aud.ducking?.enabled && (
                      <span
                        style={{
                          fontSize: 8,
                          fontWeight: 800,
                          background: 'rgba(0,229,223,0.9)',
                          color: '#000',
                          borderRadius: 3,
                          padding: '0 3px',
                        }}
                      >
                        DUCK
                      </span>
                    )}
                    {aud.bpm ? (
                      <span style={{ fontSize: 8, color: '#facc15', fontWeight: 700 }}>
                        {aud.bpm}BPM
                      </span>
                    ) : null}
                  </span>

                  {/* Beat Marker Dots (Yellow CapCut Beats) */}
                  {(aud.beats || [])
                    .filter((b) => b >= aud.trimStart && b <= aud.trimEnd &&
                      isMarkerVisible(left + Math.max(2, Math.min(width - 2, (b - aud.trimStart) * pxPerSec))))
                    .map((b, idx) => (
                      <div
                        key={idx}
                        style={{
                          position: 'absolute',
                          left: Math.max(2, Math.min(width - 2, (b - aud.trimStart) * pxPerSec)),
                          bottom: 2,
                          width: 5,
                          height: 5,
                          borderRadius: '50%',
                          background: '#facc15',
                          boxShadow: '0 0 4px rgba(250, 204, 21, 0.9)',
                          transform: 'translateX(-50%)',
                          pointerEvents: 'none',
                          zIndex: 4,
                        }}
                      />
                    ))}

                  {/* Volume Keyframe Diamonds */}
                  {(aud.volumeKeyframes || []).filter((vkf) =>
                    isMarkerVisible(left + Math.max(3, Math.min(width - 3, vkf.time * pxPerSec))),
                  ).map((vkf) => (
                    <div
                      key={vkf.id}
                      style={{
                        position: 'absolute',
                        left: Math.max(3, Math.min(width - 3, vkf.time * pxPerSec)),
                        top: 3,
                        width: 6,
                        height: 6,
                        background: '#00E5DF',
                        border: '1px solid #000',
                        transform: 'translateX(-50%) rotate(45deg)',
                        pointerEvents: 'none',
                        zIndex: 5,
                      }}
                    />
                  ))}

                  {isSelected && (
                    <>
                      <div
                        data-trim-handle="true"
                        className="cc-trim-handle compact left"
                        onPointerDown={(e) =>
                          beginDragOp(e, {
                            kind: 'audio-trim',
                            clipId: aud.id,
                            edge: 'start',
                            startX: e.clientX,
                            initStart: aud.timelineStart,
                            initTrimStart: aud.trimStart,
                            initTrimEnd: aud.trimEnd,
                            beforeSnapshot: structuredClone(project),
                          })
                        }
                        onPointerMove={moveDragOp}
                        onPointerUp={endDragOp}
                        onPointerCancel={endDragOp}
                      >
                        <div className="cc-trim-handle-bar" />
                      </div>
                      <div
                        data-trim-handle="true"
                        className="cc-trim-handle compact right"
                        onPointerDown={(e) =>
                          beginDragOp(e, {
                            kind: 'audio-trim',
                            clipId: aud.id,
                            edge: 'end',
                            startX: e.clientX,
                            initStart: aud.timelineStart,
                            initTrimStart: aud.trimStart,
                            initTrimEnd: aud.trimEnd,
                            beforeSnapshot: structuredClone(project),
                          })
                        }
                        onPointerMove={moveDragOp}
                        onPointerUp={endDragOp}
                        onPointerCancel={endDragOp}
                      >
                        <div className="cc-trim-handle-bar" />
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* LAYER 4: SUBTITLES / TEXT TRACK (N Camadas) */}
        <div style={{ position: 'relative', height: textTrackH, flexShrink: 0 }}>
          <button
            type="button"
            data-testid="add-text-layer-track-btn"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => addTextClipAt(playback.getTime())}
            style={layerPillStyle('#f59e0b')}
            title="Adicionar nova camada de Legenda / Texto na linha atual"
          >
            <Type size={11} />
            <span>+ Texto{textClips.length > 0 ? ` (${textClips.length})` : ''}</span>
          </button>

          <div
            ref={(el) => {
              stripRefs.current[5] = el;
            }}
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              height: textTrackH,
              transform: initialTrackTransform,
              willChange: 'transform',
            }}
          >
            {visibleText.map(({ item: txt }) => {
              const left = txt.timelineStart * pxPerSec;
              const width = Math.max(6, txt.duration * pxPerSec);
              const lane = textLanes.laneById[txt.id] ?? 0;
              const isMultiSelected = selectedKeySet.has(`text:${txt.id}`);
              const isSelected =
                !multiSelectMode &&
                selectedLayer?.kind === 'text' &&
                selectedLayer.id === txt.id;

              return (
                <div
                  key={txt.id}
                  data-clip-id={txt.id}
                  data-testid={`text-layer-${txt.id}`}
                  data-lane={lane}
                  data-layer-drag="true"
                  className={`cc-layer-clip ${isMultiSelected ? 'multi-selected' : isSelected ? 'selected' : ''}`}
                  style={{
                    top: lane * 32,
                    left,
                    width,
                    background: 'rgba(245, 158, 11, 0.28)',
                    border: '1px solid rgba(245, 158, 11, 0.75)',
                    color: '#fef3c7',
                    paddingLeft: multiSelectMode || isMultiSelected ? 22 : 7,
                  }}
                  onPointerDown={(e) =>
                    handleFreeLayerPointerDown(e, 'text', txt.id, txt.timelineStart, 'text-move')
                  }
                  onPointerMove={moveDragOp}
                  onPointerUp={endDragOp}
                  onPointerCancel={endDragOp}
                >
                  {(multiSelectMode || isMultiSelected) && (
                    <span className={`cc-multi-check ${isMultiSelected ? 'checked' : ''}`}>
                      {isMultiSelected && <Check size={9} strokeWidth={3.2} />}
                    </span>
                  )}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    T {txt.text}
                  </span>

                  {isSelected && (
                    <>
                      <div
                        data-trim-handle="true"
                        className="cc-trim-handle compact left"
                        onPointerDown={(e) =>
                          beginDragOp(e, {
                            kind: 'text-trim',
                            clipId: txt.id,
                            edge: 'start',
                            startX: e.clientX,
                            initStart: txt.timelineStart,
                            initDuration: txt.duration,
                            beforeSnapshot: structuredClone(project),
                          })
                        }
                        onPointerMove={moveDragOp}
                        onPointerUp={endDragOp}
                        onPointerCancel={endDragOp}
                      >
                        <div className="cc-trim-handle-bar" />
                      </div>
                      <div
                        data-trim-handle="true"
                        className="cc-trim-handle compact right"
                        onPointerDown={(e) =>
                          beginDragOp(e, {
                            kind: 'text-trim',
                            clipId: txt.id,
                            edge: 'end',
                            startX: e.clientX,
                            initStart: txt.timelineStart,
                            initDuration: txt.duration,
                            beforeSnapshot: structuredClone(project),
                          })
                        }
                        onPointerMove={moveDragOp}
                        onPointerUp={endDragOp}
                        onPointerCancel={endDragOp}
                      >
                        <div className="cc-trim-handle-bar" />
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
        </>
      )}
    </div>
  );
};

function layerPillStyle(color: string): React.CSSProperties {
  return {
    position: 'absolute',
    left: 6,
    top: 1,
    zIndex: 28,
    height: 26,
    padding: '0 7px',
    borderRadius: 6,
    background: 'rgba(18, 18, 22, 0.92)',
    border: `1px solid ${color}66`,
    color,
    fontSize: 9,
    fontWeight: 700,
    display: 'inline-flex',
    alignItems: 'center',
    gap: 3,
    cursor: 'pointer',
  };
}
