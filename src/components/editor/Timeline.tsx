import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Film,
  Music,
  Plus,
  Sparkles,
  Type,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  getAudioClipDuration,
  getClipDuration,
  getTotalProjectDuration,
  getTotalTimelineDuration,
} from '../../engine/math/timelineOps';
import type { PlaybackController } from '../../engine/playback/PlaybackController';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import type { Project } from '../../types/editor';
import { formatTimeShort } from '../../utils/format';

interface TimelineProps {
  playback: PlaybackController;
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
    };

export const Timeline: React.FC<TimelineProps> = ({ playback }) => {
  const project = useEditorStore(getActiveProjectFromStore);
  const mediaMap = useEditorStore((s) => s.mediaMap);
  const selectedLayer = useEditorStore((s) => s.selectedLayer);
  const pxPerSec = useEditorStore((s) => s.pxPerSec);

  const selectClip = useEditorStore((s) => s.selectClip);
  const selectLayer = useEditorStore((s) => s.selectLayer);
  const setPxPerSec = useEditorStore((s) => s.setPxPerSec);
  const trimClipAbsolute = useEditorStore((s) => s.trimClipAbsolute);
  const trimAdjustmentClipAbsolute = useEditorStore((s) => s.trimAdjustmentClipAbsolute);
  const moveAdjustmentClipAbsolute = useEditorStore((s) => s.moveAdjustmentClipAbsolute);
  const trimAudioClipAbsolute = useEditorStore((s) => s.trimAudioClipAbsolute);
  const moveAudioClipAbsolute = useEditorStore((s) => s.moveAudioClipAbsolute);
  const trimTextClipAbsolute = useEditorStore((s) => s.trimTextClipAbsolute);
  const moveTextClipAbsolute = useEditorStore((s) => s.moveTextClipAbsolute);
  const commitHistorySnapshot = useEditorStore((s) => s.commitHistorySnapshot);
  const toggleGlobalMuted = useEditorStore((s) => s.toggleGlobalMuted);
  const setShowMediaPicker = useEditorStore((s) => s.setShowMediaPicker);
  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const addAdjustmentLayerAt = useEditorStore((s) => s.addAdjustmentLayerAt);
  const addTextClipAt = useEditorStore((s) => s.addTextClipAt);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [currentTime, setCurrentTime] = useState(playback.getTime());
  const [containerWidth, setContainerWidth] = useState(390);

  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const panStateRef = useRef<{
    startX: number;
    startTime: number;
    moved: boolean;
  } | null>(null);
  const pinchStartRef = useRef<{ dist: number; pxPerSec: number } | null>(null);
  const dragOpRef = useRef<ActiveDragOp | null>(null);

  useEffect(() => {
    return playback.subscribe((t) => {
      setCurrentTime(t);
    });
  }, [playback]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => setContainerWidth(el.clientWidth || 390);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const totalDuration = useMemo(
    () => (project ? getTotalProjectDuration(project) : 0),
    [project],
  );
  const videoTrackEnd = useMemo(
    () => (project ? getTotalTimelineDuration(project.clips) : 0),
    [project],
  );

  const tickStepSec = pxPerSec >= 110 ? 0.5 : pxPerSec >= 55 ? 1 : 2;
  const ticks = useMemo(() => {
    const arr: { t: number; major: boolean }[] = [];
    const maxT = Math.max(8, Math.ceil(totalDuration + 4));
    for (let t = 0; t <= maxT + 0.001; t += tickStepSec) {
      const rounded = Number(t.toFixed(2));
      const major = Math.abs(rounded % (tickStepSec * 2)) < 0.01 || rounded === 0;
      arr.push({ t: rounded, major });
    }
    return arr;
  }, [totalDuration, tickStepSec]);

  if (!project) return null;

  const centerOffsetPx = containerWidth / 2;
  const trackLeftPx = centerOffsetPx - currentTime * pxPerSec;

  const handleContainerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('[data-trim-handle="true"]')) return;
    if ((e.target as HTMLElement).closest('[data-layer-drag="true"]')) return;
    if ((e.target as HTMLElement).closest('button')) return;

    const el = containerRef.current;
    if (!el) return;
    el.setPointerCapture(e.pointerId);
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointersRef.current.size === 2) {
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
    }
  };

  const handleContainerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!activePointersRef.current.has(e.pointerId)) return;
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointersRef.current.size === 2 && pinchStartRef.current) {
      const pts = Array.from(activePointersRef.current.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const ratio = dist / pinchStartRef.current.dist;
      setPxPerSec(pinchStartRef.current.pxPerSec * ratio);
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
    activePointersRef.current.delete(e.pointerId);
    if (activePointersRef.current.size < 2) {
      pinchStartRef.current = null;
    }
    if (activePointersRef.current.size === 0 && panStateRef.current) {
      if (!panStateRef.current.moved) {
        const clickedClip = (e.target as HTMLElement).closest('[data-clip-id]');
        if (!clickedClip) {
          selectLayer(null);
        }
      }
      panStateRef.current = null;
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      setPxPerSec(pxPerSec * (e.deltaY < 0 ? 1.12 : 0.89));
      return;
    }
    const deltaX = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    const nextTime = Math.max(0, Math.min(totalDuration, playback.getTime() + deltaX / pxPerSec));
    playback.seek(nextTime);
  };

  // Unified drag handlers for trim & move on all 4 layers
  const beginDragOp = (e: React.PointerEvent<HTMLElement>, op: ActiveDragOp) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    if (playback.getIsPlaying()) playback.pause();
    dragOpRef.current = op;
  };

  const moveDragOp = (e: React.PointerEvent<HTMLElement>) => {
    const op = dragOpRef.current;
    if (!op) return;
    e.stopPropagation();
    const totalDx = e.clientX - op.startX;
    const totalDeltaSec = totalDx / pxPerSec;

    switch (op.kind) {
      case 'video-trim':
        trimClipAbsolute(op.clipId, op.edge, op.initTrimStart, op.initTrimEnd, totalDeltaSec);
        break;
      case 'adj-trim':
        trimAdjustmentClipAbsolute(
          op.clipId,
          op.edge,
          op.initStart,
          op.initDuration,
          totalDeltaSec,
        );
        break;
      case 'adj-move':
        if (Math.abs(totalDx) > 4) op.moved = true;
        if (op.moved) moveAdjustmentClipAbsolute(op.clipId, op.initStart, totalDeltaSec);
        break;
      case 'audio-trim':
        trimAudioClipAbsolute(
          op.clipId,
          op.edge,
          op.initStart,
          op.initTrimStart,
          op.initTrimEnd,
          totalDeltaSec,
        );
        break;
      case 'audio-move':
        if (Math.abs(totalDx) > 4) op.moved = true;
        if (op.moved) moveAudioClipAbsolute(op.clipId, op.initStart, totalDeltaSec);
        break;
      case 'text-trim':
        trimTextClipAbsolute(op.clipId, op.edge, op.initStart, op.initDuration, totalDeltaSec);
        break;
      case 'text-move':
        if (Math.abs(totalDx) > 4) op.moved = true;
        if (op.moved) moveTextClipAbsolute(op.clipId, op.initStart, totalDeltaSec);
        break;
    }
  };

  const endDragOp = (e: React.PointerEvent<HTMLElement>) => {
    const op = dragOpRef.current;
    if (!op) return;
    e.stopPropagation();
    if (
      op.kind === 'video-trim' ||
      op.kind === 'adj-trim' ||
      op.kind === 'audio-trim' ||
      op.kind === 'text-trim' ||
      ('moved' in op && op.moved)
    ) {
      commitHistorySnapshot(op.beforeSnapshot);
    }
    dragOpRef.current = null;
  };

  const adjClips = project.adjustmentClips || [];
  const audioClips = project.audioClips || [];
  const textClips = project.textClips || [];

  return (
    <div
      ref={containerRef}
      data-testid="timeline-container"
      className="cc-timeline-container"
      onPointerDown={handleContainerPointerDown}
      onPointerMove={handleContainerPointerMove}
      onPointerUp={handleContainerPointerUp}
      onPointerCancel={handleContainerPointerUp}
      onWheel={handleWheel}
    >
      {/* Fixed Center White Playhead */}
      <div className="cc-playhead-line">
        <div className="cc-playhead-cap" />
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
          onClick={() => setPxPerSec(pxPerSec * 0.8)}
          aria-label="Diminuir zoom da timeline"
        >
          <ZoomOut size={12} color="#9ca3af" />
        </button>
        <button
          type="button"
          className="cc-icon-btn"
          style={{ padding: 3 }}
          onClick={() => setPxPerSec(pxPerSec * 1.25)}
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
        }}
      >
        {ticks.map(({ t, major }) => {
          const x = trackLeftPx + t * pxPerSec;
          if (x < -40 || x > containerWidth + 40) return null;
          return (
            <div
              key={t}
              style={{
                position: 'absolute',
                left: x,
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
          );
        })}
      </div>

      {/* Scrollable Multi-Layer Tracks (4 CapCut Layers: Vídeo, Efeito/Ajuste, Áudio, Legendas) */}
      <div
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

          <div style={{ position: 'absolute', left: trackLeftPx, top: 0, height: 52 }}>
            {project.clips.map((clip) => {
              const dur = getClipDuration(clip);
              const left = clip.timelineStart * pxPerSec;
              const width = Math.max(26, dur * pxPerSec);
              const isSelected =
                selectedLayer?.kind === 'video' && selectedLayer.id === clip.id;
              const asset = mediaMap[clip.mediaId];
              const thumbs = asset?.thumbnails ?? [];
              const thumbCount = Math.max(1, Math.ceil(width / 42));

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
                  data-testid={`timeline-clip-${clip.id}`}
                  className={`cc-clip-block ${isSelected ? 'selected' : ''}`}
                  style={{ left, width }}
                  onClick={(e) => {
                    e.stopPropagation();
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
                    {Array.from({ length: thumbCount }).map((_, idx) => {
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
                            flex: '1 1 0',
                            minWidth: 0,
                            height: '100%',
                            objectFit: 'cover',
                            pointerEvents: 'none',
                          }}
                        />
                      ) : (
                        <div
                          key={idx}
                          style={{
                            flex: 1,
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
                  {(clip.keyframes || []).map((kf) => (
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

                  {/* Duration Badge */}
                  <div
                    className="tabular-nums"
                    style={{
                      position: 'absolute',
                      top: 3,
                      left: 5,
                      background: 'rgba(0,0,0,0.68)',
                      color: '#ffffff',
                      fontSize: 9,
                      fontWeight: 600,
                      padding: '1px 5px',
                      borderRadius: 4,
                      pointerEvents: 'none',
                    }}
                  >
                    {dur.toFixed(1)}s{clip.speed !== 1 ? ` · ${clip.speed}x` : ''}
                  </div>

                  {/* Draggable White Trim Handles */}
                  {isSelected && (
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

        {/* LAYER 2: EFFECTS & COLOR ADJUSTMENTS TRACK */}
        <div style={{ position: 'relative', height: 30, flexShrink: 0 }}>
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => addAdjustmentLayerAt(playback.getTime(), 'none', true)}
            style={layerPillStyle('#a855f7')}
            title="Adicionar camada de Ajuste de Cor / Efeito"
          >
            <Sparkles size={11} />
            <span>Efeito</span>
          </button>

          <div style={{ position: 'absolute', left: trackLeftPx, top: 0, height: 28 }}>
            {adjClips.map((adj) => {
              const left = adj.timelineStart * pxPerSec;
              const width = Math.max(28, adj.duration * pxPerSec);
              const isSelected =
                selectedLayer?.kind === 'adjustment' && selectedLayer.id === adj.id;
              return (
                <div
                  key={adj.id}
                  data-clip-id={adj.id}
                  data-layer-drag="true"
                  className={`cc-layer-clip ${isSelected ? 'selected' : ''}`}
                  style={{
                    left,
                    width,
                    background: 'rgba(139, 92, 246, 0.34)',
                    border: '1px solid rgba(168, 85, 247, 0.7)',
                    color: '#ede9fe',
                  }}
                  onPointerDown={(e) => {
                    selectLayer({ kind: 'adjustment', id: adj.id });
                    beginDragOp(e, {
                      kind: 'adj-move',
                      clipId: adj.id,
                      startX: e.clientX,
                      initStart: adj.timelineStart,
                      moved: false,
                      beforeSnapshot: structuredClone(project),
                    });
                  }}
                  onPointerMove={moveDragOp}
                  onPointerUp={endDragOp}
                  onPointerCancel={endDragOp}
                >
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

        {/* LAYER 3: AUDIO TRACK */}
        <div style={{ position: 'relative', height: 30, flexShrink: 0 }}>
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

          <div style={{ position: 'absolute', left: trackLeftPx, top: 0, height: 28 }}>
            {audioClips.map((aud) => {
              const dur = getAudioClipDuration(aud);
              const left = aud.timelineStart * pxPerSec;
              const width = Math.max(28, dur * pxPerSec);
              const isSelected =
                selectedLayer?.kind === 'audio' && selectedLayer.id === aud.id;
              const wave = mediaMap[aud.mediaId]?.waveform ?? [];

              return (
                <div
                  key={aud.id}
                  data-clip-id={aud.id}
                  data-layer-drag="true"
                  className={`cc-layer-clip ${isSelected ? 'selected' : ''}`}
                  style={{
                    left,
                    width,
                    background: 'rgba(16, 185, 129, 0.28)',
                    border: '1px solid rgba(16, 185, 129, 0.72)',
                    color: '#d1fae5',
                  }}
                  onPointerDown={(e) => {
                    selectLayer({ kind: 'audio', id: aud.id });
                    beginDragOp(e, {
                      kind: 'audio-move',
                      clipId: aud.id,
                      startX: e.clientX,
                      initStart: aud.timelineStart,
                      moved: false,
                      beforeSnapshot: structuredClone(project),
                    });
                  }}
                  onPointerMove={moveDragOp}
                  onPointerUp={endDragOp}
                  onPointerCancel={endDragOp}
                >
                  {/* Visual Waveform Bars */}
                  {wave.length > 0 && (
                    <div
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
                      {wave.map((amp, i) => (
                        <div
                          key={i}
                          style={{
                            flex: 1,
                            minWidth: 1.5,
                            height: `${Math.round(amp * 100)}%`,
                            background: '#34d399',
                            borderRadius: 1,
                          }}
                        />
                      ))}
                    </div>
                  )}

                  <span style={{ position: 'relative', zIndex: 2, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    ♪ {aud.name}
                  </span>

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

        {/* LAYER 4: SUBTITLES / TEXT TRACK */}
        <div style={{ position: 'relative', height: 30, flexShrink: 0 }}>
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => addTextClipAt(playback.getTime())}
            style={layerPillStyle('#f59e0b')}
            title="Adicionar Legenda / Texto"
          >
            <Type size={11} />
            <span>Texto</span>
          </button>

          <div style={{ position: 'absolute', left: trackLeftPx, top: 0, height: 28 }}>
            {textClips.map((txt) => {
              const left = txt.timelineStart * pxPerSec;
              const width = Math.max(28, txt.duration * pxPerSec);
              const isSelected =
                selectedLayer?.kind === 'text' && selectedLayer.id === txt.id;

              return (
                <div
                  key={txt.id}
                  data-clip-id={txt.id}
                  data-layer-drag="true"
                  className={`cc-layer-clip ${isSelected ? 'selected' : ''}`}
                  style={{
                    left,
                    width,
                    background: 'rgba(245, 158, 11, 0.28)',
                    border: '1px solid rgba(245, 158, 11, 0.75)',
                    color: '#fef3c7',
                  }}
                  onPointerDown={(e) => {
                    selectLayer({ kind: 'text', id: txt.id });
                    beginDragOp(e, {
                      kind: 'text-move',
                      clipId: txt.id,
                      startX: e.clientX,
                      initStart: txt.timelineStart,
                      moved: false,
                      beforeSnapshot: structuredClone(project),
                    });
                  }}
                  onPointerMove={moveDragOp}
                  onPointerUp={endDragOp}
                  onPointerCancel={endDragOp}
                >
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
