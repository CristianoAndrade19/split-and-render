import React, { useRef } from 'react';
import { Check, CopyCheck, Play, Shuffle } from 'lucide-react';
import { getClipDuration } from '../../engine/math/timelineOps';
import type { PlaybackController } from '../../engine/playback/PlaybackController';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import type { TransitionType } from '../../types/editor';
import { CapCutSlider } from './CapCutSlider';

interface TransitionPanelProps {
  playback: PlaybackController;
}

const TRANSITION_OPTIONS: { id: TransitionType; label: string; color: string }[] = [
  { id: 'none', label: 'Nenhuma', color: '#4b5563' },
  { id: 'dissolve', label: 'Dissolver', color: '#00E5DF' },
  { id: 'zoom-in', label: 'Zoom In', color: '#38bdf8' },
  { id: 'zoom-out', label: 'Zoom Out', color: '#60a5fa' },
  { id: 'slide-left', label: 'Desl. Esq.', color: '#34d399' },
  { id: 'slide-right', label: 'Desl. Dir.', color: '#10b981' },
  { id: 'slide-up', label: 'Desl. Cima', color: '#a78bfa' },
  { id: 'flash-black', label: 'Flash Preto', color: '#6b7280' },
  { id: 'flash-white', label: 'Flash Branco', color: '#f9fafb' },
  { id: 'glitch', label: 'Glitch RGB', color: '#f43f5e' },
  { id: 'spin', label: 'Giro', color: '#f59e0b' },
];

export const TransitionPanel: React.FC<TransitionPanelProps> = ({ playback }) => {
  const project = useEditorStore(getActiveProjectFromStore);
  const activeDrawer = useEditorStore((s) => s.activeDrawer);
  const activeTransitionClipId = useEditorStore((s) => s.activeTransitionClipId);
  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const setClipTransition = useEditorStore((s) => s.setClipTransition);
  const applyTransitionToAllCuts = useEditorStore((s) => s.applyTransitionToAllCuts);
  const commitHistorySnapshot = useEditorStore((s) => s.commitHistorySnapshot);

  const beforeRef = useRef<NonNullable<typeof project> | null>(null);

  if (!project || activeDrawer !== 'transition') return null;

  const clipIndex = project.clips.findIndex((c) => c.id === activeTransitionClipId);
  const clip = clipIndex >= 0 ? project.clips[clipIndex] : project.clips[0];
  if (!clip || clipIndex >= project.clips.length - 1) return null;

  const currentType: TransitionType = clip.transitionOut?.type ?? 'none';
  const currentDur = clip.transitionOut?.duration ?? 0.6;
  const cutTime = clip.timelineStart + getClipDuration(clip);

  const previewCut = (durSec: number) => {
    const startT = Math.max(0, cutTime - durSec * 0.65);
    playback.seek(startT);
    void playback.play();
  };

  return (
    <div
      data-testid="transition-panel"
      style={{
        background: '#121215',
        borderTop: '1px solid rgba(255,255,255,0.08)',
        padding: '8px 12px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 9,
        flexShrink: 0,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Shuffle size={14} color="#00E5DF" />
          <span style={{ fontSize: 13, fontWeight: 700 }}>
            Transição (Corte #{clipIndex + 1} → #{clipIndex + 2})
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            onClick={() => previewCut(currentDur)}
            style={{
              background: '#1e1e26',
              border: '1px solid rgba(255,255,255,0.12)',
              borderRadius: 999,
              padding: '4px 9px',
              color: '#e5e7eb',
              fontSize: 10,
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              cursor: 'pointer',
            }}
          >
            <Play size={10} fill="#ffffff" /> Testar
          </button>
          <button
            type="button"
            className="cc-icon-btn"
            onClick={() => setActiveDrawer(null)}
            aria-label="Concluir transição"
          >
            <Check size={20} color="#00E5DF" strokeWidth={2.7} />
          </button>
        </div>
      </div>

      {/* Horizontal Transition Cards */}
      <div className="no-scrollbar" style={{ display: 'flex', gap: 7, overflowX: 'auto' }}>
        {TRANSITION_OPTIONS.map((opt) => {
          const active = currentType === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              onClick={() => {
                if (opt.id === 'none') {
                  setClipTransition(clip.id, undefined, true);
                } else {
                  setClipTransition(clip.id, { type: opt.id, duration: currentDur }, true);
                  playback.seek(Math.max(0, cutTime - 0.02));
                }
              }}
              style={{
                flexShrink: 0,
                width: 72,
                padding: '8px 6px',
                borderRadius: 10,
                background: active ? 'rgba(0, 229, 223, 0.16)' : '#1b1b22',
                border: active ? '1.5px solid #00E5DF' : '1px solid rgba(255,255,255,0.08)',
                color: active ? '#00E5DF' : '#e5e7eb',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 6,
                cursor: 'pointer',
              }}
            >
              <div
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: 6,
                  background: opt.color,
                  border: '1px solid rgba(255,255,255,0.2)',
                }}
              />
              <span style={{ fontSize: 10, fontWeight: 600, textAlign: 'center' }}>
                {opt.label}
              </span>
            </button>
          );
        })}
      </div>

      {/* Duration Slider + Apply to All */}
      {currentType !== 'none' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <CapCutSlider
            label="Duração da transição (s)"
            value={Number(currentDur.toFixed(2))}
            min={0.1}
            max={2.0}
            step={0.05}
            defaultValue={0.6}
            onCommitStart={() => {
              beforeRef.current = structuredClone(project);
            }}
            onCommitEnd={() => {
              if (beforeRef.current) {
                commitHistorySnapshot(beforeRef.current);
                beforeRef.current = null;
              }
            }}
            onChange={(val) => {
              setClipTransition(clip.id, { type: currentType, duration: val });
            }}
          />

          <button
            type="button"
            onClick={() => applyTransitionToAllCuts({ type: currentType, duration: currentDur })}
            style={{
              width: '100%',
              background: '#1c1c24',
              border: '1px solid rgba(0, 229, 223, 0.38)',
              borderRadius: 8,
              padding: '7px 10px',
              color: '#00E5DF',
              fontSize: 11,
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              cursor: 'pointer',
            }}
          >
            <CopyCheck size={14} /> Aplicar a todos os cortes
          </button>
        </div>
      )}
    </div>
  );
};
