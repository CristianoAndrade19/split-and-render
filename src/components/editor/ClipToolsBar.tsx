import React, { useRef } from 'react';
import {
  Check,
  ChevronLeft,
  Copy,
  Crop,
  Diamond,
  Gauge,
  Music,
  Ratio,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Type,
  Volume2,
} from 'lucide-react';
import type { PlaybackController } from '../../engine/playback/PlaybackController';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import type { AspectRatioOption } from '../../types/editor';
import { CapCutSlider } from './CapCutSlider';

interface ClipToolsBarProps {
  playback: PlaybackController;
}

const ASPECT_OPTIONS: { value: AspectRatioOption; label: string }[] = [
  { value: 'original', label: 'Original' },
  { value: '9:16', label: '9:16' },
  { value: '16:9', label: '16:9' },
  { value: '1:1', label: '1:1' },
  { value: '4:5', label: '4:5' },
  { value: '4:3', label: '4:3' },
];

export const ClipToolsBar: React.FC<ClipToolsBarProps> = ({ playback }) => {
  const project = useEditorStore(getActiveProjectFromStore);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const selectedLayer = useEditorStore((s) => s.selectedLayer);
  const activeDrawer = useEditorStore((s) => s.activeDrawer);

  const selectClip = useEditorStore((s) => s.selectClip);
  const selectLayer = useEditorStore((s) => s.selectLayer);
  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const splitAtTime = useEditorStore((s) => s.splitAtTime);
  const deleteSelectedClip = useEditorStore((s) => s.deleteSelectedClip);
  const duplicateSelectedClip = useEditorStore((s) => s.duplicateSelectedClip);
  const setClipSpeed = useEditorStore((s) => s.setClipSpeed);
  const setClipVolume = useEditorStore((s) => s.setClipVolume);
  const setAspectRatio = useEditorStore((s) => s.setAspectRatio);
  const commitHistorySnapshot = useEditorStore((s) => s.commitHistorySnapshot);

  const addAdjustmentLayerAt = useEditorStore((s) => s.addAdjustmentLayerAt);
  const deleteAdjustmentClip = useEditorStore((s) => s.deleteAdjustmentClip);
  const splitSelectedAudioAtTime = useEditorStore((s) => s.splitSelectedAudioAtTime);
  const deleteAudioClip = useEditorStore((s) => s.deleteAudioClip);
  const addTextClipAt = useEditorStore((s) => s.addTextClipAt);
  const deleteTextClip = useEditorStore((s) => s.deleteTextClip);

  const beforeRef = useRef<NonNullable<typeof project> | null>(null);

  if (!project) return null;
  const selectedClip = selectedClipId
    ? project.clips.find((c) => c.id === selectedClipId) ?? null
    : null;

  // Mini-drawers: Velocidade, Volume, Proporção
  if (activeDrawer === 'speed' && selectedClip) {
    return (
      <div style={miniDrawerStyle}>
        <div style={miniHeaderStyle}>
          <span style={{ fontSize: 13, fontWeight: 700 }}>Velocidade</span>
          <span className="tabular-nums" style={{ fontSize: 13, fontWeight: 700, color: '#00E5DF' }}>
            {selectedClip.speed.toFixed(2)}x
          </span>
          <button
            type="button"
            className="cc-icon-btn"
            onClick={() => setActiveDrawer(null)}
            aria-label="Concluir velocidade"
          >
            <Check size={20} color="#00E5DF" strokeWidth={2.7} />
          </button>
        </div>
        <CapCutSlider
          value={selectedClip.speed}
          min={0.25}
          max={4}
          step={0.05}
          defaultValue={1}
          onCommitStart={() => {
            beforeRef.current = structuredClone(project);
          }}
          onCommitEnd={() => {
            if (beforeRef.current) {
              commitHistorySnapshot(beforeRef.current);
              beforeRef.current = null;
            }
          }}
          onChange={(spd) => setClipSpeed(selectedClip.id, spd)}
        />
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
          {[0.5, 1, 1.5, 2, 3].map((preset) => (
            <button
              key={preset}
              type="button"
              onClick={() => setClipSpeed(selectedClip.id, preset, true)}
              style={{
                flex: 1,
                background: Math.abs(selectedClip.speed - preset) < 0.02 ? '#00E5DF' : '#1e1e24',
                color: Math.abs(selectedClip.speed - preset) < 0.02 ? '#000' : '#e5e7eb',
                border: 'none',
                borderRadius: 6,
                padding: '6px 0',
                fontSize: 11,
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              {preset}x
            </button>
          ))}
        </div>
      </div>
    );
  }

  if (activeDrawer === 'volume' && selectedClip) {
    const pct = Math.round(selectedClip.volume * 100);
    return (
      <div style={miniDrawerStyle}>
        <div style={miniHeaderStyle}>
          <span style={{ fontSize: 13, fontWeight: 700 }}>Volume</span>
          <span className="tabular-nums" style={{ fontSize: 13, fontWeight: 700, color: '#00E5DF' }}>
            {pct}%
          </span>
          <button
            type="button"
            className="cc-icon-btn"
            onClick={() => setActiveDrawer(null)}
            aria-label="Concluir volume"
          >
            <Check size={20} color="#00E5DF" strokeWidth={2.7} />
          </button>
        </div>
        <CapCutSlider
          value={pct}
          min={0}
          max={200}
          step={5}
          defaultValue={100}
          onCommitStart={() => {
            beforeRef.current = structuredClone(project);
          }}
          onCommitEnd={() => {
            if (beforeRef.current) {
              commitHistorySnapshot(beforeRef.current);
              beforeRef.current = null;
            }
          }}
          onChange={(v) => setClipVolume(selectedClip.id, v / 100)}
        />
      </div>
    );
  }

  if (activeDrawer === 'aspect') {
    return (
      <div style={miniDrawerStyle}>
        <div style={miniHeaderStyle}>
          <span style={{ fontSize: 13, fontWeight: 700 }}>Proporção do projeto</span>
          <button
            type="button"
            className="cc-icon-btn"
            onClick={() => setActiveDrawer(null)}
            aria-label="Concluir proporção"
          >
            <Check size={20} color="#00E5DF" strokeWidth={2.7} />
          </button>
        </div>
        <div className="no-scrollbar" style={{ display: 'flex', gap: 8, overflowX: 'auto' }}>
          {ASPECT_OPTIONS.map((opt) => {
            const active = project.aspectRatio === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => setAspectRatio(opt.value)}
                style={{
                  flexShrink: 0,
                  minWidth: 64,
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: active ? '#222229' : '#19191d',
                  border: active ? '1.5px solid #00E5DF' : '1px solid rgba(255,255,255,0.08)',
                  color: active ? '#00E5DF' : '#e5e7eb',
                  fontSize: 12,
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  // Dedicated full drawers hide ClipToolsBar
  if (
    activeDrawer === 'adjust' ||
    activeDrawer === 'filters' ||
    activeDrawer === 'animation' ||
    activeDrawer === 'keyframes' ||
    activeDrawer === 'crop' ||
    activeDrawer === 'audio' ||
    activeDrawer === 'effects' ||
    activeDrawer === 'text'
  ) {
    return null;
  }

  // Contextual Bar: Selected Adjustment/Effect Layer
  if (selectedLayer?.kind === 'adjustment') {
    return (
      <div style={toolbarContainerStyle}>
        <button type="button" onClick={() => selectLayer(null)} style={backBtnStyle}>
          <ChevronLeft size={18} />
        </button>
        <div className="no-scrollbar" style={carouselStyle}>
          <button
            type="button"
            onClick={() => setActiveDrawer('adjust', 'layer')}
            style={toolBtnStyle}
          >
            <SlidersHorizontal size={19} color="#00E5DF" />
            <span style={{ fontSize: 10, color: '#00E5DF', fontWeight: 600 }}>Ajustar Cor</span>
          </button>
          <button type="button" onClick={() => setActiveDrawer('effects')} style={toolBtnStyle}>
            <Sparkles size={19} color="#a855f7" />
            <span style={{ fontSize: 10, color: '#d1d5db' }}>Efeito</span>
          </button>
          <button
            type="button"
            onClick={() => deleteAdjustmentClip(selectedLayer.id)}
            style={toolBtnStyle}
          >
            <Trash2 size={19} color="#ff453a" />
            <span style={{ fontSize: 10, color: '#ff453a' }}>Excluir</span>
          </button>
        </div>
      </div>
    );
  }

  // Contextual Bar: Selected Audio Layer
  if (selectedLayer?.kind === 'audio') {
    return (
      <div style={toolbarContainerStyle}>
        <button type="button" onClick={() => selectLayer(null)} style={backBtnStyle}>
          <ChevronLeft size={18} />
        </button>
        <div className="no-scrollbar" style={carouselStyle}>
          <button type="button" onClick={() => setActiveDrawer('audio')} style={toolBtnStyle}>
            <Volume2 size={19} color="#10b981" />
            <span style={{ fontSize: 10, color: '#d1d5db' }}>Volume / Fade</span>
          </button>
          <button
            type="button"
            onClick={() => splitSelectedAudioAtTime(playback.getTime())}
            style={toolBtnStyle}
          >
            <Scissors size={19} color="#ffffff" />
            <span style={{ fontSize: 10, color: '#d1d5db' }}>Dividir</span>
          </button>
          <button
            type="button"
            onClick={() => deleteAudioClip(selectedLayer.id)}
            style={toolBtnStyle}
          >
            <Trash2 size={19} color="#ff453a" />
            <span style={{ fontSize: 10, color: '#ff453a' }}>Excluir</span>
          </button>
        </div>
      </div>
    );
  }

  // Contextual Bar: Selected Text/Subtitles Layer
  if (selectedLayer?.kind === 'text') {
    return (
      <div style={toolbarContainerStyle}>
        <button type="button" onClick={() => selectLayer(null)} style={backBtnStyle}>
          <ChevronLeft size={18} />
        </button>
        <div className="no-scrollbar" style={carouselStyle}>
          <button type="button" onClick={() => setActiveDrawer('text')} style={toolBtnStyle}>
            <Type size={19} color="#f59e0b" />
            <span style={{ fontSize: 10, color: '#fde68a', fontWeight: 600 }}>Editar texto</span>
          </button>
          <button
            type="button"
            onClick={() => deleteTextClip(selectedLayer.id)}
            style={toolBtnStyle}
          >
            <Trash2 size={19} color="#ff453a" />
            <span style={{ fontSize: 10, color: '#ff453a' }}>Excluir</span>
          </button>
        </div>
      </div>
    );
  }

  // Contextual Bar: Video Clip Selected
  if (selectedClip) {
    const clipTools = [
      {
        id: 'split',
        label: 'Dividir',
        icon: Scissors,
        onClick: () => {
          playback.pause();
          splitAtTime(playback.getTime());
        },
      },
      {
        id: 'keyframes',
        label: 'Zoom ◆',
        icon: Diamond,
        accent: '#facc15',
        onClick: () => {
          playback.pause();
          setActiveDrawer('keyframes', 'clip');
        },
      },
      {
        id: 'crop',
        label: 'Recortar',
        icon: Crop,
        onClick: () => {
          playback.pause();
          setActiveDrawer('crop', 'clip');
        },
      },
      {
        id: 'adjust',
        label: 'Ajustar',
        icon: SlidersHorizontal,
        onClick: () => setActiveDrawer('adjust', 'clip'),
      },
      {
        id: 'animation',
        label: 'Animação',
        icon: Sparkles,
        onClick: () => {
          playback.pause();
          setActiveDrawer('animation', 'clip');
        },
      },
      {
        id: 'speed',
        label: 'Velocidade',
        icon: Gauge,
        onClick: () => setActiveDrawer('speed', 'clip'),
      },
      {
        id: 'volume',
        label: 'Volume',
        icon: Volume2,
        onClick: () => setActiveDrawer('volume', 'clip'),
      },
      {
        id: 'duplicate',
        label: 'Duplicar',
        icon: Copy,
        onClick: duplicateSelectedClip,
      },
      {
        id: 'delete',
        label: 'Excluir',
        icon: Trash2,
        danger: true,
        onClick: deleteSelectedClip,
      },
    ];

    return (
      <div style={toolbarContainerStyle}>
        <button
          type="button"
          data-testid="deselect-clip-btn"
          onClick={() => selectClip(null)}
          style={backBtnStyle}
          aria-label="Voltar às ferramentas principais"
        >
          <ChevronLeft size={18} />
        </button>

        <div className="no-scrollbar" style={carouselStyle}>
          {clipTools.map((tool) => {
            const Icon = tool.icon;
            return (
              <button
                key={tool.id}
                type="button"
                data-testid={`tool-${tool.id}`}
                onClick={tool.onClick}
                style={toolBtnStyle}
              >
                <Icon
                  size={19}
                  color={tool.danger ? '#ff453a' : tool.accent || '#ffffff'}
                />
                <span
                  style={{
                    fontSize: 10,
                    fontWeight: 500,
                    color: tool.danger ? '#ff453a' : tool.accent || '#d1d5db',
                  }}
                >
                  {tool.label}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  // Root Mode (CapCut Main Bottom Bar: Editar, Áudio, Legendas, Efeitos, Ajustar, Proporção)
  const rootTools = [
    {
      id: 'edit',
      label: 'Editar',
      icon: Scissors,
      onClick: () => {
        if (project.clips[0]) selectClip(project.clips[0].id);
      },
    },
    {
      id: 'audio',
      label: 'Áudio',
      icon: Music,
      onClick: () => setActiveDrawer('audio'),
    },
    {
      id: 'text',
      label: 'Legendas',
      icon: Type,
      onClick: () => {
        if ((project.textClips || []).length === 0) {
          addTextClipAt(playback.getTime());
        } else {
          setActiveDrawer('text');
        }
      },
    },
    {
      id: 'effects',
      label: 'Efeitos',
      icon: Sparkles,
      onClick: () => setActiveDrawer('effects'),
    },
    {
      id: 'adjust-layer',
      label: 'Ajustar',
      icon: SlidersHorizontal,
      onClick: () => {
        // Creates or opens a trimmable color adjustment layer on the timeline
        addAdjustmentLayerAt(playback.getTime(), 'none', true);
      },
    },
    {
      id: 'aspect',
      label: 'Proporção',
      icon: Ratio,
      onClick: () => setActiveDrawer('aspect'),
    },
  ];

  return (
    <div style={toolbarContainerStyle}>
      <div className="no-scrollbar" style={{ ...carouselStyle, justifyContent: 'space-around' }}>
        {rootTools.map((tool) => {
          const Icon = tool.icon;
          return (
            <button
              key={tool.id}
              type="button"
              data-testid={`root-tool-${tool.id}`}
              onClick={tool.onClick}
              style={toolBtnStyle}
            >
              <Icon size={19} color="#ffffff" />
              <span style={{ fontSize: 10, fontWeight: 500, color: '#d1d5db' }}>
                {tool.label}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
};

const toolbarContainerStyle: React.CSSProperties = {
  height: 64,
  background: '#0c0c0e',
  borderTop: '1px solid rgba(255,255,255,0.08)',
  padding: '0 8px',
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  flexShrink: 0,
};

const backBtnStyle: React.CSSProperties = {
  width: 34,
  height: 46,
  borderRadius: 10,
  background: '#1a1a1f',
  border: '1px solid rgba(255,255,255,0.08)',
  color: '#ffffff',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  cursor: 'pointer',
};

const carouselStyle: React.CSSProperties = {
  flex: 1,
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  overflowX: 'auto',
};

const toolBtnStyle: React.CSSProperties = {
  flexShrink: 0,
  minWidth: 54,
  height: 50,
  background: 'transparent',
  border: 'none',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 4,
  cursor: 'pointer',
  padding: '0 4px',
};

const miniDrawerStyle: React.CSSProperties = {
  background: '#121215',
  borderTop: '1px solid rgba(255,255,255,0.08)',
  padding: '10px 14px 14px',
  display: 'flex',
  flexDirection: 'column',
  gap: 10,
  flexShrink: 0,
};

const miniHeaderStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
};
