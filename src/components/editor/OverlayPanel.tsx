import React, { useRef } from 'react';
import { Check, Layers, Scissors, Trash2, Upload } from 'lucide-react';
import type { PlaybackController } from '../../engine/playback/PlaybackController';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import type { BlendModeType } from '../../types/editor';
import { CapCutSlider } from './CapCutSlider';

interface OverlayPanelProps {
  playback: PlaybackController;
}

const BLEND_MODES: { id: BlendModeType; label: string }[] = [
  { id: 'normal', label: 'Normal' },
  { id: 'screen', label: 'Tela' },
  { id: 'multiply', label: 'Multiplicar' },
  { id: 'overlay', label: 'Sobrepor' },
  { id: 'lighten', label: 'Clarear' },
  { id: 'darken', label: 'Escurecer' },
  { id: 'soft-light', label: 'Luz Suave' },
];

export const OverlayPanel: React.FC<OverlayPanelProps> = ({ playback }) => {
  const project = useEditorStore(getActiveProjectFromStore);
  const activeDrawer = useEditorStore((s) => s.activeDrawer);
  const selectedLayer = useEditorStore((s) => s.selectedLayer);

  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const setMaskTarget = useEditorStore((s) => s.setMaskTarget);
  const addOverlayFilesToActiveProject = useEditorStore((s) => s.addOverlayFilesToActiveProject);
  const updateOverlayClip = useEditorStore((s) => s.updateOverlayClip);
  const deleteOverlayClip = useEditorStore((s) => s.deleteOverlayClip);
  const commitHistorySnapshot = useEditorStore((s) => s.commitHistorySnapshot);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const beforeRef = useRef<NonNullable<typeof project> | null>(null);

  if (!project || activeDrawer !== 'overlay') return null;

  const activeOverlay =
    selectedLayer?.kind === 'overlay'
      ? (project.overlayClips || []).find((ov) => ov.id === selectedLayer.id) ?? null
      : null;

  const startCommit = () => {
    beforeRef.current = structuredClone(project);
  };
  const endCommit = () => {
    if (beforeRef.current) {
      commitHistorySnapshot(beforeRef.current);
      beforeRef.current = null;
    }
  };

  return (
    <div
      data-testid="overlay-panel"
      className="no-scrollbar"
      style={{
        background: '#121215',
        borderTop: '1px solid rgba(255,255,255,0.08)',
        padding: '8px 12px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 9,
        maxHeight: 270,
        overflowY: 'auto',
        flexShrink: 0,
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="video/*,image/*"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          if (files.length > 0) {
            void addOverlayFilesToActiveProject(files, playback.getTime());
          }
          e.target.value = '';
        }}
      />

      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Layers size={15} color="#38bdf8" />
          <span style={{ fontSize: 13, fontWeight: 700 }}>
            {activeOverlay ? activeOverlay.name : 'Sobreposição (PiP)'}
          </span>
        </div>
        <button
          type="button"
          className="cc-icon-btn"
          onClick={() => setActiveDrawer(null)}
          aria-label="Concluir sobreposição"
        >
          <Check size={20} color="#00E5DF" strokeWidth={2.7} />
        </button>
      </div>

      {/* Add Overlay Upload Button */}
      <button
        type="button"
        data-testid="upload-overlay-btn"
        onClick={() => fileInputRef.current?.click()}
        style={{
          width: '100%',
          padding: '9px 12px',
          borderRadius: 10,
          background: 'rgba(56, 189, 248, 0.14)',
          border: '1px dashed rgba(56, 189, 248, 0.72)',
          color: '#38bdf8',
          fontSize: 12,
          fontWeight: 700,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
          cursor: 'pointer',
        }}
      >
        <Upload size={15} />
        <span>Adicionar vídeo ou imagem (Sobreposição)</span>
      </button>

      {activeOverlay ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {/* Blend Modes */}
          <div>
            <div style={{ fontSize: 10, color: '#9ca3af', fontWeight: 600, marginBottom: 4 }}>
              Modo de Mesclagem (Blend Mode)
            </div>
            <div className="no-scrollbar" style={{ display: 'flex', gap: 6, overflowX: 'auto' }}>
              {BLEND_MODES.map((bm) => {
                const active = activeOverlay.blendMode === bm.id;
                return (
                  <button
                    key={bm.id}
                    type="button"
                    onClick={() => updateOverlayClip(activeOverlay.id, { blendMode: bm.id }, true)}
                    style={{
                      flexShrink: 0,
                      padding: '5px 10px',
                      borderRadius: 8,
                      background: active ? 'rgba(56, 189, 248, 0.22)' : '#1b1b22',
                      border: active ? '1px solid #38bdf8' : '1px solid rgba(255,255,255,0.08)',
                      color: active ? '#7dd3fc' : '#d1d5db',
                      fontSize: 11,
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    {bm.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <CapCutSlider
              label="Opacidade (%)"
              value={Math.round(activeOverlay.opacity * 100)}
              min={0}
              max={100}
              step={2}
              defaultValue={100}
              onCommitStart={startCommit}
              onCommitEnd={endCommit}
              onChange={(v) => updateOverlayClip(activeOverlay.id, { opacity: v / 100 })}
            />
            <CapCutSlider
              label="Escala (%)"
              value={Math.round(activeOverlay.scale * 100)}
              min={15}
              max={200}
              step={2}
              defaultValue={48}
              onCommitStart={startCommit}
              onCommitEnd={endCommit}
              onChange={(v) => updateOverlayClip(activeOverlay.id, { scale: v / 100 })}
            />
          </div>

          <CapCutSlider
            label="Rotação (°)"
            value={Math.round(activeOverlay.rotationDeg)}
            min={-180}
            max={180}
            step={1}
            defaultValue={0}
            onCommitStart={startCommit}
            onCommitEnd={endCommit}
            onChange={(v) => updateOverlayClip(activeOverlay.id, { rotationDeg: v })}
          />

          <div style={{ fontSize: 10, color: '#6b7280', textAlign: 'center' }}>
            Arraste diretamente a caixa azul no vídeo para posicionar o PiP.
          </div>

          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              onClick={() => {
                setMaskTarget('overlay');
                setActiveDrawer('mask');
              }}
              style={{
                flex: 1,
                background: 'rgba(56, 189, 248, 0.14)',
                border: '1px solid rgba(56, 189, 248, 0.45)',
                borderRadius: 8,
                padding: '7px 10px',
                color: '#7dd3fc',
                fontSize: 11,
                fontWeight: 700,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 5,
                cursor: 'pointer',
              }}
            >
              <Scissors size={13} /> Máscara de Recorte
            </button>
            <button
              type="button"
              onClick={() => deleteOverlayClip(activeOverlay.id)}
              style={{
                flex: 1,
                background: '#1c1c22',
                border: '1px solid rgba(255,69,58,0.38)',
                borderRadius: 8,
                padding: '7px 10px',
                color: '#ff453a',
                fontSize: 11,
                fontWeight: 700,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 5,
                cursor: 'pointer',
              }}
            >
              <Trash2 size={13} /> Excluir
            </button>
          </div>
        </div>
      ) : (
        <div style={{ fontSize: 11, color: '#9ca3af', textAlign: 'center', padding: '6px 0' }}>
          Adicione uma foto, logo ou vídeo secundário por cima da cena com opacidade, escala e
          modos de mesclagem.
        </div>
      )}
    </div>
  );
};
