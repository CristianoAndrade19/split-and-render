import React, { useRef } from 'react';
import { Check, Droplets, Image as ImageIcon, Palette, Square, Upload } from 'lucide-react';
import { createDefaultCanvasBackground } from '../../engine/math/timelineOps';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import type { CanvasBackgroundMode } from '../../types/editor';
import { CapCutSlider } from './CapCutSlider';
import { useProjectHistoryGesture } from '../../hooks/useProjectHistoryGesture';

const SOLID_SWATCHES = [
  '#000000',
  '#ffffff',
  '#0f172a',
  '#1e1b4b',
  '#14532d',
  '#7f1d1d',
  '#f59e0b',
  '#ec4899',
  '#00e5df',
  '#38bdf8',
];

const GRADIENT_PRESETS: { label: string; c1: string; c2: string; angle: number }[] = [
  { label: 'Noite', c1: '#0f172a', c2: '#312e81', angle: 135 },
  { label: 'Neon', c1: '#06b6d4', c2: '#9333ea', angle: 135 },
  { label: 'Pôr do Sol', c1: '#f97316', c2: '#db2777', angle: 120 },
  { label: 'Esmeralda', c1: '#064e3b', c2: '#10b981', angle: 160 },
  { label: 'Fogo', c1: '#7f1d1d', c2: '#f59e0b', angle: 45 },
  { label: 'Oceano', c1: '#1d4ed8', c2: '#00e5df', angle: 180 },
  { label: 'Pastel', c1: '#f472b6', c2: '#60a5fa', angle: 135 },
  { label: 'Grafite', c1: '#111827', c2: '#4b5563', angle: 90 },
];

export const CanvasBackgroundPanel: React.FC = () => {
  const project = useEditorStore(getActiveProjectFromStore);
  const activeDrawer = useEditorStore((s) => s.activeDrawer);
  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const updateCanvasBackground = useEditorStore((s) => s.updateCanvasBackground);
  const uploadCanvasBackgroundImage = useEditorStore((s) => s.uploadCanvasBackgroundImage);

  const imgInputRef = useRef<HTMLInputElement | null>(null);
  const history = useProjectHistoryGesture(`${project?.id}:${activeDrawer}:${project?.canvasBackground.mode}`);

  if (!project || activeDrawer !== 'canvas') return null;
  const bg = project.canvasBackground || createDefaultCanvasBackground();

  const modes: { id: CanvasBackgroundMode; label: string; icon: React.FC<{ size?: number }> }[] = [
    { id: 'black', label: 'Preto', icon: Square },
    { id: 'blur', label: 'Desfoque', icon: Droplets },
    { id: 'color', label: 'Cor', icon: Palette },
    { id: 'gradient', label: 'Gradiente', icon: Palette },
    { id: 'image', label: 'Imagem', icon: ImageIcon },
  ];

  return (
    <div
      data-testid="canvas-bg-panel"
      onPointerDownCapture={(e) => {
        if (e.target instanceof Element && e.target.closest('input')) return;
        // Blur the native color field before the next slider starts its own gesture.
        const focused = document.activeElement;
        if (focused instanceof HTMLInputElement && e.currentTarget.contains(focused)) focused.blur();
        history.finish();
      }}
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
      <input
        ref={imgInputRef}
        type="file"
        accept="image/*"
        style={{ display: 'none' }}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void uploadCanvasBackgroundImage(file);
          e.target.value = '';
        }}
      />

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span style={{ fontSize: 13, fontWeight: 700 }}>Preencher Bordas / Fundo</span>
        <button
          type="button"
          className="cc-icon-btn"
          onClick={() => setActiveDrawer(null)}
          aria-label="Concluir fundo"
        >
          <Check size={20} color="#00E5DF" strokeWidth={2.7} />
        </button>
      </div>

      {/* Mode Selector */}
      <div style={{ display: 'flex', gap: 6 }}>
        {modes.map((m) => {
          const Icon = m.icon;
          const active = bg.mode === m.id;
          return (
            <button
              key={m.id}
              type="button"
              onClick={() => updateCanvasBackground({ mode: m.id }, true)}
              style={{
                flex: 1,
                padding: '7px 4px',
                borderRadius: 9,
                background: active ? 'rgba(0, 229, 223, 0.16)' : '#1b1b22',
                border: active ? '1.5px solid #00E5DF' : '1px solid rgba(255,255,255,0.08)',
                color: active ? '#00E5DF' : '#d1d5db',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 4,
                fontSize: 10,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              <Icon size={14} />
              <span>{m.label}</span>
            </button>
          );
        })}
      </div>

      {bg.mode === 'blur' && (
        <CapCutSlider
          label="Intensidade do Desfoque (%)"
          value={Math.round(bg.blurStrength)}
          min={10}
          max={100}
          step={2}
          defaultValue={65}
          onCommitStart={history.begin}
          onCommitEnd={history.finish}
          onChange={(v) => updateCanvasBackground({ blurStrength: v })}
        />
      )}

      {bg.mode === 'color' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, overflowX: 'auto' }} className="no-scrollbar">
          <input
            type="color"
            value={bg.color}
            onFocus={history.begin}
            onBlur={history.finish}
            onChange={(e) => {
              history.begin();
              updateCanvasBackground({ color: e.target.value, mode: 'color' });
            }}
            style={{
              width: 32,
              height: 32,
              borderRadius: 8,
              border: '1px solid rgba(255,255,255,0.2)',
              background: 'transparent',
              cursor: 'pointer',
              flexShrink: 0,
            }}
            aria-label="Cor personalizada"
          />
          {SOLID_SWATCHES.map((hex) => (
            <button
              key={hex}
              type="button"
              onClick={() => updateCanvasBackground({ color: hex, mode: 'color' }, true)}
              style={{
                width: 28,
                height: 28,
                borderRadius: '50%',
                background: hex,
                border: bg.color.toLowerCase() === hex ? '2.5px solid #00E5DF' : '1.5px solid rgba(255,255,255,0.2)',
                flexShrink: 0,
                cursor: 'pointer',
              }}
              aria-label={`Cor ${hex}`}
            />
          ))}
        </div>
      )}

      {bg.mode === 'gradient' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div className="no-scrollbar" style={{ display: 'flex', gap: 7, overflowX: 'auto' }}>
            {GRADIENT_PRESETS.map((g) => {
              const active = bg.color === g.c1 && bg.gradientColor2 === g.c2;
              return (
                <button
                  key={g.label}
                  type="button"
                  onClick={() =>
                    updateCanvasBackground(
                      {
                        mode: 'gradient',
                        color: g.c1,
                        gradientColor2: g.c2,
                        gradientAngleDeg: g.angle,
                      },
                      true,
                    )
                  }
                  style={{
                    flexShrink: 0,
                    width: 54,
                    padding: '4px 4px 5px',
                    borderRadius: 9,
                    background: '#1b1b22',
                    border: active ? '1.5px solid #00E5DF' : '1px solid rgba(255,255,255,0.1)',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: 4,
                    cursor: 'pointer',
                  }}
                >
                  <div
                    style={{
                      width: 34,
                      height: 22,
                      borderRadius: 5,
                      background: `linear-gradient(${g.angle}deg, ${g.c1}, ${g.c2})`,
                    }}
                  />
                  <span style={{ fontSize: 9, color: '#d1d5db', fontWeight: 600 }}>{g.label}</span>
                </button>
              );
            })}
          </div>
          <CapCutSlider
            label="Ângulo do Gradiente (°)"
            value={Math.round(bg.gradientAngleDeg)}
            min={0}
            max={360}
            step={5}
            defaultValue={135}
            onCommitStart={history.begin}
            onCommitEnd={history.finish}
            onChange={(v) => updateCanvasBackground({ gradientAngleDeg: v })}
          />
        </div>
      )}

      {bg.mode === 'image' && (
        <button
          type="button"
          onClick={() => imgInputRef.current?.click()}
          style={{
            width: '100%',
            padding: '10px 12px',
            borderRadius: 10,
            background: 'rgba(0, 229, 223, 0.14)',
            border: '1px dashed rgba(0, 229, 223, 0.65)',
            color: '#00E5DF',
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
          <span>{bg.imageMediaId ? 'Trocar imagem de fundo' : 'Escolher imagem de fundo'}</span>
        </button>
      )}

      <div style={{ fontSize: 10, color: '#6b7280', textAlign: 'center' }}>
        Aparece automaticamente nas bordas ao mudar a Proporção (ex: 9:16) ou recortar/mascarar.
      </div>
    </div>
  );
};
