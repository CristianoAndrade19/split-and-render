import React, { useRef } from 'react';
import {
  Check,
  Music,
  Plus,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Type,
  Upload,
} from 'lucide-react';
import type { PlaybackController } from '../../engine/playback/PlaybackController';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import type { EffectPresetId, TextStylePreset } from '../../types/editor';
import { CapCutSlider } from './CapCutSlider';

interface AudioTextEffectPanelsProps {
  playback: PlaybackController;
}

const EFFECT_PRESETS: { id: EffectPresetId; label: string; badge: string }[] = [
  { id: 'none', label: 'Ajuste de Cor', badge: '#00E5DF' },
  { id: 'cinema-glow', label: 'Brilho Cinema', badge: '#f59e0b' },
  { id: 'retro-vhs', label: 'VHS Retrô', badge: '#ec4899' },
  { id: 'rgb-glitch', label: 'Glitch RGB', badge: '#a855f7' },
  { id: 'blur-dream', label: 'Sonho Blur', badge: '#38bdf8' },
  { id: 'noir-grain', label: 'Noir Filme', badge: '#9ca3af' },
];

const TEXT_STYLES: { id: TextStylePreset; label: string }[] = [
  { id: 'classic-outline', label: 'Contorno' },
  { id: 'box-dark', label: 'Caixa Preta' },
  { id: 'yellow-sub', label: 'Amarelo' },
  { id: 'cyan-bold', label: 'Ciano' },
  { id: 'clean-white', label: 'Limpo' },
];

export const AudioTextEffectPanels: React.FC<AudioTextEffectPanelsProps> = ({ playback }) => {
  const project = useEditorStore(getActiveProjectFromStore);
  const activeDrawer = useEditorStore((s) => s.activeDrawer);
  const selectedLayer = useEditorStore((s) => s.selectedLayer);

  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const addAudioFilesToActiveProject = useEditorStore((s) => s.addAudioFilesToActiveProject);
  const updateAudioClip = useEditorStore((s) => s.updateAudioClip);
  const splitSelectedAudioAtTime = useEditorStore((s) => s.splitSelectedAudioAtTime);
  const deleteAudioClip = useEditorStore((s) => s.deleteAudioClip);

  const addAdjustmentLayerAt = useEditorStore((s) => s.addAdjustmentLayerAt);
  const updateAdjustmentClip = useEditorStore((s) => s.updateAdjustmentClip);
  const deleteAdjustmentClip = useEditorStore((s) => s.deleteAdjustmentClip);

  const addTextClipAt = useEditorStore((s) => s.addTextClipAt);
  const updateTextClip = useEditorStore((s) => s.updateTextClip);
  const deleteTextClip = useEditorStore((s) => s.deleteTextClip);

  const audioInputRef = useRef<HTMLInputElement | null>(null);

  if (!project) return null;

  // ---- AUDIO DRAWER ----
  if (activeDrawer === 'audio') {
    const activeAudio =
      selectedLayer?.kind === 'audio'
        ? (project.audioClips || []).find((a) => a.id === selectedLayer.id) ?? null
        : null;

    return (
      <div data-testid="audio-panel" style={drawerStyle}>
        <input
          ref={audioInputRef}
          type="file"
          accept="audio/*,.mp3,.wav,.m4a,.aac,.ogg,.flac"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            if (files.length > 0) {
              void addAudioFilesToActiveProject(files, playback.getTime());
            }
            e.target.value = '';
          }}
        />

        <div style={headerStyle}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Music size={15} color="#10b981" />
            <span style={{ fontSize: 13, fontWeight: 700 }}>
              {activeAudio ? activeAudio.name : 'Faixas de Áudio'}
            </span>
          </div>
          <button
            type="button"
            className="cc-icon-btn"
            onClick={() => setActiveDrawer(null)}
            aria-label="Concluir áudio"
          >
            <Check size={20} color="#00E5DF" strokeWidth={2.7} />
          </button>
        </div>

        <button
          type="button"
          data-testid="upload-audio-btn"
          onClick={() => audioInputRef.current?.click()}
          style={{
            width: '100%',
            padding: '10px 12px',
            borderRadius: 10,
            background: 'rgba(16, 185, 129, 0.16)',
            border: '1px dashed rgba(16, 185, 129, 0.7)',
            color: '#34d399',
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
          <span>Fazer upload de áudio (MP3, WAV, M4A)</span>
        </button>

        {activeAudio && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <CapCutSlider
              label="Volume da faixa (%)"
              value={Math.round(activeAudio.volume * 100)}
              min={0}
              max={200}
              step={5}
              defaultValue={100}
              onChange={(v) => updateAudioClip(activeAudio.id, { volume: v / 100, muted: v === 0 })}
            />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <CapCutSlider
                label="Fade In (s)"
                value={activeAudio.fadeIn}
                min={0}
                max={4}
                step={0.1}
                defaultValue={0}
                onChange={(v) => updateAudioClip(activeAudio.id, { fadeIn: v })}
              />
              <CapCutSlider
                label="Fade Out (s)"
                value={activeAudio.fadeOut}
                min={0}
                max={4}
                step={0.1}
                defaultValue={0}
                onChange={(v) => updateAudioClip(activeAudio.id, { fadeOut: v })}
              />
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                onClick={() => splitSelectedAudioAtTime(playback.getTime())}
                style={subBtnStyle}
              >
                <Scissors size={13} /> Dividir áudio
              </button>
              <button
                type="button"
                onClick={() => deleteAudioClip(activeAudio.id)}
                style={{ ...subBtnStyle, color: '#ff453a', borderColor: 'rgba(255,69,58,0.35)' }}
              >
                <Trash2 size={13} /> Excluir faixa
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  // ---- EFFECTS / ADJUSTMENT LAYER DRAWER ----
  if (activeDrawer === 'effects') {
    const activeLayer =
      selectedLayer?.kind === 'adjustment'
        ? (project.adjustmentClips || []).find((a) => a.id === selectedLayer.id) ?? null
        : null;

    return (
      <div data-testid="effects-panel" style={drawerStyle}>
        <div style={headerStyle}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Sparkles size={15} color="#a855f7" />
            <span style={{ fontSize: 13, fontWeight: 700 }}>Camadas de Efeito & Cor</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              onClick={() => addAdjustmentLayerAt(playback.getTime(), 'none', false)}
              style={{
                background: 'rgba(168, 85, 247, 0.2)',
                border: '1px solid rgba(168, 85, 247, 0.6)',
                borderRadius: 999,
                padding: '4px 10px',
                color: '#e9d5ff',
                fontSize: 11,
                fontWeight: 700,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                cursor: 'pointer',
              }}
            >
              <Plus size={12} /> Nova camada
            </button>
            <button
              type="button"
              className="cc-icon-btn"
              onClick={() => setActiveDrawer(null)}
              aria-label="Concluir efeitos"
            >
              <Check size={20} color="#00E5DF" strokeWidth={2.7} />
            </button>
          </div>
        </div>

        <div className="no-scrollbar" style={{ display: 'flex', gap: 8, overflowX: 'auto' }}>
          {EFFECT_PRESETS.map((eff) => {
            const isSelected = activeLayer?.effectPreset === eff.id;
            return (
              <button
                key={eff.id}
                type="button"
                onClick={() => {
                  if (activeLayer) {
                    updateAdjustmentClip(
                      activeLayer.id,
                      { effectPreset: eff.id, name: eff.label },
                      true,
                    );
                  } else {
                    addAdjustmentLayerAt(playback.getTime(), eff.id, false);
                  }
                }}
                style={{
                  flexShrink: 0,
                  width: 74,
                  padding: '8px 6px',
                  borderRadius: 10,
                  background: isSelected ? 'rgba(168, 85, 247, 0.25)' : '#1b1b22',
                  border: isSelected ? '1.5px solid #a855f7' : '1px solid rgba(255,255,255,0.08)',
                  color: '#fff',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 6,
                  cursor: 'pointer',
                }}
              >
                <div
                  style={{
                    width: 24,
                    height: 24,
                    borderRadius: '50%',
                    background: eff.badge,
                  }}
                />
                <span style={{ fontSize: 10, fontWeight: 600, textAlign: 'center' }}>
                  {eff.label}
                </span>
              </button>
            );
          })}
        </div>

        {activeLayer && (
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              onClick={() => setActiveDrawer('adjust', 'layer')}
              style={{
                ...subBtnStyle,
                background: 'rgba(0, 229, 223, 0.16)',
                borderColor: 'rgba(0, 229, 223, 0.5)',
                color: '#00E5DF',
              }}
            >
              <SlidersHorizontal size={13} /> Ajustar Cores desta camada
            </button>
            <button
              type="button"
              onClick={() => deleteAdjustmentClip(activeLayer.id)}
              style={{ ...subBtnStyle, color: '#ff453a', borderColor: 'rgba(255,69,58,0.35)' }}
            >
              <Trash2 size={13} /> Excluir
            </button>
          </div>
        )}
      </div>
    );
  }

  // ---- TEXT / SUBTITLES DRAWER ----
  if (activeDrawer === 'text') {
    const activeText =
      selectedLayer?.kind === 'text'
        ? (project.textClips || []).find((t) => t.id === selectedLayer.id) ?? null
        : null;

    return (
      <div data-testid="text-panel" style={drawerStyle}>
        <div style={headerStyle}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Type size={15} color="#f59e0b" />
            <span style={{ fontSize: 13, fontWeight: 700 }}>Legendas & Texto</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              onClick={() => addTextClipAt(playback.getTime())}
              style={{
                background: 'rgba(245, 158, 11, 0.2)',
                border: '1px solid rgba(245, 158, 11, 0.6)',
                borderRadius: 999,
                padding: '4px 10px',
                color: '#fde68a',
                fontSize: 11,
                fontWeight: 700,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                cursor: 'pointer',
              }}
            >
              <Plus size={12} /> Nova legenda
            </button>
            <button
              type="button"
              className="cc-icon-btn"
              onClick={() => setActiveDrawer(null)}
              aria-label="Concluir legendas"
            >
              <Check size={20} color="#00E5DF" strokeWidth={2.7} />
            </button>
          </div>
        </div>

        {activeText ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <input
              type="text"
              value={activeText.text}
              onChange={(e) => updateTextClip(activeText.id, { text: e.target.value })}
              placeholder="Digite o texto da legenda..."
              style={{
                width: '100%',
                background: '#1c1c22',
                color: '#ffffff',
                border: '1px solid rgba(255,255,255,0.14)',
                borderRadius: 8,
                padding: '8px 10px',
                fontSize: 16,
                outline: 'none',
              }}
            />

            <div className="no-scrollbar" style={{ display: 'flex', gap: 6, overflowX: 'auto' }}>
              {TEXT_STYLES.map((st) => {
                const active = activeText.stylePreset === st.id;
                return (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() => updateTextClip(activeText.id, { stylePreset: st.id }, true)}
                    style={{
                      flexShrink: 0,
                      padding: '5px 10px',
                      borderRadius: 8,
                      background: active ? 'rgba(245, 158, 11, 0.22)' : '#1a1a20',
                      border: active ? '1px solid #f59e0b' : '1px solid rgba(255,255,255,0.08)',
                      color: active ? '#fde68a' : '#d1d5db',
                      fontSize: 11,
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    {st.label}
                  </button>
                );
              })}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <CapCutSlider
                label="Tamanho"
                value={activeText.fontSize}
                min={18}
                max={64}
                step={2}
                defaultValue={34}
                onChange={(v) => updateTextClip(activeText.id, { fontSize: v })}
              />
              <CapCutSlider
                label="Altura (Y %)"
                value={Math.round(activeText.y * 100)}
                min={12}
                max={92}
                step={2}
                defaultValue={82}
                onChange={(v) => updateTextClip(activeText.id, { y: v / 100 })}
              />
            </div>

            <button
              type="button"
              onClick={() => deleteTextClip(activeText.id)}
              style={{ ...subBtnStyle, color: '#ff453a', borderColor: 'rgba(255,69,58,0.35)' }}
            >
              <Trash2 size={13} /> Excluir legenda
            </button>
          </div>
        ) : (
          <div style={{ fontSize: 12, color: '#9ca3af', textAlign: 'center', padding: '10px 0' }}>
            Toque em <b>+ Nova legenda</b> ou selecione um bloco laranja na timeline.
          </div>
        )}
      </div>
    );
  }

  return null;
};

const drawerStyle: React.CSSProperties = {
  background: '#121215',
  borderTop: '1px solid rgba(255,255,255,0.08)',
  padding: '8px 12px 12px',
  display: 'flex',
  flexDirection: 'column',
  gap: 9,
  flexShrink: 0,
};

const headerStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
};

const subBtnStyle: React.CSSProperties = {
  flex: 1,
  background: '#1c1c22',
  border: '1px solid rgba(255,255,255,0.1)',
  borderRadius: 8,
  padding: '8px 10px',
  color: '#e5e7eb',
  fontSize: 11,
  fontWeight: 600,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 5,
  cursor: 'pointer',
};
