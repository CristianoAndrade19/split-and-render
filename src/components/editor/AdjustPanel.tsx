import React, { useState } from 'react';
import {
  Activity,
  Aperture,
  ArrowDownToLine,
  Check,
  CircleDot,
  Contrast,
  Disc3,
  Droplet,
  Eye,
  Flame,
  Layers,
  Palette,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Sun,
  SunDim,
  Thermometer,
  Triangle,
  Wand2,
  Waves,
  Wind,
  X,
} from 'lucide-react';
import {
  ADJUST_TOOLS,
  EFFECT_PRESET_LABELS,
  HSL_CHANNELS,
  LOOK_PRESETS,
  createDefaultAdjustments,
  isAdjustmentModified,
} from '../../constants/adjustments';
import {
  findClipsAffectedByAdjustmentLayer,
  isClipWithBakedEffects,
} from '../../engine/math/timelineOps';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import { useProjectHistoryGesture } from '../../hooks/useProjectHistoryGesture';
import type {
  AdjustToolKey,
  ClipAdjustments,
  HslChannelKey,
  ScalarAdjustmentKey,
} from '../../types/editor';
import { CapCutSlider } from './CapCutSlider';
import { ColorWheelsEditor } from './ColorWheelsEditor';
import { CurvesEditor } from './CurvesEditor';

const TOOL_ICONS: Record<AdjustToolKey, React.ComponentType<{ size?: number; color?: string }>> = {
  brightness: Sun,
  contrast: Contrast,
  saturation: Droplet,
  brilliance: Sparkles,
  exposure: Aperture,
  sharpen: Triangle,
  clarity: Eye,
  hsl: Palette,
  curves: Activity,
  colorWheels: CircleDot,
  highlights: SunDim,
  shadows: Flame,
  temp: Thermometer,
  tint: Waves,
  fade: Wind,
  vignette: CircleDot,
  grain: Sparkles,
  aberration: Layers,
};

export const AdjustPanel: React.FC = () => {
  const project = useEditorStore(getActiveProjectFromStore);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const selectedLayer = useEditorStore((s) => s.selectedLayer);
  const activeDrawer = useEditorStore((s) => s.activeDrawer);
  const activeAdjustTool = useEditorStore((s) => s.activeAdjustTool);
  const adjustTarget = useEditorStore((s) => s.adjustTarget);

  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const setActiveAdjustTool = useEditorStore((s) => s.setActiveAdjustTool);
  const updateAdjustments = useEditorStore((s) => s.updateAdjustments);
  const applyClipAdjustmentsToAll = useEditorStore((s) => s.applyClipAdjustmentsToAll);
  const resetActiveAdjustments = useEditorStore((s) => s.resetActiveAdjustments);
  const bakeAdjustmentLayerToClips = useEditorStore((s) => s.bakeAdjustmentLayerToClips);
  const removeClipEffectPreset = useEditorStore((s) => s.removeClipEffectPreset);
  const toggleAdjustmentLayerIgnoreBaked = useEditorStore(
    (s) => s.toggleAdjustmentLayerIgnoreBaked,
  );
  const toggleClipBakedEffectsFlag = useEditorStore((s) => s.toggleClipBakedEffectsFlag);

  const [hslChannel, setHslChannel] = useState<HslChannelKey>('red');
  const history = useProjectHistoryGesture(
    `${project?.id}:${activeDrawer}:${adjustTarget}:${selectedLayer?.id}:${selectedClipId}:${activeAdjustTool}`,
  );

  if (!project || (activeDrawer !== 'adjust' && activeDrawer !== 'filters')) return null;

  const selectedClip = selectedClipId
    ? project.clips.find((c) => c.id === selectedClipId) ?? null
    : null;
  const selectedAdjLayer =
    selectedLayer?.kind === 'adjustment'
      ? (project.adjustmentClips || []).find((l) => l.id === selectedLayer.id) ?? null
      : null;
  const selectedOverlayLayer =
    selectedLayer?.kind === 'overlay'
      ? (project.overlayClips || []).find((o) => o.id === selectedLayer.id) ?? null
      : null;

  const activeAdj: ClipAdjustments =
    adjustTarget === 'overlay' && selectedOverlayLayer
      ? selectedOverlayLayer.adjustments || createDefaultAdjustments()
      : adjustTarget === 'layer' && selectedAdjLayer
        ? selectedAdjLayer.adjustments
        : adjustTarget === 'clip' && selectedClip
          ? selectedClip.adjustments
          : project.globalAdjustments;

  const handleCommitStart = history.begin;
  const handleCommitEnd = history.finish;

  const currentToolMeta = ADJUST_TOOLS.find((t) => t.key === activeAdjustTool) ?? ADJUST_TOOLS[0];

  const applyLookPreset = (presetId: string) => {
    const preset = LOOK_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    handleCommitStart();
    updateAdjustments(() => ({
      ...createDefaultAdjustments(),
      ...preset.patch,
      curves: {
        ...createDefaultAdjustments().curves,
        ...(preset.patch.curves ?? {}),
      },
    }));
    handleCommitEnd();
  };

  return (
    <div
      data-testid="adjust-panel"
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
      {/* Top Action Bar: Aplicar a tudo | Redefinir | Máscara | Match Ajuste | Target Badge | Confirmar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 6,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            data-testid="apply-all-adjust-btn"
            onClick={applyClipAdjustmentsToAll}
            style={topActionBtnStyle}
          >
            <Layers size={13} color="#00E5DF" />
            <span>Aplicar a tudo</span>
          </button>

          <button
            type="button"
            data-testid="reset-adjust-btn"
            onClick={resetActiveAdjustments}
            style={topActionBtnStyle}
          >
            <RotateCcw size={13} />
            <span>Redefinir</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveDrawer('mask', adjustTarget)}
            style={{
              ...topActionBtnStyle,
              borderColor: 'rgba(244, 63, 94, 0.4)',
              color: '#fda4af',
            }}
            title="Aplicar ajuste seletivo com máscara estilo Lightroom"
          >
            <Disc3 size={13} color="#f43f5e" />
            <span>Máscara</span>
          </button>

          {(adjustTarget === 'clip' || adjustTarget === 'overlay') && (
            <button
              type="button"
              data-testid="open-color-match-btn"
              onClick={() => setActiveDrawer('color-match', adjustTarget)}
              style={{
                ...topActionBtnStyle,
                background: 'rgba(0, 229, 223, 0.14)',
                borderColor: 'rgba(0, 229, 223, 0.55)',
                color: '#00E5DF',
              }}
              title="Igualar luz e cor automaticamente com outro vídeo do projeto"
            >
              <Wand2 size={13} color="#00E5DF" />
              <span>Match Ajuste</span>
            </button>
          )}

          {adjustTarget === 'layer' && selectedAdjLayer && (() => {
            const affectedCount = findClipsAffectedByAdjustmentLayer(
              project.clips,
              selectedAdjLayer,
            ).length;
            const ignoreBaked = Boolean(selectedAdjLayer.ignoreBakedClips);
            return (
              <>
                <button
                  type="button"
                  data-testid="bake-layer-to-clips-btn"
                  onClick={() => bakeAdjustmentLayerToClips(selectedAdjLayer.id)}
                  style={{
                    ...topActionBtnStyle,
                    background:
                      affectedCount > 0 ? 'rgba(168, 85, 247, 0.22)' : '#1c1c21',
                    borderColor:
                      affectedCount > 0
                        ? 'rgba(168, 85, 247, 0.7)'
                        : 'rgba(255,255,255,0.12)',
                    color: affectedCount > 0 ? '#e9d5ff' : '#9ca3af',
                    fontWeight: 600,
                  }}
                  title="Incorporar ajustes e efeito desta camada diretamente nos clipes afetados"
                >
                  <ArrowDownToLine
                    size={13}
                    color={affectedCount > 0 ? '#c084fc' : '#9ca3af'}
                  />
                  <span>Incorporar ({affectedCount})</span>
                </button>
                <button
                  type="button"
                  data-testid="toggle-ignore-baked-btn"
                  aria-pressed={ignoreBaked}
                  onClick={() => toggleAdjustmentLayerIgnoreBaked(selectedAdjLayer.id)}
                  style={{
                    ...topActionBtnStyle,
                    background: ignoreBaked ? 'rgba(250, 204, 21, 0.2)' : '#1c1c21',
                    borderColor: ignoreBaked
                      ? 'rgba(250, 204, 21, 0.7)'
                      : 'rgba(255,255,255,0.12)',
                    color: ignoreBaked ? '#fef08a' : '#9ca3af',
                    fontWeight: ignoreBaked ? 600 : 500,
                  }}
                  title="Não afetar clipes que já possuem efeitos incorporados"
                >
                  <ShieldCheck
                    size={13}
                    color={ignoreBaked ? '#fde047' : '#9ca3af'}
                  />
                  <span>Ignorar incorporados</span>
                </button>
              </>
            );
          })()}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto' }}>
          <span
            style={{
              fontSize: 10,
              fontWeight: 600,
              color: adjustTarget === 'global' ? '#00E5DF' : '#9ca3af',
              background: '#1c1c21',
              padding: '3px 8px',
              borderRadius: 999,
            }}
          >
            {adjustTarget === 'overlay' && selectedOverlayLayer
              ? `Camada: ${selectedOverlayLayer.name}`
              : adjustTarget === 'layer' && selectedAdjLayer
                ? `Camada: ${selectedAdjLayer.name}`
                : adjustTarget === 'global'
                  ? 'Ajuste Global'
                  : selectedClip?.name || 'Clipe'}
          </span>

          <button
            type="button"
            data-testid="confirm-adjust-btn"
            className="cc-icon-btn"
            onClick={() => setActiveDrawer(null)}
            style={{ padding: '4px 6px' }}
            aria-label="Concluir ajustes"
          >
            <Check size={20} color="#00E5DF" strokeWidth={2.7} />
          </button>
        </div>
      </div>

      {/* Baked Effect Presets Strip (when editing a clip with incorporated effects or baked flag) */}
      {adjustTarget === 'clip' &&
        selectedClip &&
        (isClipWithBakedEffects(selectedClip) ||
          (selectedClip.effectPresets && selectedClip.effectPresets.length > 0)) && (() => {
          const isBaked = isClipWithBakedEffects(selectedClip);
          return (
            <div
              data-testid="clip-baked-effects-row"
              className="no-scrollbar"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                overflowX: 'auto',
                paddingBottom: 2,
              }}
            >
              <button
                type="button"
                data-testid="toggle-clip-baked-flag-btn"
                aria-pressed={isBaked}
                onClick={() => toggleClipBakedEffectsFlag(selectedClip.id)}
                style={{
                  flexShrink: 0,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '3px 8px',
                  borderRadius: 999,
                  background: isBaked ? 'rgba(250, 204, 21, 0.18)' : '#1c1c21',
                  border: isBaked
                    ? '1px solid rgba(250, 204, 21, 0.65)'
                    : '1px solid rgba(255,255,255,0.12)',
                  color: isBaked ? '#fef08a' : '#9ca3af',
                  fontSize: 10,
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
                title="Alternar flag de efeitos já incorporados neste clipe"
              >
                <ShieldCheck size={10} color={isBaked ? '#fde047' : '#9ca3af'} />
                <span>{isBaked ? 'Incorporado' : 'Marcar incorporado'}</span>
              </button>
              {(selectedClip.effectPresets || []).map((preset) => (
                <span
                  key={preset}
                  data-testid={`clip-baked-effect-${preset}`}
                  style={{
                    flexShrink: 0,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    padding: '3px 8px',
                    borderRadius: 999,
                    background: 'rgba(168, 85, 247, 0.2)',
                    border: '1px solid rgba(168, 85, 247, 0.55)',
                    color: '#f3e8ff',
                    fontSize: 10,
                    fontWeight: 600,
                  }}
                >
                  <Sparkles size={10} color="#c084fc" />
                  <span>{EFFECT_PRESET_LABELS[preset] || preset}</span>
                  <button
                    type="button"
                    data-testid={`remove-clip-effect-${preset}`}
                    onClick={() => removeClipEffectPreset(selectedClip.id, preset)}
                    aria-label={`Remover efeito ${EFFECT_PRESET_LABELS[preset] || preset}`}
                    style={{
                      background: 'transparent',
                      border: 'none',
                      padding: 0,
                      marginLeft: 2,
                      display: 'inline-flex',
                      alignItems: 'center',
                      color: '#d8b4fe',
                      cursor: 'pointer',
                    }}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          );
        })()}

      {/* Mode: Filters / Looks OR Fine Adjustments */}
      {activeDrawer === 'filters' ? (
        <div className="no-scrollbar" style={{ display: 'flex', gap: 10, overflowX: 'auto', paddingBottom: 4 }}>
          {LOOK_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => applyLookPreset(preset.id)}
              style={{
                flexShrink: 0,
                width: 68,
                background: 'transparent',
                border: 'none',
                padding: 0,
                cursor: 'pointer',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 5,
              }}
            >
              <div
                style={{
                  width: 60,
                  height: 60,
                  borderRadius: 10,
                  background: preset.swatch,
                  border: '1.5px solid rgba(255,255,255,0.2)',
                }}
              />
              <span style={{ fontSize: 11, color: '#e5e7eb', fontWeight: 500 }}>
                {preset.name}
              </span>
            </button>
          ))}
        </div>
      ) : (
        <>
          {/* Active Parameter Control */}
          <div style={{ minHeight: 54, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
            {activeAdjustTool === 'hsl' ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {/* 8 Color Swatches */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0 4px' }}>
                  {HSL_CHANNELS.map((ch) => {
                    const selected = ch.key === hslChannel;
                    const vals = activeAdj.hsl[ch.key];
                    const modified = vals.hue !== 0 || vals.saturation !== 0 || vals.luminance !== 0;
                    return (
                      <button
                        key={ch.key}
                        type="button"
                        data-testid={`hsl-swatch-${ch.key}`}
                        onClick={() => setHslChannel(ch.key)}
                        style={{
                          width: 24,
                          height: 24,
                          borderRadius: '50%',
                          background: ch.hex,
                          border: selected ? '2.5px solid #ffffff' : '2px solid transparent',
                          boxShadow: selected ? '0 0 0 2px #00E5DF' : 'none',
                          position: 'relative',
                          cursor: 'pointer',
                        }}
                        title={ch.label}
                      >
                        {modified && (
                          <span
                            style={{
                              position: 'absolute',
                              bottom: -5,
                              left: '50%',
                              transform: 'translateX(-50%)',
                              width: 4,
                              height: 4,
                              borderRadius: '50%',
                              background: '#00E5DF',
                            }}
                          />
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* Matiz, Saturação, Luminância */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10 }}>
                  <CapCutSlider
                    label="Matiz"
                    value={activeAdj.hsl[hslChannel].hue}
                    min={-100}
                    max={100}
                    onCommitStart={handleCommitStart}
                    onCommitEnd={handleCommitEnd}
                    onChange={(hue) =>
                      updateAdjustments((prev) => ({
                        ...prev,
                        hsl: { ...prev.hsl, [hslChannel]: { ...prev.hsl[hslChannel], hue } },
                      }))
                    }
                  />
                  <CapCutSlider
                    label="Saturação"
                    value={activeAdj.hsl[hslChannel].saturation}
                    min={-100}
                    max={100}
                    onCommitStart={handleCommitStart}
                    onCommitEnd={handleCommitEnd}
                    onChange={(saturation) =>
                      updateAdjustments((prev) => ({
                        ...prev,
                        hsl: {
                          ...prev.hsl,
                          [hslChannel]: { ...prev.hsl[hslChannel], saturation },
                        },
                      }))
                    }
                  />
                  <CapCutSlider
                    label="Luminância"
                    value={activeAdj.hsl[hslChannel].luminance}
                    min={-100}
                    max={100}
                    onCommitStart={handleCommitStart}
                    onCommitEnd={handleCommitEnd}
                    onChange={(luminance) =>
                      updateAdjustments((prev) => ({
                        ...prev,
                        hsl: {
                          ...prev.hsl,
                          [hslChannel]: { ...prev.hsl[hslChannel], luminance },
                        },
                      }))
                    }
                  />
                </div>
              </div>
            ) : activeAdjustTool === 'curves' ? (
              <CurvesEditor
                curves={activeAdj.curves}
                onCommitStart={handleCommitStart}
                onCommitEnd={handleCommitEnd}
                onChange={(curves) =>
                  updateAdjustments((prev) => ({
                    ...prev,
                    curves,
                  }))
                }
              />
            ) : activeAdjustTool === 'colorWheels' ? (
              <ColorWheelsEditor
                wheels={activeAdj.colorWheels}
                onCommitStart={handleCommitStart}
                onCommitEnd={handleCommitEnd}
                onChange={(colorWheels) =>
                  updateAdjustments((prev) => ({
                    ...prev,
                    colorWheels,
                  }))
                }
              />
            ) : (
              <div>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: 2,
                  }}
                >
                  <span style={{ fontSize: 12, fontWeight: 600, color: '#e5e7eb' }}>
                    {currentToolMeta.label}
                  </span>
                  <span
                    className="tabular-nums"
                    style={{
                      fontSize: 12,
                      fontWeight: 700,
                      color:
                        activeAdj[activeAdjustTool as ScalarAdjustmentKey] !== 0
                          ? '#00E5DF'
                          : '#9ca3af',
                    }}
                  >
                    {activeAdj[activeAdjustTool as ScalarAdjustmentKey] > 0 &&
                    (currentToolMeta.min ?? -50) < 0
                      ? `+${activeAdj[activeAdjustTool as ScalarAdjustmentKey]}`
                      : activeAdj[activeAdjustTool as ScalarAdjustmentKey]}
                  </span>
                </div>
                <CapCutSlider
                  testId={`slider-${activeAdjustTool}`}
                  ariaLabel={currentToolMeta.label}
                  value={activeAdj[activeAdjustTool as ScalarAdjustmentKey]}
                  min={currentToolMeta.min ?? -50}
                  max={currentToolMeta.max ?? 50}
                  defaultValue={currentToolMeta.defaultValue ?? 0}
                  onCommitStart={handleCommitStart}
                  onCommitEnd={handleCommitEnd}
                  onChange={(val) =>
                    updateAdjustments((prev) => ({
                      ...prev,
                      [activeAdjustTool]: val,
                    }))
                  }
                />
              </div>
            )}
          </div>

          {/* Horizontal Scroll Carousel of all 18 CapCut Adjustment Tools */}
          <div
            className="no-scrollbar"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              overflowX: 'auto',
              paddingTop: 2,
              paddingBottom: 2,
            }}
          >
            {ADJUST_TOOLS.map((tool) => {
              const Icon = TOOL_ICONS[tool.key];
              const active = activeAdjustTool === tool.key;
              const modified = isAdjustmentModified(activeAdj, tool.key);
              return (
                <button
                  key={tool.key}
                  type="button"
                  data-testid={`adjust-tool-${tool.key}`}
                  onClick={() => setActiveAdjustTool(tool.key)}
                  style={{
                    flexShrink: 0,
                    minWidth: 64,
                    padding: '6px 6px',
                    borderRadius: 10,
                    background: active ? '#222229' : 'transparent',
                    border: active
                      ? '1px solid rgba(0, 229, 223, 0.45)'
                      : '1px solid transparent',
                    color: active ? '#00E5DF' : '#d1d5db',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: 4,
                    cursor: 'pointer',
                    position: 'relative',
                  }}
                >
                  <Icon size={18} color={active ? '#00E5DF' : '#e5e7eb'} />
                  <span style={{ fontSize: 10, fontWeight: active ? 700 : 500, whiteSpace: 'nowrap' }}>
                    {tool.label}
                  </span>
                  {modified && (
                    <span
                      style={{
                        position: 'absolute',
                        top: 4,
                        right: 10,
                        width: 5,
                        height: 5,
                        borderRadius: '50%',
                        background: '#00E5DF',
                      }}
                    />
                  )}
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
};

const topActionBtnStyle: React.CSSProperties = {
  background: '#1c1c21',
  border: '1px solid rgba(255,255,255,0.08)',
  borderRadius: 999,
  padding: '4px 10px',
  color: '#e5e7eb',
  fontSize: 11,
  fontWeight: 600,
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  cursor: 'pointer',
};
