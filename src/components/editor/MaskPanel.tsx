import React, { useRef } from 'react';
import {
  ArrowDownToLine,
  Check,
  Circle,
  Columns2,
  Eye,
  EyeOff,
  FlipHorizontal,
  Minus,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  XCircle,
} from 'lucide-react';
import { createDefaultMask } from '../../engine/math/timelineOps';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import type { MaskConfig, MaskShapeType } from '../../types/editor';
import { CapCutSlider } from './CapCutSlider';

const MASK_SHAPES: { id: MaskShapeType; label: string; icon: React.FC<{ size?: number }> }[] = [
  { id: 'none', label: 'Nenhuma', icon: XCircle },
  { id: 'linear', label: 'Linear', icon: Minus },
  { id: 'radial', label: 'Radial', icon: Circle },
  { id: 'rect', label: 'Retângulo', icon: Square },
  { id: 'split', label: 'Faixa', icon: Columns2 },
];

export const MaskPanel: React.FC = () => {
  const project = useEditorStore(getActiveProjectFromStore);
  const activeDrawer = useEditorStore((s) => s.activeDrawer);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const selectedLayer = useEditorStore((s) => s.selectedLayer);
  const maskTarget = useEditorStore((s) => s.maskTarget);
  const showMaskOverlay = useEditorStore((s) => s.showMaskOverlay);

  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const setMaskTarget = useEditorStore((s) => s.setMaskTarget);
  const setShowMaskOverlay = useEditorStore((s) => s.setShowMaskOverlay);
  const updateActiveMask = useEditorStore((s) => s.updateActiveMask);
  const resetActiveMask = useEditorStore((s) => s.resetActiveMask);
  const bakeAdjustmentLayerToClips = useEditorStore((s) => s.bakeAdjustmentLayerToClips);
  const toggleAdjustmentLayerIgnoreBaked = useEditorStore(
    (s) => s.toggleAdjustmentLayerIgnoreBaked,
  );
  const commitHistorySnapshot = useEditorStore((s) => s.commitHistorySnapshot);

  const beforeRef = useRef<NonNullable<typeof project> | null>(null);

  if (!project || activeDrawer !== 'mask') return null;

  const isOverlayTarget = maskTarget === 'overlay' && selectedLayer?.kind === 'overlay';
  const hasSelectedClip = !!selectedClipId;
  const hasSelectedAdjLayer = selectedLayer?.kind === 'adjustment';

  let currentMask: MaskConfig = project.globalMask || createDefaultMask('adjustment');
  let activeAdjLayer = null;
  if (isOverlayTarget) {
    const ov = (project.overlayClips || []).find((o) => o.id === selectedLayer.id);
    currentMask = ov?.mask || createDefaultMask('cutout');
  } else if (maskTarget === 'layer' && hasSelectedAdjLayer) {
    activeAdjLayer = (project.adjustmentClips || []).find((l) => l.id === selectedLayer.id) ?? null;
    currentMask = activeAdjLayer?.mask || createDefaultMask('adjustment');
  } else if (maskTarget === 'clip' && selectedClipId) {
    const clip = project.clips.find((c) => c.id === selectedClipId);
    currentMask = clip?.mask || createDefaultMask('adjustment');
  }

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
      data-testid="mask-panel"
      style={{
        background: '#121215',
        borderTop: '1px solid rgba(255,255,255,0.08)',
        padding: '8px 12px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        maxHeight: 270,
        overflowY: 'auto',
        flexShrink: 0,
      }}
      className="no-scrollbar"
    >
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 13, fontWeight: 700, color: '#ffffff' }}>Máscara</span>
          {isOverlayTarget ? (
            <span style={tagPillStyle('#38bdf8')}>Sobreposição</span>
          ) : (
            <div style={{ display: 'flex', gap: 4 }}>
              {hasSelectedClip && (
                <button
                  type="button"
                  onClick={() => setMaskTarget('clip')}
                  style={targetTabStyle(maskTarget === 'clip')}
                >
                  Clipe
                </button>
              )}
              {hasSelectedAdjLayer && (
                <button
                  type="button"
                  onClick={() => setMaskTarget('layer')}
                  style={targetTabStyle(maskTarget === 'layer')}
                >
                  Camada
                </button>
              )}
              <button
                type="button"
                onClick={() => setMaskTarget('global')}
                style={targetTabStyle(maskTarget === 'global')}
              >
                Vídeo Inteiro
              </button>
            </div>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {maskTarget === 'layer' && hasSelectedAdjLayer && selectedLayer?.kind === 'adjustment' && (
            <>
              <button
                type="button"
                data-testid="mask-bake-layer-btn"
                onClick={() => bakeAdjustmentLayerToClips(selectedLayer.id)}
                style={{
                  background: 'rgba(168, 85, 247, 0.22)',
                  border: '1px solid rgba(168, 85, 247, 0.65)',
                  borderRadius: 999,
                  padding: '4px 9px',
                  color: '#e9d5ff',
                  fontSize: 10,
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  cursor: 'pointer',
                }}
                title="Incorporar esta máscara, cor e efeito nos clipes afetados"
              >
                <ArrowDownToLine size={11} color="#c084fc" />
                <span>Incorporar</span>
              </button>
              <button
                type="button"
                data-testid="mask-ignore-baked-btn"
                aria-pressed={Boolean(activeAdjLayer?.ignoreBakedClips)}
                onClick={() => toggleAdjustmentLayerIgnoreBaked(selectedLayer.id)}
                style={{
                  background: activeAdjLayer?.ignoreBakedClips
                    ? 'rgba(250, 204, 21, 0.2)'
                    : '#1c1c21',
                  border: activeAdjLayer?.ignoreBakedClips
                    ? '1px solid rgba(250, 204, 21, 0.7)'
                    : '1px solid rgba(255,255,255,0.12)',
                  borderRadius: 999,
                  padding: '4px 8px',
                  color: activeAdjLayer?.ignoreBakedClips ? '#fef08a' : '#9ca3af',
                  fontSize: 10,
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  cursor: 'pointer',
                }}
                title="Não afetar clipes que já possuem efeitos incorporados"
              >
                <ShieldCheck
                  size={11}
                  color={activeAdjLayer?.ignoreBakedClips ? '#fde047' : '#9ca3af'}
                />
                <span>Pular inc.</span>
              </button>
            </>
          )}
          <button
            type="button"
            className="cc-icon-btn"
            onClick={() => setActiveDrawer(null)}
            aria-label="Concluir máscara"
          >
            <Check size={20} color="#00E5DF" strokeWidth={2.7} />
          </button>
        </div>
      </div>

      {/* Mode Switch: Lightroom Selective Adjustment vs Cutout */}
      {!isOverlayTarget && (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
          <button
            type="button"
            onClick={() => updateActiveMask({ mode: 'adjustment' }, true)}
            style={modeBtnStyle(currentMask.mode === 'adjustment')}
          >
            Ajuste Seletivo (Lightroom)
          </button>
          <button
            type="button"
            onClick={() => updateActiveMask({ mode: 'cutout' }, true)}
            style={modeBtnStyle(currentMask.mode === 'cutout')}
          >
            Recorte (Fundo)
          </button>
        </div>
      )}

      {/* Shape Picker */}
      <div className="no-scrollbar" style={{ display: 'flex', gap: 6, overflowX: 'auto' }}>
        {MASK_SHAPES.map((shape) => {
          const Icon = shape.icon;
          const active = currentMask.type === shape.id;
          return (
            <button
              key={shape.id}
              type="button"
              onClick={() => {
                updateActiveMask({ type: shape.id }, true);
                if (shape.id !== 'none' && !isOverlayTarget) {
                  setShowMaskOverlay(true);
                }
              }}
              style={{
                flex: 1,
                minWidth: 62,
                padding: '7px 6px',
                borderRadius: 9,
                background: active ? 'rgba(0, 229, 223, 0.16)' : '#1b1b21',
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
              <Icon size={15} />
              <span>{shape.label}</span>
            </button>
          );
        })}
      </div>

      {/* Controls when a mask shape is active */}
      {currentMask.type !== 'none' ? (
        <>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {!isOverlayTarget && (
              <button
                type="button"
                onClick={() => setShowMaskOverlay(!showMaskOverlay)}
                style={{
                  ...actionPillStyle,
                  background: showMaskOverlay ? 'rgba(244, 63, 94, 0.25)' : '#1c1c22',
                  borderColor: showMaskOverlay ? '#f43f5e' : 'rgba(255,255,255,0.1)',
                  color: showMaskOverlay ? '#fda4af' : '#d1d5db',
                }}
              >
                {showMaskOverlay ? <Eye size={12} /> : <EyeOff size={12} />}
                <span>Área vermelha</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => updateActiveMask({ invert: !currentMask.invert }, true)}
              style={{
                ...actionPillStyle,
                background: currentMask.invert ? 'rgba(0, 229, 223, 0.2)' : '#1c1c22',
                borderColor: currentMask.invert ? '#00E5DF' : 'rgba(255,255,255,0.1)',
                color: currentMask.invert ? '#00E5DF' : '#d1d5db',
              }}
            >
              <FlipHorizontal size={12} />
              <span>Inverter</span>
            </button>

            {!isOverlayTarget && currentMask.mode === 'adjustment' && (
              <button
                type="button"
                onClick={() => {
                  setShowMaskOverlay(false);
                  setActiveDrawer(
                    'adjust',
                    maskTarget === 'layer' ? 'layer' : maskTarget === 'clip' ? 'clip' : 'global',
                  );
                }}
                style={{
                  ...actionPillStyle,
                  background: 'rgba(0, 229, 223, 0.16)',
                  borderColor: 'rgba(0, 229, 223, 0.5)',
                  color: '#00E5DF',
                }}
              >
                <SlidersHorizontal size={12} />
                <span>Ajustar Cores</span>
              </button>
            )}

            <button type="button" onClick={resetActiveMask} style={actionPillStyle}>
              <RotateCcw size={12} />
              <span>Resetar</span>
            </button>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <CapCutSlider
              label="Suavização (Feather)"
              value={Math.round(currentMask.feather)}
              min={0}
              max={100}
              step={1}
              defaultValue={28}
              onCommitStart={startCommit}
              onCommitEnd={endCommit}
              onChange={(v) => updateActiveMask({ feather: v })}
            />
            <CapCutSlider
              label="Ângulo (°)"
              value={Math.round(currentMask.angleDeg)}
              min={-180}
              max={180}
              step={1}
              defaultValue={0}
              onCommitStart={startCommit}
              onCommitEnd={endCommit}
              onChange={(v) => updateActiveMask({ angleDeg: v })}
            />
          </div>

          {currentMask.type !== 'linear' && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              {currentMask.type !== 'split' && (
                <CapCutSlider
                  label="Largura (%)"
                  value={Math.round(currentMask.width * 100)}
                  min={8}
                  max={100}
                  step={1}
                  defaultValue={35}
                  onCommitStart={startCommit}
                  onCommitEnd={endCommit}
                  onChange={(v) => updateActiveMask({ width: v / 100 })}
                />
              )}
              <CapCutSlider
                label={currentMask.type === 'split' ? 'Espessura (%)' : 'Altura (%)'}
                value={Math.round(currentMask.height * 100)}
                min={8}
                max={100}
                step={1}
                defaultValue={35}
                onCommitStart={startCommit}
                onCommitEnd={endCommit}
                onChange={(v) => updateActiveMask({ height: v / 100 })}
              />
            </div>
          )}

          <div style={{ fontSize: 10, color: '#6b7280', textAlign: 'center' }}>
            Dica: arraste o pino ciano no vídeo para posicionar ou gire pelo pino branco.
          </div>
        </>
      ) : (
        <div style={{ fontSize: 11, color: '#9ca3af', textAlign: 'center', padding: '6px 0' }}>
          Escolha uma forma (Linear, Radial, Retângulo ou Faixa) para aplicar ajustes de cor
          seletivos estilo Lightroom ou recortar áreas do vídeo.
        </div>
      )}
    </div>
  );
};

function targetTabStyle(active: boolean): React.CSSProperties {
  return {
    padding: '3px 8px',
    borderRadius: 999,
    fontSize: 10,
    fontWeight: 700,
    border: active ? '1px solid #00E5DF' : '1px solid rgba(255,255,255,0.12)',
    background: active ? 'rgba(0,229,223,0.18)' : '#1c1c22',
    color: active ? '#00E5DF' : '#9ca3af',
    cursor: 'pointer',
  };
}

function tagPillStyle(color: string): React.CSSProperties {
  return {
    padding: '2px 8px',
    borderRadius: 999,
    fontSize: 10,
    fontWeight: 700,
    background: `${color}22`,
    border: `1px solid ${color}88`,
    color,
  };
}

function modeBtnStyle(active: boolean): React.CSSProperties {
  return {
    padding: '6px 8px',
    borderRadius: 8,
    fontSize: 11,
    fontWeight: 700,
    border: active ? '1px solid #00E5DF' : '1px solid rgba(255,255,255,0.08)',
    background: active ? 'rgba(0,229,223,0.16)' : '#1a1a20',
    color: active ? '#00E5DF' : '#9ca3af',
    cursor: 'pointer',
  };
}

const actionPillStyle: React.CSSProperties = {
  background: '#1c1c22',
  border: '1px solid rgba(255,255,255,0.1)',
  borderRadius: 999,
  padding: '5px 10px',
  color: '#d1d5db',
  fontSize: 10,
  fontWeight: 700,
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  cursor: 'pointer',
};
