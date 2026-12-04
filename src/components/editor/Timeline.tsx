import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, SlidersHorizontal, Volume2, VolumeX, ZoomIn, ZoomOut } from 'lucide-react';
import {
  getClipDuration,
  getTotalTimelineDuration,
} from '../../engine/math/timelineOps';
import type { PlaybackController } from '../../engine/playback/PlaybackController';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import { formatTimeShort } from '../../utils/format';

interface TimelineProps {
  playback: PlaybackController;
}

export const Timeline: React.FC<TimelineProps> = ({ playback }) => {
  const project = useEditorStore(getActiveProjectFromStore);
  const mediaMap = useEditorStore((s) => s.mediaMap);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const pxPerSec = useEditorStore((s) => s.pxPerSec);
  const selectClip = useEditorStore((s) => s.selectClip);
  const setPxPerSec = useEditorStore((s) => s.setPxPerSec);
  const trimClip = useEditorStore((s) => s.trimClip);
  const commitHistorySnapshot = useEditorStore((s) => s.commitHistorySnapshot);
  const toggleGlobalMuted = useEditorStore((s) => s.toggleGlobalMuted);
  const setShowMediaPicker = useEditorStore((s) => s.setShowMediaPicker);
  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [currentTime, setCurrentTime] = useState(playback.getTime());
  const [containerWidth, setContainerWidth] = useState(390);

  // Active gesture state refs
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const panStateRef = useRef<{
    startX: number;
    startTime: number;
    moved: boolean;
  } | null>(null);
  const pinchStartRef = useRef<{ dist: number; pxPerSec: number } | null>(null);
  const trimDragRef = useRef<{
    clipId: string;
    edge: 'start' | 'end';
    lastX: number;
    beforeSnapshot: NonNullable<typeof project>;
  } | null>(null);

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
    () => (project ? getTotalTimelineDuration(project.clips) : 0),
    [project],
  );

  // Ruler tick marks adaptive to pxPerSec
  const tickStepSec = pxPerSec >= 110 ? 0.5 : pxPerSec >= 55 ? 1 : 2;
  const ticks = useMemo(() => {
    const arr: { t: number; major: boolean }[] = [];
    const maxT = Math.max(6, Math.ceil(totalDuration + 3));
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
    // Do not start timeline pan if user pressed a trim handle
    if ((e.target as HTMLElement).closest('[data-trim-handle="true"]')) return;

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
      // Tap on empty timeline background deselects clip
      if (!panStateRef.current.moved) {
        const clickedClip = (e.target as HTMLElement).closest('[data-clip-id]');
        if (!clickedClip) {
          selectClip(null);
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

  const startTrimDrag = (
    e: React.PointerEvent<HTMLDivElement>,
    clipId: string,
    edge: 'start' | 'end',
  ) => {
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    if (playback.getIsPlaying()) playback.pause();
    trimDragRef.current = {
      clipId,
      edge,
      lastX: e.clientX,
      beforeSnapshot: structuredClone(project),
    };
  };

  const moveTrimDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = trimDragRef.current;
    if (!drag) return;
    e.stopPropagation();
    const dx = e.clientX - drag.lastX;
    if (Math.abs(dx) < 1) return;
    drag.lastX = e.clientX;
    const deltaSec = dx / pxPerSec;
    trimClip(drag.clipId, drag.edge, deltaSec, false);
  };

  const endTrimDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = trimDragRef.current;
    if (!drag) return;
    e.stopPropagation();
    commitHistorySnapshot(drag.beforeSnapshot);
    trimDragRef.current = null;
  };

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

      {/* Discrete Zoom Controls (helpful on desktop & one-hand mobile) */}
      <div
        style={{
          position: 'absolute',
          top: 4,
          right: 8,
          zIndex: 30,
          display: 'flex',
          gap: 2,
          background: 'rgba(18,18,20,0.78)',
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

      {/* Left Track Mute Button (CapCut style) */}
      <button
        type="button"
        data-testid="mute-audio-btn"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={toggleGlobalMuted}
        style={{
          position: 'absolute',
          left: 8,
          top: 44,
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
          backdropFilter: 'blur(6px)',
        }}
        title={project.globalMuted ? 'Ativar áudio' : 'Silenciar áudio do clipe'}
      >
        {project.globalMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
        <span style={{ fontSize: 8, fontWeight: 600 }}>
          {project.globalMuted ? 'Mudo' : 'Áudio'}
        </span>
      </button>

      {/* Main Video Track */}
      <div
        style={{
          position: 'relative',
          height: 76,
          marginTop: 14,
        }}
      >
        <div
          style={{
            position: 'absolute',
            left: trackLeftPx,
            top: 0,
            height: 58,
          }}
        >
          {project.clips.map((clip) => {
            const dur = getClipDuration(clip);
            const left = clip.timelineStart * pxPerSec;
            const width = Math.max(24, dur * pxPerSec);
            const isSelected = selectedClipId === clip.id;
            const asset = mediaMap[clip.mediaId];
            const thumbs = asset?.thumbnails ?? [];
            const thumbCount = Math.max(1, Math.ceil(width / 44));

            const inWidth =
              clip.animation.inType !== 'none'
                ? Math.min(width * 0.48, clip.animation.inDuration * pxPerSec)
                : 0;
            const outWidth =
              clip.animation.outType !== 'none'
                ? Math.min(width * 0.48, clip.animation.outDuration * pxPerSec)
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
                        ? thumbs[Math.min(thumbs.length - 1, Math.floor((idx / thumbCount) * thumbs.length))]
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
                        style={{ flex: 1, background: '#26262b' }}
                      />
                    );
                  })}
                </div>

                {/* Animation In / Out Indicator Strips */}
                {inWidth > 0 && (
                  <div
                    style={{
                      position: 'absolute',
                      left: 0,
                      bottom: 0,
                      width: inWidth,
                      height: 4,
                      background: '#34d399',
                      borderBottomLeftRadius: 4,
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
                      borderBottomRightRadius: 4,
                    }}
                  />
                )}

                {/* Duration & Speed Badge */}
                <div
                  className="tabular-nums"
                  style={{
                    position: 'absolute',
                    top: 4,
                    left: 5,
                    background: 'rgba(0,0,0,0.65)',
                    color: '#ffffff',
                    fontSize: 10,
                    fontWeight: 600,
                    padding: '1px 5px',
                    borderRadius: 4,
                    pointerEvents: 'none',
                  }}
                >
                  {dur.toFixed(1)}s{clip.speed !== 1 ? ` · ${clip.speed}x` : ''}
                </div>

                {/* White Trim Handles (CapCut signature) */}
                {isSelected && (
                  <>
                    <div
                      data-trim-handle="true"
                      data-testid="trim-handle-left"
                      className="cc-trim-handle left"
                      onPointerDown={(e) => startTrimDrag(e, clip.id, 'start')}
                      onPointerMove={moveTrimDrag}
                      onPointerUp={endTrimDrag}
                      onPointerCancel={endTrimDrag}
                    >
                      <div className="cc-trim-handle-bar" />
                    </div>
                    <div
                      data-trim-handle="true"
                      data-testid="trim-handle-right"
                      className="cc-trim-handle right"
                      onPointerDown={(e) => startTrimDrag(e, clip.id, 'end')}
                      onPointerMove={moveTrimDrag}
                      onPointerUp={endTrimDrag}
                      onPointerCancel={endTrimDrag}
                    >
                      <div className="cc-trim-handle-bar" />
                    </div>
                  </>
                )}
              </div>
            );
          })}

          {/* Add Clip (+) White Button at End of Track */}
          <button
            type="button"
            data-testid="timeline-add-clip-btn"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => setShowMediaPicker(true)}
            style={{
              position: 'absolute',
              left: totalDuration * pxPerSec + 12,
              top: 13,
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
              boxShadow: '0 4px 12px rgba(0,0,0,0.5)',
            }}
            title="Adicionar mais vídeos"
          >
            <Plus size={19} strokeWidth={2.8} />
          </button>
        </div>

        {/* Global Adjustment Layer Strip (when active) */}
        {project.hasGlobalAdjustmentLayer && (
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => setActiveDrawer('adjust', 'global')}
            style={{
              position: 'absolute',
              left: Math.max(48, trackLeftPx),
              top: 62,
              width: Math.max(96, totalDuration * pxPerSec),
              height: 18,
              borderRadius: 5,
              background: 'rgba(0, 229, 223, 0.22)',
              border: '1px solid rgba(0, 229, 223, 0.55)',
              color: '#00E5DF',
              fontSize: 10,
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              padding: '0 6px',
              cursor: 'pointer',
              overflow: 'hidden',
              whiteSpace: 'nowrap',
            }}
          >
            <SlidersHorizontal size={10} />
            <span>Camada de Ajuste Global</span>
          </button>
        )}
      </div>
    </div>
  );
};
