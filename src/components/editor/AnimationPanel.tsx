import React, { useRef, useState } from 'react';
import { Check, Sparkles, Ban } from 'lucide-react';
import { ANIMATION_IN_OPTIONS, ANIMATION_OUT_OPTIONS } from '../../constants/adjustments';
import { getClipDuration } from '../../engine/math/timelineOps';
import type { PlaybackController } from '../../engine/playback/PlaybackController';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import type { AnimationInType, AnimationOutType } from '../../types/editor';
import { CapCutSlider } from './CapCutSlider';

interface AnimationPanelProps {
  playback: PlaybackController;
}

export const AnimationPanel: React.FC<AnimationPanelProps> = ({ playback }) => {
  const project = useEditorStore(getActiveProjectFromStore);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const activeDrawer = useEditorStore((s) => s.activeDrawer);
  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const updateClipAnimation = useEditorStore((s) => s.updateClipAnimation);
  const commitHistorySnapshot = useEditorStore((s) => s.commitHistorySnapshot);

  const [tab, setTab] = useState<'in' | 'out'>('in');
  const beforeCommitRef = useRef<NonNullable<typeof project> | null>(null);

  if (!project || activeDrawer !== 'animation' || !selectedClipId) return null;
  const clip = project.clips.find((c) => c.id === selectedClipId);
  if (!clip) return null;

  const clipDur = getClipDuration(clip);
  const currentType = tab === 'in' ? clip.animation.inType : clip.animation.outType;
  const currentDuration = tab === 'in' ? clip.animation.inDuration : clip.animation.outDuration;
  const options = tab === 'in' ? ANIMATION_IN_OPTIONS : ANIMATION_OUT_OPTIONS;

  const handleSelectOption = (id: AnimationInType | AnimationOutType) => {
    const snap = structuredClone(project);
    if (tab === 'in') {
      updateClipAnimation(clip.id, { inType: id as AnimationInType }, false);
      commitHistorySnapshot(snap);
      if (id !== 'none') {
        playback.seek(clip.timelineStart);
        playback.play();
      }
    } else {
      updateClipAnimation(clip.id, { outType: id as AnimationOutType }, false);
      commitHistorySnapshot(snap);
      if (id !== 'none') {
        const startPreview = Math.max(
          clip.timelineStart,
          clip.timelineStart + clipDur - clip.animation.outDuration - 0.15,
        );
        playback.seek(startPreview);
        playback.play();
      }
    }
  };

  return (
    <div
      data-testid="animation-panel"
      style={{
        background: '#121215',
        borderTop: '1px solid rgba(255,255,255,0.08)',
        padding: '8px 12px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        flexShrink: 0,
      }}
    >
      {/* Top Tabs: Entrada | Saída | Concluir */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', gap: 18 }}>
          <button
            type="button"
            data-testid="anim-tab-in"
            onClick={() => setTab('in')}
            style={{
              background: 'transparent',
              border: 'none',
              padding: '4px 2px',
              fontSize: 13,
              fontWeight: 700,
              color: tab === 'in' ? '#ffffff' : '#6b7280',
              borderBottom: tab === 'in' ? '2px solid #00E5DF' : '2px solid transparent',
              cursor: 'pointer',
            }}
          >
            Entrada
          </button>
          <button
            type="button"
            data-testid="anim-tab-out"
            onClick={() => setTab('out')}
            style={{
              background: 'transparent',
              border: 'none',
              padding: '4px 2px',
              fontSize: 13,
              fontWeight: 700,
              color: tab === 'out' ? '#ffffff' : '#6b7280',
              borderBottom: tab === 'out' ? '2px solid #00E5DF' : '2px solid transparent',
              cursor: 'pointer',
            }}
          >
            Saída
          </button>
        </div>

        <button
          type="button"
          data-testid="confirm-anim-btn"
          className="cc-icon-btn"
          onClick={() => setActiveDrawer(null)}
          aria-label="Concluir animação"
        >
          <Check size={20} color="#00E5DF" strokeWidth={2.7} />
        </button>
      </div>

      {/* Animation Cards Carousel */}
      <div
        className="no-scrollbar"
        style={{ display: 'flex', gap: 8, overflowX: 'auto', paddingBottom: 2 }}
      >
        {options.map((opt) => {
          const active = currentType === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              data-testid={`anim-opt-${tab}-${opt.id}`}
              onClick={() => handleSelectOption(opt.id)}
              style={{
                flexShrink: 0,
                width: 66,
                background: 'transparent',
                border: 'none',
                padding: 0,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 5,
                cursor: 'pointer',
              }}
            >
              <div
                style={{
                  width: 56,
                  height: 56,
                  borderRadius: 10,
                  background: active ? 'rgba(0, 229, 223, 0.14)' : '#1d1d22',
                  border: active
                    ? '2px solid #00E5DF'
                    : '1px solid rgba(255,255,255,0.1)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: active ? '#00E5DF' : '#e5e7eb',
                }}
              >
                {opt.id === 'none' ? (
                  <Ban size={20} color="#9ca3af" />
                ) : (
                  <Sparkles size={20} />
                )}
              </div>
              <span
                style={{
                  fontSize: 10,
                  fontWeight: active ? 700 : 500,
                  color: active ? '#00E5DF' : '#d1d5db',
                  textAlign: 'center',
                  lineHeight: 1.15,
                }}
              >
                {opt.label}
              </span>
            </button>
          );
        })}
      </div>

      {/* Duration Slider */}
      <div style={{ opacity: currentType === 'none' ? 0.35 : 1, pointerEvents: currentType === 'none' ? 'none' : 'auto' }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            fontSize: 11,
            color: '#9ca3af',
          }}
        >
          <span>Duração</span>
          <span className="tabular-nums" style={{ color: '#00E5DF', fontWeight: 700 }}>
            {currentDuration.toFixed(1)}s
          </span>
        </div>
        <CapCutSlider
          testId="anim-duration-slider"
          value={currentDuration}
          min={0.1}
          max={Math.max(0.2, Number(clipDur.toFixed(1)))}
          step={0.1}
          defaultValue={0.5}
          onCommitStart={() => {
            beforeCommitRef.current = structuredClone(project);
          }}
          onCommitEnd={() => {
            if (beforeCommitRef.current) {
              commitHistorySnapshot(beforeCommitRef.current);
              beforeCommitRef.current = null;
            }
          }}
          onChange={(val) => {
            if (tab === 'in') {
              updateClipAnimation(clip.id, { inDuration: val });
            } else {
              updateClipAnimation(clip.id, { outDuration: val });
            }
          }}
        />
      </div>
    </div>
  );
};
