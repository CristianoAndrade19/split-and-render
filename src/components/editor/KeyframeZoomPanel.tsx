import React, { useEffect, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Diamond, Plus, Trash2 } from 'lucide-react';
import { evaluateClipKeyframes, getClipDuration } from '../../engine/math/timelineOps';
import type { PlaybackController } from '../../engine/playback/PlaybackController';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import type { KeyframeEasing } from '../../types/editor';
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
  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const upsertClipKeyframe = useEditorStore((s) => s.upsertClipKeyframe);
  const deleteClipKeyframe = useEditorStore((s) => s.deleteClipKeyframe);

  const [playheadSec, setPlayheadSec] = useState(playback.getTime());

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

  const activeKf = keyframes.find((k) => Math.abs(k.time - localTime) < 0.08) ?? null;
  const currentPose = evaluateClipKeyframes(keyframes, localTime);
  const currentEasing: KeyframeEasing = activeKf?.easing ?? 'ease-in-out';

  const seekLocal = (tLocal: number) => {
    const clamped = Math.max(0, Math.min(clipDur, tLocal));
    playback.seek(clip.timelineStart + clamped);
  };

  const handleSetField = (patch: Partial<{ zoom: number; panX: number; panY: number; rotationDeg: number; easing: KeyframeEasing }>) => {
    upsertClipKeyframe(clip.id, {
      id: activeKf?.id,
      time: activeKf ? activeKf.time : localTime,
      zoom: patch.zoom ?? currentPose.zoom,
      panX: patch.panX ?? currentPose.panX,
      panY: patch.panY ?? currentPose.panY,
      rotationDeg: patch.rotationDeg ?? currentPose.rotationDeg,
      easing: patch.easing ?? currentEasing,
    });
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

      {/* Vegas Timestamp Chips */}
      {keyframes.length > 0 && (
        <div className="no-scrollbar" style={{ display: 'flex', gap: 6, overflowX: 'auto' }}>
          {keyframes.map((kf) => {
            const isCurrent = activeKf?.id === kf.id;
            return (
              <button
                key={kf.id}
                type="button"
                onClick={() => seekLocal(kf.time)}
                className="tabular-nums"
                style={{
                  flexShrink: 0,
                  background: isCurrent ? 'rgba(0, 229, 223, 0.16)' : '#1a1a20',
                  border: isCurrent ? '1px solid #00E5DF' : '1px solid rgba(255,255,255,0.08)',
                  color: isCurrent ? '#00E5DF' : '#e5e7eb',
                  borderRadius: 999,
                  padding: '3px 9px',
                  fontSize: 10,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                ◆ {kf.time.toFixed(2)}s · {Math.round(kf.zoom * 100)}%
              </button>
            );
          })}
        </div>
      )}

      {/* Zoom Slider + Quick Multipliers */}
      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 2 }}>
          <span style={{ fontSize: 11, color: '#9ca3af', fontWeight: 600 }}>Zoom</span>
          <div style={{ display: 'flex', gap: 4 }}>
            {[1, 1.3, 1.6, 2, 3].map((z) => (
              <button
                key={z}
                type="button"
                onClick={() => handleSetField({ zoom: z })}
                style={{
                  background: Math.abs(currentPose.zoom - z) < 0.05 ? '#00E5DF' : '#1f1f26',
                  color: Math.abs(currentPose.zoom - z) < 0.05 ? '#000' : '#d1d5db',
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
          value={Math.round(currentPose.zoom * 100)}
          min={100}
          max={400}
          step={2}
          defaultValue={100}
          onChange={(pct) => handleSetField({ zoom: pct / 100 })}
        />
      </div>

      {/* Pan X, Pan Y & Easing */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        <CapCutSlider
          label="Posição X"
          value={Math.round(currentPose.panX * 100)}
          min={-100}
          max={100}
          step={2}
          defaultValue={0}
          onChange={(v) => handleSetField({ panX: v / 100 })}
        />
        <CapCutSlider
          label="Posição Y"
          value={Math.round(currentPose.panY * 100)}
          min={-100}
          max={100}
          step={2}
          defaultValue={0}
          onChange={(v) => handleSetField({ panY: v / 100 })}
        />
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <span style={{ fontSize: 10, color: '#9ca3af', fontWeight: 600 }}>Transição:</span>
        <div style={{ display: 'flex', gap: 4, flex: 1, justifyContent: 'flex-end' }}>
          {EASING_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => handleSetField({ easing: opt.id })}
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
