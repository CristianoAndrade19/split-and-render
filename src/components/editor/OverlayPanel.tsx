import React, { useMemo, useRef } from 'react';
import {
  ArrowUpToLine,
  Check,
  Layers,
  Maximize2,
  Minimize2,
  Plus,
  Scissors,
  SlidersHorizontal,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  Wand2,
} from 'lucide-react';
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
  const mediaMap = useEditorStore((s) => s.mediaMap);
  const activeDrawer = useEditorStore((s) => s.activeDrawer);
  const selectedLayer = useEditorStore((s) => s.selectedLayer);

  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const setMaskTarget = useEditorStore((s) => s.setMaskTarget);
  const addOverlayFilesToActiveProject = useEditorStore((s) => s.addOverlayFilesToActiveProject);
  const addProjectMediaAsOverlay = useEditorStore((s) => s.addProjectMediaAsOverlay);
  const promoteOverlayToMainTrack = useEditorStore((s) => s.promoteOverlayToMainTrack);
  const splitSelectedOverlayAtTime = useEditorStore((s) => s.splitSelectedOverlayAtTime);
  const updateOverlayClip = useEditorStore((s) => s.updateOverlayClip);
  const deleteOverlayClip = useEditorStore((s) => s.deleteOverlayClip);
  const commitHistorySnapshot = useEditorStore((s) => s.commitHistorySnapshot);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const beforeRef = useRef<NonNullable<typeof project> | null>(null);

  const projectVisualMedias = useMemo(() => {
    const seen = new Set<string>();
    const list: { id: string; name: string; kind: 'video' | 'image'; thumb?: string }[] = [];
    for (const c of project?.clips || []) {
      const a = mediaMap[c.mediaId];
      if (!a || a.kind === 'audio' || c.isFreezeFrame || seen.has(a.id)) continue;
      seen.add(a.id);
      list.push({ id: a.id, name: a.name, kind: a.kind === 'image' ? 'image' : 'video', thumb: a.thumbnails?.[0] });
    }
    for (const a of Object.values(mediaMap)) {
      if (!a || a.kind === 'audio' || seen.has(a.id)) continue;
      seen.add(a.id);
      list.push({ id: a.id, name: a.name, kind: a.kind === 'image' ? 'image' : 'video', thumb: a.thumbnails?.[0] });
    }
    return list;
  }, [project?.clips, mediaMap]);

  if (!project || activeDrawer !== 'overlay') return null;

  const overlayCount = (project.overlayClips || []).length;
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
            {activeOverlay ? activeOverlay.name : 'Camadas de Vídeo (PiP)'}
          </span>
          {overlayCount > 0 && (
            <span
              className="tabular-nums"
              style={{
                fontSize: 10,
                fontWeight: 700,
                background: 'rgba(56, 189, 248, 0.18)',
                color: '#7dd3fc',
                borderRadius: 999,
                padding: '1px 7px',
              }}
            >
              {overlayCount}
            </span>
          )}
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

      {/* Add Overlay Upload Button + Quick Reuse Existing Project Media */}
      <button
        type="button"
        data-testid="upload-overlay-btn"
        onClick={() => fileInputRef.current?.click()}
        style={{
          width: '100%',
          padding: '8px 12px',
          borderRadius: 10,
          background: 'rgba(56, 189, 248, 0.14)',
          border: '1px dashed rgba(56, 189, 248, 0.72)',
          color: '#38bdf8',
          fontSize: 11.5,
          fontWeight: 700,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
          cursor: 'pointer',
        }}
      >
        <Upload size={14} />
        <span>Importar novo vídeo / foto para Camada 2+</span>
      </button>

      {projectVisualMedias.length > 0 && (
        <div>
          <div style={{ fontSize: 10, color: '#9ca3af', fontWeight: 600, marginBottom: 4 }}>
            Adicionar mídia já aberta no projeto na agulha:
          </div>
          <div className="no-scrollbar" style={{ display: 'flex', gap: 6, overflowX: 'auto' }}>
            {projectVisualMedias.map((m) => (
              <button
                key={m.id}
                type="button"
                data-testid={`add-proj-media-overlay-${m.id}`}
                onClick={() => addProjectMediaAsOverlay(m.id, playback.getTime(), false)}
                style={{
                  flexShrink: 0,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  padding: '4px 8px',
                  borderRadius: 8,
                  background: '#1b1b22',
                  border: '1px solid rgba(56, 189, 248, 0.35)',
                  color: '#e0f2fe',
                  fontSize: 10.5,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                {m.thumb && (
                  <img
                    src={m.thumb}
                    alt=""
                    style={{ width: 18, height: 18, borderRadius: 3, objectFit: 'cover' }}
                  />
                )}
                <Plus size={11} color="#38bdf8" />
                <span>{m.name}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {activeOverlay ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {/* Quick Framing + Split + Color Match + Promote Actions */}
          <div className="no-scrollbar" style={{ display: 'flex', gap: 6, overflowX: 'auto' }}>
            <button
              type="button"
              data-testid="overlay-fullscreen-btn"
              onClick={() =>
                updateOverlayClip(activeOverlay.id, { scale: 1, x: 0.5, y: 0.5, rotationDeg: 0 }, true)
              }
              style={miniActionStyle}
            >
              <Maximize2 size={12} color="#38bdf8" />
              <span>Tela cheia</span>
            </button>
            <button
              type="button"
              data-testid="overlay-pip-btn"
              onClick={() =>
                updateOverlayClip(activeOverlay.id, { scale: 0.45, x: 0.72, y: 0.28 }, true)
              }
              style={miniActionStyle}
            >
              <Minimize2 size={12} color="#38bdf8" />
              <span>PiP canto</span>
            </button>
            <button
              type="button"
              data-testid="overlay-split-btn"
              onClick={() => splitSelectedOverlayAtTime(playback.getTime())}
              style={miniActionStyle}
            >
              <Scissors size={12} color="#e5e7eb" />
              <span>Dividir</span>
            </button>
            <button
              type="button"
              data-testid="overlay-adjust-btn"
              onClick={() => setActiveDrawer('adjust', 'overlay')}
              style={miniActionStyle}
            >
              <SlidersHorizontal size={12} color="#00E5DF" />
              <span>Ajustar</span>
            </button>
            <button
              type="button"
              data-testid="overlay-color-match-btn"
              onClick={() => setActiveDrawer('color-match', 'overlay')}
              style={miniActionStyle}
            >
              <Wand2 size={12} color="#00E5DF" />
              <span>Match Cor</span>
            </button>
            {activeOverlay.kind === 'video' && (
              <button
                type="button"
                data-testid="overlay-promote-btn"
                onClick={() => promoteOverlayToMainTrack(activeOverlay.id)}
                style={miniActionStyle}
              >
                <ArrowUpToLine size={12} color="#34d399" />
                <span>Faixa principal</span>
              </button>
            )}
          </div>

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

          {activeOverlay.kind === 'video' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                onClick={() =>
                  updateOverlayClip(activeOverlay.id, { muted: !activeOverlay.muted }, true)
                }
                style={{
                  background: '#1c1c22',
                  border: '1px solid rgba(255,255,255,0.1)',
                  borderRadius: 7,
                  padding: '5px 8px',
                  color: activeOverlay.muted ? '#ff453a' : '#38bdf8',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  fontSize: 10.5,
                  fontWeight: 700,
                  cursor: 'pointer',
                  flexShrink: 0,
                }}
              >
                {activeOverlay.muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
                <span>{activeOverlay.muted ? 'Mudo' : 'Som'}</span>
              </button>
              <div style={{ flex: 1 }}>
                <CapCutSlider
                  label="Volume (%)"
                  value={Math.round(activeOverlay.volume * 100)}
                  min={0}
                  max={200}
                  step={5}
                  defaultValue={80}
                  onCommitStart={startCommit}
                  onCommitEnd={endCommit}
                  onChange={(v) =>
                    updateOverlayClip(activeOverlay.id, { volume: v / 100, muted: v === 0 })
                  }
                />
              </div>
            </div>
          )}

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

const miniActionStyle: React.CSSProperties = {
  flexShrink: 0,
  background: '#1b1b22',
  border: '1px solid rgba(255,255,255,0.1)',
  borderRadius: 8,
  padding: '5px 8px',
  color: '#e5e7eb',
  fontSize: 10.5,
  fontWeight: 600,
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  cursor: 'pointer',
};
