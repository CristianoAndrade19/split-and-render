import React, { useRef } from 'react';
import {
  Check,
  FlipHorizontal2,
  FlipVertical2,
  Maximize2,
  RotateCcw,
  RotateCw,
} from 'lucide-react';
import { computeCropForPreset, createDefaultCrop } from '../../engine/math/timelineOps';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import type { CropPreset } from '../../types/editor';
import { CapCutSlider } from './CapCutSlider';

const CROP_PRESETS: { id: CropPreset; label: string }[] = [
  { id: 'original', label: 'Original' },
  { id: 'free', label: 'Livre' },
  { id: '9:16', label: '9:16' },
  { id: '16:9', label: '16:9' },
  { id: '1:1', label: '1:1' },
  { id: '4:5', label: '4:5' },
  { id: '4:3', label: '4:3' },
  { id: '3:4', label: '3:4' },
];

export const CropTransformPanel: React.FC = () => {
  const project = useEditorStore(getActiveProjectFromStore);
  const mediaMap = useEditorStore((s) => s.mediaMap);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const activeDrawer = useEditorStore((s) => s.activeDrawer);

  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const updateClipCrop = useEditorStore((s) => s.updateClipCrop);
  const rotateClip = useEditorStore((s) => s.rotateClip);
  const toggleClipMirror = useEditorStore((s) => s.toggleClipMirror);
  const toggleClipMirrorV = useEditorStore((s) => s.toggleClipMirrorV);
  const toggleClipScaleMode = useEditorStore((s) => s.toggleClipScaleMode);
  const commitHistorySnapshot = useEditorStore((s) => s.commitHistorySnapshot);

  const beforeRef = useRef<NonNullable<typeof project> | null>(null);

  if (!project || activeDrawer !== 'crop' || !selectedClipId) return null;
  const clip = project.clips.find((c) => c.id === selectedClipId);
  if (!clip) return null;

  const asset = mediaMap[clip.mediaId];
  const rawAspect = asset && asset.height > 0 ? asset.width / asset.height : 9 / 16;
  const crop = clip.crop || createDefaultCrop();

  const applyPreset = (preset: CropPreset) => {
    const next = computeCropForPreset(rawAspect, preset, crop.fineRotationDeg);
    updateClipCrop(clip.id, next, true);
  };

  return (
    <div
      data-testid="crop-panel"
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
      {/* Top Bar */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span style={{ fontSize: 13, fontWeight: 700 }}>Recortar & Transformar</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            onClick={() => updateClipCrop(clip.id, createDefaultCrop(), true)}
            style={{
              background: '#1c1c22',
              border: '1px solid rgba(255,255,255,0.08)',
              borderRadius: 999,
              padding: '4px 9px',
              color: '#d1d5db',
              fontSize: 11,
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              cursor: 'pointer',
            }}
          >
            <RotateCcw size={12} /> Redefinir
          </button>
          <button
            type="button"
            className="cc-icon-btn"
            onClick={() => setActiveDrawer(null)}
            aria-label="Concluir recorte"
          >
            <Check size={20} color="#00E5DF" strokeWidth={2.7} />
          </button>
        </div>
      </div>

      {/* Quick Transform Buttons: Girar 90, Espelhar H, Espelhar V, Preencher */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6 }}>
        <button type="button" onClick={() => rotateClip(clip.id)} style={actionChipStyle(clip.rotation !== 0)}>
          <RotateCw size={15} />
          <span>Girar {clip.rotation}°</span>
        </button>
        <button type="button" onClick={() => toggleClipMirror(clip.id)} style={actionChipStyle(clip.mirrorH)}>
          <FlipHorizontal2 size={15} />
          <span>Espelhar H</span>
        </button>
        <button type="button" onClick={() => toggleClipMirrorV(clip.id)} style={actionChipStyle(clip.mirrorV)}>
          <FlipVertical2 size={15} />
          <span>Espelhar V</span>
        </button>
        <button
          type="button"
          onClick={() => toggleClipScaleMode(clip.id)}
          style={actionChipStyle(clip.scaleMode === 'fill')}
        >
          <Maximize2 size={15} />
          <span>{clip.scaleMode === 'fill' ? 'Preencher' : 'Ajustar'}</span>
        </button>
      </div>

      {/* Fine Straighten / Rotation Slider (-45° .. +45°) */}
      <CapCutSlider
        label="Rotação livre (°)"
        value={crop.fineRotationDeg}
        min={-45}
        max={45}
        step={1}
        defaultValue={0}
        onCommitStart={() => {
          beforeRef.current = structuredClone(project);
        }}
        onCommitEnd={() => {
          if (beforeRef.current) {
            commitHistorySnapshot(beforeRef.current);
            beforeRef.current = null;
          }
        }}
        onChange={(deg) => updateClipCrop(clip.id, { fineRotationDeg: deg })}
      />

      {/* Crop Aspect Presets */}
      <div className="no-scrollbar" style={{ display: 'flex', gap: 6, overflowX: 'auto' }}>
        {CROP_PRESETS.map((p) => {
          const active = crop.preset === p.id;
          return (
            <button
              key={p.id}
              type="button"
              onClick={() => applyPreset(p.id)}
              style={{
                flexShrink: 0,
                minWidth: 54,
                padding: '6px 10px',
                borderRadius: 8,
                background: active ? 'rgba(0, 229, 223, 0.16)' : '#1a1a20',
                border: active ? '1.5px solid #00E5DF' : '1px solid rgba(255,255,255,0.08)',
                color: active ? '#00E5DF' : '#e5e7eb',
                fontSize: 11,
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              {p.label}
            </button>
          );
        })}
      </div>

      <div style={{ fontSize: 10, color: '#6b7280', textAlign: 'center' }}>
        Arraste as alças ciano nas bordas do vídeo acima para recortar livremente.
      </div>
    </div>
  );
};

function actionChipStyle(active: boolean): React.CSSProperties {
  return {
    background: active ? 'rgba(0, 229, 223, 0.16)' : '#1b1b21',
    border: active ? '1px solid #00E5DF' : '1px solid rgba(255,255,255,0.08)',
    borderRadius: 8,
    padding: '7px 4px',
    color: active ? '#00E5DF' : '#e5e7eb',
    fontSize: 10,
    fontWeight: 600,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 3,
    cursor: 'pointer',
  };
}
