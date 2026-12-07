import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, ClipboardPaste, Copy, Diamond, Eye, Frame, Plus, RotateCcw, Trash2 } from 'lucide-react';
import {
  MAX_KEYFRAME_ZOOM,
  extractKeyframePoseSnapshot,
  getClipDuration,
  keyframePoseToViewportRect,
  resolveEditableKeyframePose,
  viewportRectToKeyframePose,
} from '../../engine/math/timelineOps';
import type { PlaybackController } from '../../engine/playback/PlaybackController';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import type { KeyframeEasing, Project, TransformKeyframe } from '../../types/editor';
import { CapCutSlider } from './CapCutSlider';

interface KeyframeZoomPanelProps {
  playback: PlaybackController;
}

const EASING_OPTIONS: { id: KeyframeEasing; label: string }[] = [
  { id: 'linear', label: 'Linear' },
  { id: 'ease-in-out', label: 'Suave' },
  { id: 'ease-out', label: 'Desacelerar' },
  { id: 'ease-in', label: 'Acelerar' },
];

export const KeyframeZoomPanel: React.FC<KeyframeZoomPanelProps> = ({ playback }) => {
  const project = useEditorStore(getActiveProjectFromStore);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const activeDrawer = useEditorStore((s) => s.activeDrawer);
  const keyframeViewMode = useEditorStore((s) => s.keyframeViewMode);
  const setKeyframeViewMode = useEditorStore((s) => s.setKeyframeViewMode);
  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const upsertClipKeyframe = useEditorStore((s) => s.upsertClipKeyframe);
  const deleteClipKeyframe = useEditorStore((s) => s.deleteClipKeyframe);
  const commitHistorySnapshot = useEditorStore((s) => s.commitHistorySnapshot);
  const copiedKeyframePose = useEditorStore((s) => s.copiedKeyframePose);
  const setCopiedKeyframePose = useEditorStore((s) => s.setCopiedKeyframePose);
  const showToast = useEditorStore((s) => s.showToast);

  const [playheadSec, setPlayheadSec] = useState(playback.getTime());
  const sliderSnapRef = useRef<Project | undefined>(undefined);

  useEffect(() => {
    if (activeDrawer !== 'keyframes') return;
    let lastUpdate = 0;
    return playback.subscribe((t, playing) => {
      const now = performance.now();
      if (!playing || now - lastUpdate >= 66) {
        lastUpdate = now;
        setPlayheadSec(t);
      }
    });
  }, [playback, activeDrawer]);

  if (!project || activeDrawer !== 'keyframes' || !selectedClipId) return null;
  const clip = project.clips.find((c) => c.id === selectedClipId);
  if (!clip) return null;

  const clipDur = getClipDuration(clip);
  const localTime = Math.max(0, Math.min(clipDur, playheadSec - clip.timelineStart));
  const keyframes = [...(clip.keyframes || [])].sort((a, b) => a.time - b.time);

  // Use exact keyframe pose when snapped so Linear/Easing transitions NEVER drift zoom or axes!
  const { activeKf, pose: basePose, easing: currentEasing } = resolveEditableKeyframePose(
    keyframes,
    localTime,
  );
  const viewRect = keyframePoseToViewportRect(basePose);

  const seekLocal = (tLocal: number) => {
    const clamped = Math.max(0, Math.min(clipDur, tLocal));
    playback.seek(clip.timelineStart + clamped);
  };

  const handleSetField = (
    patch: Partial<{ zoom: number; panX: number; panY: number; rotationDeg: number; easing: KeyframeEasing }>,
    commit = true,
  ) => {
    let nextZoom = patch.zoom ?? basePose.zoom;
    let nextPanX = patch.panX ?? basePose.panX;
    let nextPanY = patch.panY ?? basePose.panY;

    if (patch.zoom !== undefined && patch.panX === undefined && patch.panY === undefined) {
      const framing = viewportRectToKeyframePose(viewRect.cx, viewRect.cy, patch.zoom, true);
      nextZoom = framing.zoom;
      nextPanX = framing.panX;
      nextPanY = framing.panY;
    }

    upsertClipKeyframe(
      clip.id,
      {
        id: activeKf?.id,
        time: activeKf ? activeKf.time : localTime,
        zoom: nextZoom,
        panX: nextPanX,
        panY: nextPanY,
        rotationDeg: patch.rotationDeg ?? basePose.rotationDeg,
        easing: patch.easing ?? currentEasing,
      },
      commit,
    );
  };

  const jumpPrev = () => {
    const prev = [...keyframes].reverse().find((k) => k.time < localTime - 0.06);
    if (prev) seekLocal(prev.time);
    else seekLocal(0);
  };

  const jumpNext = () => {
    const next = keyframes.find((k) => k.time > localTime + 0.06);
    if (next) seekLocal(next.time);
    else seekLocal(clipDur);
  };

  const copyPinPose = (kf: TransformKeyframe) => {
    const snap = extractKeyframePoseSnapshot(kf, kf.easing, kf.id, kf.time);
    setCopiedKeyframePose(snap);
    showToast(`Pin ${kf.time.toFixed(2)}s (${snap.zoom.toFixed(2)}x) copiado`);
  };

  const copyCurrentPose = () => {
    if (activeKf) {
      copyPinPose(activeKf);
      return;
    }
    const snap = extractKeyframePoseSnapshot(basePose, currentEasing, undefined, localTime);
    setCopiedKeyframePose(snap);
    showToast(`Quadro ${snap.zoom.toFixed(2)}x copiado`);
  };

  const pasteCopiedPose = () => {
    if (!copiedKeyframePose) return;
    handleSetField(
      {
        zoom: copiedKeyframePose.zoom,
        panX: copiedKeyframePose.panX,
        panY: copiedKeyframePose.panY,
        rotationDeg: copiedKeyframePose.rotationDeg,
        easing: copiedKeyframePose.easing,
      },
      true,
    );
    const targetTime = activeKf ? activeKf.time : localTime;
    showToast(`Estado ${copiedKeyframePose.zoom.toFixed(2)}x colado em ${targetTime.toFixed(2)}s`);
  };

  return (
    <div
      data-testid="keyframes-panel"
      style={{
        background: '#121215',
        borderTop: '1px solid rgba(255,255,255,0.08)',
        padding: '8px 12px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        flexShrink: 0,
      }}
    >
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Diamond size={14} color="#facc15" fill="#facc15" />
          <span style={{ fontSize: 13, fontWeight: 700 }}>Zoom & Keyframes</span>
          <span className="tabular-nums" style={{ fontSize: 11, color: '#00E5DF', fontWeight: 700 }}>
            {localTime.toFixed(2)}s / {clipDur.toFixed(2)}s
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button type="button" className="cc-icon-btn" onClick={jumpPrev} title="Keyframe anterior">
            <ChevronLeft size={16} />
          </button>
          <button
            type="button"
            data-testid="toggle-keyframe-btn"
            onClick={() => {
              if (activeKf) {
                deleteClipKeyframe(clip.id, activeKf.id);
              } else {
                handleSetField({});
              }
            }}
            style={{
              background: activeKf ? 'rgba(250, 204, 21, 0.2)' : '#1f1f26',
              border: activeKf ? '1px solid #facc15' : '1px solid rgba(255,255,255,0.14)',
              color: activeKf ? '#facc15' : '#ffffff',
              borderRadius: 999,
              padding: '4px 10px',
              fontSize: 11,
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              cursor: 'pointer',
            }}
          >
            {activeKf ? <Trash2 size={12} /> : <Plus size={12} />}
            <span>{activeKf ? 'Remover ◆' : 'Marcar ◆'}</span>
          </button>
          <button type="button" className="cc-icon-btn" onClick={jumpNext} title="Próximo keyframe">
            <ChevronRight size={16} />
          </button>
          <button
            type="button"
            className="cc-icon-btn"
            onClick={() => setActiveDrawer(null)}
            aria-label="Concluir keyframes"
          >
            <Check size={19} color="#00E5DF" strokeWidth={2.7} />
          </button>
        </div>
      </div>

      {/* Vegas-style Mini-Timeline Scrubber for the Clip */}
      <div
        style={{
          position: 'relative',
          height: 28,
          background: '#0b0b0e',
          borderRadius: 8,
          border: '1px solid rgba(255,255,255,0.1)',
          display: 'flex',
          alignItems: 'center',
          padding: '0 10px',
        }}
      >
        <input
          type="range"
          data-testid="kf-time-scrubber"
          min={0}
          max={clipDur}
          step={0.02}
          value={localTime}
          onChange={(e) => seekLocal(Number(e.target.value))}
          style={{ width: '100%', accentColor: '#00E5DF', position: 'relative', zIndex: 2 }}
        />
        {keyframes.map((kf) => {
          const pct = (kf.time / Math.max(0.05, clipDur)) * 100;
          const isCurrent = activeKf?.id === kf.id;
          return (
            <button
              key={kf.id}
              type="button"
              onClick={() => seekLocal(kf.time)}
              title={`${kf.time.toFixed(2)}s · ${Math.round(kf.zoom * 100)}%`}
              style={{
                position: 'absolute',
                left: `calc(10px + (100% - 20px) * ${pct / 100})`,
                top: '50%',
                width: isCurrent ? 12 : 9,
                height: isCurrent ? 12 : 9,
                background: isCurrent ? '#00E5DF' : '#facc15',
                border: '1.5px solid #000',
                transform: 'translate(-50%, -50%) rotate(45deg)',
                padding: 0,
                cursor: 'pointer',
                zIndex: 5,
              }}
            />
          );
        })}
      </div>

      {/* Vegas Timestamp Chips with 1-tap per-pin Copy */}
      {keyframes.length > 0 && (
        <div className="no-scrollbar" style={{ display: 'flex', gap: 6, overflowX: 'auto' }}>
          {keyframes.map((kf, idx) => {
            const isCurrent = activeKf?.id === kf.id;
            const isCopied = copiedKeyframePose?.sourcePinId === kf.id;
            return (
              <div
                key={kf.id}
                data-testid={`kf-chip-${idx}`}
                style={{
                  flexShrink: 0,
                  display: 'inline-flex',
                  alignItems: 'center',
                  background: isCurrent ? 'rgba(0, 229, 223, 0.16)' : '#1a1a20',
                  border: isCurrent
                    ? '1px solid #00E5DF'
                    : isCopied
                      ? '1px solid rgba(0, 229, 223, 0.45)'
                      : '1px solid rgba(255,255,255,0.08)',
                  borderRadius: 999,
                  overflow: 'hidden',
                }}
              >
                <button
                  type="button"
                  data-testid={`kf-chip-seek-${idx}`}
                  onClick={() => seekLocal(kf.time)}
                  className="tabular-nums"
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: isCurrent ? '#00E5DF' : '#e5e7eb',
                    padding: '3px 8px',
                    fontSize: 10,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  ◆ {kf.time.toFixed(2)}s · {Math.round(kf.zoom * 100)}%
                </button>
                <button
                  type="button"
                  data-testid={`kf-chip-copy-${idx}`}
                  onClick={() => copyPinPose(kf)}
                  title="Copiar estado deste pin"
                  aria-label={`Copiar pin ${idx + 1}`}
                  style={{
                    background: isCopied ? 'rgba(0, 229, 223, 0.18)' : 'transparent',
                    border: 'none',
                    borderLeft: '1px solid rgba(255,255,255,0.12)',
                    color: isCopied ? '#00E5DF' : '#9ca3af',
                    padding: '3px 7px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                  }}
                >
                  {isCopied ? <Check size={11} strokeWidth={2.6} /> : <Copy size={11} />}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Direct Framing Toolbar Row 1: Retângulo vs Prévia + Hint */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            data-testid="kf-view-frame-btn"
            onClick={() => setKeyframeViewMode('frame')}
            style={{
              background: keyframeViewMode === 'frame' ? 'rgba(0, 229, 223, 0.18)' : '#1a1a20',
              border:
                keyframeViewMode === 'frame'
                  ? '1px solid #00E5DF'
                  : '1px solid rgba(255,255,255,0.08)',
              color: keyframeViewMode === 'frame' ? '#00E5DF' : '#d1d5db',
              borderRadius: 7,
              padding: '4px 8px',
              fontSize: 10.5,
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              cursor: 'pointer',
            }}
          >
            <Frame size={12} />
            <span>Retângulo</span>
          </button>
          <button
            type="button"
            data-testid="kf-view-preview-btn"
            onClick={() => setKeyframeViewMode('preview')}
            style={{
              background: keyframeViewMode === 'preview' ? 'rgba(0, 229, 223, 0.18)' : '#1a1a20',
              border:
                keyframeViewMode === 'preview'
                  ? '1px solid #00E5DF'
                  : '1px solid rgba(255,255,255,0.08)',
              color: keyframeViewMode === 'preview' ? '#00E5DF' : '#d1d5db',
              borderRadius: 7,
              padding: '4px 8px',
              fontSize: 10.5,
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              cursor: 'pointer',
            }}
          >
            <Eye size={12} />
            <span>Prévia</span>
          </button>
        </div>

        <span style={{ fontSize: 10, color: '#9ca3af', flex: 1, textAlign: 'right', minWidth: 120 }}>
          {keyframeViewMode === 'frame'
            ? 'Arraste o retângulo ou cantos no vídeo'
            : 'Arraste ou faça pinça no vídeo'}
        </span>
      </div>

      {/* Direct Framing Toolbar Row 2: Copiar estado do pin / Colar estado / Reset 1x */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1 }}>
          <button
            type="button"
            data-testid="kf-copy-btn"
            onClick={copyCurrentPose}
            style={{
              background: '#1a1a20',
              border: '1px solid rgba(255,255,255,0.12)',
              color: '#e5e7eb',
              borderRadius: 7,
              padding: '4px 9px',
              fontSize: 10.5,
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              cursor: 'pointer',
            }}
          >
            <Copy size={11} />
            <span>{activeKf ? 'Copiar pin' : 'Copiar quadro'}</span>
          </button>
          <button
            type="button"
            data-testid="kf-paste-btn"
            disabled={!copiedKeyframePose}
            onClick={pasteCopiedPose}
            style={{
              background: copiedKeyframePose ? 'rgba(0, 229, 223, 0.16)' : '#16161b',
              border: copiedKeyframePose
                ? '1px solid #00E5DF'
                : '1px solid rgba(255,255,255,0.06)',
              color: copiedKeyframePose ? '#00E5DF' : '#6b7280',
              opacity: copiedKeyframePose ? 1 : 0.55,
              borderRadius: 7,
              padding: '4px 9px',
              fontSize: 10.5,
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              cursor: copiedKeyframePose ? 'pointer' : 'not-allowed',
            }}
          >
            <ClipboardPaste size={11} />
            <span>
              {copiedKeyframePose ? `Colar ${copiedKeyframePose.zoom.toFixed(2)}x` : 'Colar estado'}
            </span>
          </button>
        </div>

        <button
          type="button"
          data-testid="kf-reset-btn"
          onClick={() => handleSetField({ zoom: 1, panX: 0, panY: 0 }, true)}
          style={{
            background: '#1a1a20',
            border: '1px solid rgba(255,255,255,0.1)',
            color: '#e5e7eb',
            borderRadius: 7,
            padding: '4px 8px',
            fontSize: 10.5,
            fontWeight: 700,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            cursor: 'pointer',
            flexShrink: 0,
          }}
        >
          <RotateCcw size={11} />
          <span>Reset 1x</span>
        </button>
      </div>

      {/* Zoom Fine Slider + Quick Multipliers */}
      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 2 }}>
          <span className="tabular-nums" style={{ fontSize: 11, color: '#9ca3af', fontWeight: 600 }}>
            Zoom <strong style={{ color: '#00E5DF' }}>{basePose.zoom.toFixed(2)}x</strong>
          </span>
          <div style={{ display: 'flex', gap: 4 }}>
            {[1, 1.5, 2, 3, 4, MAX_KEYFRAME_ZOOM].map((z) => (
              <button
                key={z}
                type="button"
                onClick={() => handleSetField({ zoom: z }, true)}
                style={{
                  background: Math.abs(basePose.zoom - z) < 0.05 ? '#00E5DF' : '#1f1f26',
                  color: Math.abs(basePose.zoom - z) < 0.05 ? '#000' : '#d1d5db',
                  border: 'none',
                  borderRadius: 5,
                  padding: '2px 6px',
                  fontSize: 10,
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                {z}x
              </button>
            ))}
          </div>
        </div>
        <CapCutSlider
          testId="kf-zoom-slider"
          value={Math.round(basePose.zoom * 100)}
          min={100}
          max={MAX_KEYFRAME_ZOOM * 100}
          step={2}
          defaultValue={100}
          onCommitStart={() => {
            sliderSnapRef.current = structuredClone(project);
          }}
          onChange={(pct) => handleSetField({ zoom: pct / 100 }, false)}
          onCommitEnd={() => {
            if (sliderSnapRef.current) {
              commitHistorySnapshot(sliderSnapRef.current);
              sliderSnapRef.current = undefined;
            }
          }}
        />
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <span style={{ fontSize: 10, color: '#9ca3af', fontWeight: 600 }}>Transição:</span>
        <div style={{ display: 'flex', gap: 4, flex: 1, justifyContent: 'flex-end' }}>
          {EASING_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => handleSetField({ easing: opt.id }, true)}
              style={{
                background: currentEasing === opt.id ? '#262630' : 'transparent',
                border:
                  currentEasing === opt.id
                    ? '1px solid #00E5DF'
                    : '1px solid rgba(255,255,255,0.08)',
                color: currentEasing === opt.id ? '#00E5DF' : '#9ca3af',
                borderRadius: 6,
                padding: '3px 7px',
                fontSize: 10,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};
