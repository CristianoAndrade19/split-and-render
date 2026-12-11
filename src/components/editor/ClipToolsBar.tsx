import React, { useRef } from 'react';
import {
  ArrowDownToLine,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckSquare,
  ChevronLeft,
  ClipboardPaste,
  Copy,
  Crop,
  Diamond,
  Disc3,
  Gauge,
  Layers,
  Music,
  Palette,
  Ratio,
  Rewind,
  Scissors,
  ShieldCheck,
  SlidersHorizontal,
  Snowflake,
  Sparkles,
  Trash2,
  Type,
  Volume2,
  Wand2,
  X,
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
  const multiSelectMode = useEditorStore((s) => s.multiSelectMode);
  const multiSelectedLayers = useEditorStore((s) => s.multiSelectedLayers);
  const activeDrawer = useEditorStore((s) => s.activeDrawer);

  const selectClip = useEditorStore((s) => s.selectClip);
  const selectLayer = useEditorStore((s) => s.selectLayer);
  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const setMaskTarget = useEditorStore((s) => s.setMaskTarget);
  const splitAtTime = useEditorStore((s) => s.splitAtTime);
  const deleteSelectedClip = useEditorStore((s) => s.deleteSelectedClip);
  const duplicateSelectedClip = useEditorStore((s) => s.duplicateSelectedClip);
  const toggleClipReversed = useEditorStore((s) => s.toggleClipReversed);
  const insertFreezeFrameAt = useEditorStore((s) => s.insertFreezeFrameAt);
  const reorderClips = useEditorStore((s) => s.reorderClips);
  const setClipVolume = useEditorStore((s) => s.setClipVolume);
  const setAspectRatio = useEditorStore((s) => s.setAspectRatio);
  const commitHistorySnapshot = useEditorStore((s) => s.commitHistorySnapshot);
  const showToast = useEditorStore((s) => s.showToast);

  const deleteOverlayClip = useEditorStore((s) => s.deleteOverlayClip);
  const addAdjustmentLayerAt = useEditorStore((s) => s.addAdjustmentLayerAt);
  const bakeAdjustmentLayerToClips = useEditorStore((s) => s.bakeAdjustmentLayerToClips);
  const toggleAdjustmentLayerIgnoreBaked = useEditorStore(
    (s) => s.toggleAdjustmentLayerIgnoreBaked,
  );
  const deleteAdjustmentClip = useEditorStore((s) => s.deleteAdjustmentClip);
  const splitSelectedAudioAtTime = useEditorStore((s) => s.splitSelectedAudioAtTime);
  const deleteAudioClip = useEditorStore((s) => s.deleteAudioClip);
  const addTextClipAt = useEditorStore((s) => s.addTextClipAt);
  const deleteTextClip = useEditorStore((s) => s.deleteTextClip);
  const alignLayerToClipAtTime = useEditorStore((s) => s.alignLayerToClipAtTime);
  const snapLayerEdgeToTime = useEditorStore((s) => s.snapLayerEdgeToTime);
  const moveClipToOverlayLayer = useEditorStore((s) => s.moveClipToOverlayLayer);
  const splitSelectedOverlayAtTime = useEditorStore((s) => s.splitSelectedOverlayAtTime);
  const clipboardLayer = useEditorStore((s) => s.clipboardLayer);
  const copySelectedLayer = useEditorStore((s) => s.copySelectedLayer);
  const pasteClipboardAt = useEditorStore((s) => s.pasteClipboardAt);
  const clearMultiSelection = useEditorStore((s) => s.clearMultiSelection);
  const selectAllTimelineClips = useEditorStore((s) => s.selectAllTimelineClips);
  const shiftSelectedClipBlock = useEditorStore((s) => s.shiftSelectedClipBlock);
  const nudgeSelectedFreeBlock = useEditorStore((s) => s.nudgeSelectedFreeBlock);
  const alignSelectedFreeBlockToTime = useEditorStore((s) => s.alignSelectedFreeBlockToTime);
  const deleteMultiSelectedLayers = useEditorStore((s) => s.deleteMultiSelectedLayers);

  const beforeRef = useRef<NonNullable<typeof project> | null>(null);

  if (!project) return null;
  const selectedClipIdx = selectedClipId
    ? project.clips.findIndex((c) => c.id === selectedClipId)
    : -1;
  const selectedClip = selectedClipIdx >= 0 ? project.clips[selectedClipIdx] : null;

  // Mini-drawers: Volume, Proporção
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
    activeDrawer === 'speed' ||
    activeDrawer === 'mask' ||
    activeDrawer === 'transition' ||
    activeDrawer === 'overlay' ||
    activeDrawer === 'canvas' ||
    activeDrawer === 'audio' ||
    activeDrawer === 'effects' ||
    activeDrawer === 'text' ||
    activeDrawer === 'color-match'
  ) {
    return null;
  }

  // Contextual Bar: Multi-Clip Block Selection Mode
  if (multiSelectMode || multiSelectedLayers.length >= 2) {
    const selectedVideoCount = multiSelectedLayers.filter((x) => x.kind === 'video').length;
    const selectedFreeCount = multiSelectedLayers.filter((x) => x.kind !== 'video').length;
    const totalSel = multiSelectedLayers.length;

    return (
      <div data-testid="multi-select-toolbar" style={toolbarContainerStyle}>
        <button
          type="button"
          data-testid="multi-select-clear-btn"
          onClick={clearMultiSelection}
          style={backBtnStyle}
          aria-label="Sair da seleção múltipla"
        >
          <X size={17} />
        </button>

        <div className="no-scrollbar" style={carouselStyle}>
          <div
            className="tabular-nums"
            style={{
              flexShrink: 0,
              padding: '5px 9px',
              borderRadius: 8,
              background: 'rgba(0, 229, 223, 0.16)',
              border: '1px solid rgba(0, 229, 223, 0.5)',
              color: '#00E5DF',
              fontSize: 11,
              fontWeight: 800,
            }}
          >
            {totalSel} sel.
          </div>

          <button
            type="button"
            data-testid="multi-select-all-btn"
            onClick={selectAllTimelineClips}
            style={toolBtnStyle}
          >
            <CheckSquare size={18} color="#e5e7eb" />
            <span style={{ fontSize: 10, color: '#d1d5db' }}>Tudo</span>
          </button>

          {selectedVideoCount > 0 && (
            <>
              <button
                type="button"
                data-testid="multi-move-left-btn"
                onClick={() => shiftSelectedClipBlock(-1)}
                style={toolBtnStyle}
              >
                <ArrowLeft size={19} color="#00E5DF" />
                <span style={{ fontSize: 10, color: '#00E5DF', fontWeight: 700 }}>Mover ◀</span>
              </button>
              <button
                type="button"
                data-testid="multi-move-right-btn"
                onClick={() => shiftSelectedClipBlock(1)}
                style={toolBtnStyle}
              >
                <ArrowRight size={19} color="#00E5DF" />
                <span style={{ fontSize: 10, color: '#00E5DF', fontWeight: 700 }}>Mover ▶</span>
              </button>
            </>
          )}

          {selectedVideoCount === 0 && selectedFreeCount > 0 && (
            <>
              <button
                type="button"
                data-testid="multi-nudge-left-btn"
                onClick={() => nudgeSelectedFreeBlock(-0.5)}
                style={toolBtnStyle}
              >
                <ArrowLeft size={19} color="#00E5DF" />
                <span style={{ fontSize: 10, color: '#00E5DF', fontWeight: 700 }}>-0.5s</span>
              </button>
              <button
                type="button"
                data-testid="multi-nudge-right-btn"
                onClick={() => nudgeSelectedFreeBlock(0.5)}
                style={toolBtnStyle}
              >
                <ArrowRight size={19} color="#00E5DF" />
                <span style={{ fontSize: 10, color: '#00E5DF', fontWeight: 700 }}>+0.5s</span>
              </button>
              <button
                type="button"
                data-testid="multi-align-playhead-btn"
                onClick={() => alignSelectedFreeBlockToTime(playback.getTime())}
                style={toolBtnStyle}
              >
                <Diamond size={18} color="#00E5DF" />
                <span style={{ fontSize: 10, color: '#00E5DF', fontWeight: 700 }}>Na linha</span>
              </button>
            </>
          )}

          {totalSel > 0 && (
            <button
              type="button"
              data-testid="multi-delete-btn"
              onClick={() => {
                if (selectedVideoCount > 0) playback.pause();
                const res = deleteMultiSelectedLayers();
                if (res && selectedVideoCount > 0) {
                  playback.updateScene(res.updatedProject, useEditorStore.getState().mediaMap);
                  playback.seek(res.junctionTime);
                }
              }}
              style={toolBtnStyle}
            >
              <Trash2 size={18} color="#ff453a" />
              <span style={{ fontSize: 10, color: '#ff453a' }}>Excluir</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  // Contextual Bar: Selected Overlay (Sobreposição / PiP)
  if (selectedLayer?.kind === 'overlay') {
    return (
      <div style={toolbarContainerStyle}>
        <button type="button" onClick={() => selectLayer(null)} style={backBtnStyle}>
          <ChevronLeft size={18} />
        </button>
        <div className="no-scrollbar" style={carouselStyle}>
          <button type="button" onClick={() => setActiveDrawer('overlay')} style={toolBtnStyle}>
            <Layers size={19} color="#38bdf8" />
            <span style={{ fontSize: 10, color: '#7dd3fc', fontWeight: 600 }}>Camadas</span>
          </button>
          <button
            type="button"
            onClick={() => splitSelectedOverlayAtTime(playback.getTime())}
            style={toolBtnStyle}
          >
            <Scissors size={19} color="#ffffff" />
            <span style={{ fontSize: 10, color: '#d1d5db' }}>Dividir</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveDrawer('adjust', 'overlay')}
            style={toolBtnStyle}
          >
            <SlidersHorizontal size={19} color="#00E5DF" />
            <span style={{ fontSize: 10, color: '#00E5DF' }}>Ajustar</span>
          </button>
          <button
            type="button"
            data-testid="tool-color-match"
            onClick={() => setActiveDrawer('color-match', 'overlay')}
            style={toolBtnStyle}
          >
            <Wand2 size={19} color="#00E5DF" />
            <span style={{ fontSize: 10, color: '#00E5DF', fontWeight: 600 }}>Match Cor</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setMaskTarget('overlay');
              setActiveDrawer('mask');
            }}
            style={toolBtnStyle}
          >
            <Disc3 size={19} color="#f43f5e" />
            <span style={{ fontSize: 10, color: '#fda4af' }}>Máscara</span>
          </button>
          <button
            type="button"
            onClick={() => alignLayerToClipAtTime('overlay', selectedLayer.id, playback.getTime())}
            style={toolBtnStyle}
          >
            <Scissors size={19} color="#34d399" />
            <span style={{ fontSize: 10, color: '#6ee7b7' }}>No clipe</span>
          </button>
          <button
            type="button"
            onClick={() => snapLayerEdgeToTime('overlay', selectedLayer.id, playback.getTime())}
            style={toolBtnStyle}
          >
            <Diamond size={19} color="#00E5DF" />
            <span style={{ fontSize: 10, color: '#00E5DF' }}>Na linha</span>
          </button>
          <button
            type="button"
            data-testid="copy-layer-btn"
            onClick={() => copySelectedLayer()}
            style={toolBtnStyle}
          >
            <Copy size={19} color="#e5e7eb" />
            <span style={{ fontSize: 10, color: '#d1d5db' }}>Copiar</span>
          </button>
          {clipboardLayer && (
            <button
              type="button"
              data-testid="paste-layer-btn"
              onClick={() => pasteClipboardAt(playback.getTime())}
              style={toolBtnStyle}
            >
              <ClipboardPaste size={19} color="#00E5DF" />
              <span style={{ fontSize: 10, color: '#00E5DF', fontWeight: 700 }}>Colar</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => deleteOverlayClip(selectedLayer.id)}
            style={toolBtnStyle}
          >
            <Trash2 size={19} color="#ff453a" />
            <span style={{ fontSize: 10, color: '#ff453a' }}>Excluir</span>
          </button>
        </div>
      </div>
    );
  }

  // Contextual Bar: Selected Adjustment/Effect Layer
  if (selectedLayer?.kind === 'adjustment') {
    const activeAdj =
      (project.adjustmentClips || []).find((a) => a.id === selectedLayer.id) ?? null;
    const ignoreBaked = Boolean(activeAdj?.ignoreBakedClips);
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
          <button
            type="button"
            onClick={() => setActiveDrawer('mask', 'layer')}
            style={toolBtnStyle}
          >
            <Disc3 size={19} color="#f43f5e" />
            <span style={{ fontSize: 10, color: '#fda4af' }}>Máscara</span>
          </button>
          <button type="button" onClick={() => setActiveDrawer('effects')} style={toolBtnStyle}>
            <Sparkles size={19} color="#a855f7" />
            <span style={{ fontSize: 10, color: '#d1d5db' }}>Efeito</span>
          </button>
          <button
            type="button"
            data-testid="tool-bake-layer"
            onClick={() => bakeAdjustmentLayerToClips(selectedLayer.id)}
            style={toolBtnStyle}
            title="Incorporar efeito e ajustes desta camada diretamente nos clipes afetados"
          >
            <ArrowDownToLine size={19} color="#c084fc" />
            <span style={{ fontSize: 10, color: '#e9d5ff', fontWeight: 600 }}>Incorporar</span>
          </button>
          <button
            type="button"
            data-testid="tool-ignore-baked-layer"
            aria-pressed={ignoreBaked}
            onClick={() => toggleAdjustmentLayerIgnoreBaked(selectedLayer.id)}
            style={toolBtnStyle}
            title="Não afetar clipes que já possuem efeitos incorporados"
          >
            <ShieldCheck size={19} color={ignoreBaked ? '#fde047' : '#9ca3af'} />
            <span
              style={{
                fontSize: 10,
                color: ignoreBaked ? '#fef08a' : '#d1d5db',
                fontWeight: ignoreBaked ? 700 : 500,
              }}
            >
              Pular inc.
            </span>
          </button>
          <button
            type="button"
            onClick={() => addAdjustmentLayerAt(playback.getTime(), 'none', false)}
            style={toolBtnStyle}
          >
            <Layers size={19} color="#c084fc" />
            <span style={{ fontSize: 10, color: '#e9d5ff' }}>+ Camada</span>
          </button>
          <button
            type="button"
            onClick={() => alignLayerToClipAtTime('adjustment', selectedLayer.id, playback.getTime())}
            style={toolBtnStyle}
          >
            <Scissors size={19} color="#34d399" />
            <span style={{ fontSize: 10, color: '#6ee7b7' }}>No clipe</span>
          </button>
          <button
            type="button"
            onClick={() => snapLayerEdgeToTime('adjustment', selectedLayer.id, playback.getTime())}
            style={toolBtnStyle}
          >
            <Diamond size={19} color="#00E5DF" />
            <span style={{ fontSize: 10, color: '#00E5DF' }}>Na linha</span>
          </button>
          <button
            type="button"
            data-testid="copy-layer-btn"
            onClick={() => copySelectedLayer()}
            style={toolBtnStyle}
          >
            <Copy size={19} color="#e5e7eb" />
            <span style={{ fontSize: 10, color: '#d1d5db' }}>Copiar</span>
          </button>
          {clipboardLayer && (
            <button
              type="button"
              data-testid="paste-layer-btn"
              onClick={() => pasteClipboardAt(playback.getTime())}
              style={toolBtnStyle}
            >
              <ClipboardPaste size={19} color="#00E5DF" />
              <span style={{ fontSize: 10, color: '#00E5DF', fontWeight: 700 }}>Colar</span>
            </button>
          )}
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
            <span style={{ fontSize: 10, color: '#d1d5db' }}>Batidas / Duck</span>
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
            data-testid="copy-layer-btn"
            onClick={() => copySelectedLayer()}
            style={toolBtnStyle}
          >
            <Copy size={19} color="#e5e7eb" />
            <span style={{ fontSize: 10, color: '#d1d5db' }}>Copiar</span>
          </button>
          {clipboardLayer && (
            <button
              type="button"
              data-testid="paste-layer-btn"
              onClick={() => pasteClipboardAt(playback.getTime())}
              style={toolBtnStyle}
            >
              <ClipboardPaste size={19} color="#00E5DF" />
              <span style={{ fontSize: 10, color: '#00E5DF', fontWeight: 700 }}>Colar</span>
            </button>
          )}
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
            onClick={() => addTextClipAt(playback.getTime())}
            style={toolBtnStyle}
          >
            <Layers size={19} color="#fbbf24" />
            <span style={{ fontSize: 10, color: '#fde68a' }}>+ Legenda</span>
          </button>
          <button
            type="button"
            onClick={() => alignLayerToClipAtTime('text', selectedLayer.id, playback.getTime())}
            style={toolBtnStyle}
          >
            <Scissors size={19} color="#34d399" />
            <span style={{ fontSize: 10, color: '#6ee7b7' }}>No clipe</span>
          </button>
          <button
            type="button"
            onClick={() => snapLayerEdgeToTime('text', selectedLayer.id, playback.getTime())}
            style={toolBtnStyle}
          >
            <Diamond size={19} color="#00E5DF" />
            <span style={{ fontSize: 10, color: '#00E5DF' }}>Na linha</span>
          </button>
          <button
            type="button"
            data-testid="copy-layer-btn"
            onClick={() => copySelectedLayer()}
            style={toolBtnStyle}
          >
            <Copy size={19} color="#e5e7eb" />
            <span style={{ fontSize: 10, color: '#d1d5db' }}>Copiar</span>
          </button>
          {clipboardLayer && (
            <button
              type="button"
              data-testid="paste-layer-btn"
              onClick={() => pasteClipboardAt(playback.getTime())}
              style={toolBtnStyle}
            >
              <ClipboardPaste size={19} color="#00E5DF" />
              <span style={{ fontSize: 10, color: '#00E5DF', fontWeight: 700 }}>Colar</span>
            </button>
          )}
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
        id: 'speed',
        label: selectedClip.speedRamp?.enabled ? 'Curva ⚡' : 'Velocidade',
        icon: Gauge,
        accent: selectedClip.speedRamp?.enabled ? '#00E5DF' : undefined,
        onClick: () => setActiveDrawer('speed', 'clip'),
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
        id: 'mask',
        label: 'Máscara',
        icon: Disc3,
        accent: selectedClip.mask?.type && selectedClip.mask.type !== 'none' ? '#f43f5e' : undefined,
        onClick: () => {
          playback.pause();
          setActiveDrawer('mask', 'clip');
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
        id: 'color-match',
        label: 'Match Cor',
        icon: Wand2,
        accent: '#00E5DF',
        onClick: () => setActiveDrawer('color-match', 'clip'),
      },
      {
        id: 'filters',
        label: 'Filtros',
        icon: Palette,
        onClick: () => setActiveDrawer('filters', 'clip'),
      },
      {
        id: 'to-overlay',
        label: 'Camada 2',
        icon: Layers,
        accent: '#38bdf8',
        onClick: () => {
          playback.pause();
          moveClipToOverlayLayer(selectedClip.id);
        },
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
        id: 'freeze',
        label: 'Congelar',
        icon: Snowflake,
        accent: '#38bdf8',
        onClick: async () => {
          playback.pause();
          const captured = await playback.captureRawFrameBlob();
          if (!captured) {
            showToast('Aguarde o quadro carregar para congelar');
            return;
          }
          await insertFreezeFrameAt(playback.getTime(), captured);
        },
      },
      {
        id: 'reverse',
        label: selectedClip.reversed ? 'Revertido' : 'Reverter',
        icon: Rewind,
        accent: selectedClip.reversed ? '#fbbf24' : undefined,
        onClick: () => {
          playback.pause();
          toggleClipReversed(selectedClip.id);
        },
      },
      ...(project.clips.length > 1
        ? [
            {
              id: 'move-left',
              label: 'Mover ◀',
              icon: ArrowLeft,
              onClick: () => {
                if (selectedClipIdx > 0) reorderClips(selectedClipIdx, selectedClipIdx - 1);
              },
            },
            {
              id: 'move-right',
              label: 'Mover ▶',
              icon: ArrowRight,
              onClick: () => {
                if (selectedClipIdx < project.clips.length - 1) {
                  reorderClips(selectedClipIdx, selectedClipIdx + 1);
                }
              },
            },
          ]
        : []),
      {
        id: 'volume',
        label: 'Volume',
        icon: Volume2,
        onClick: () => setActiveDrawer('volume', 'clip'),
      },
      {
        id: 'copy',
        label: 'Copiar',
        icon: Copy,
        onClick: () => copySelectedLayer(),
      },
      ...(clipboardLayer
        ? [
            {
              id: 'paste',
              label: 'Colar',
              icon: ClipboardPaste,
              accent: '#00E5DF',
              onClick: () => pasteClipboardAt(playback.getTime()),
            },
          ]
        : []),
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
        onClick: () => {
          playback.pause();
          const res = deleteSelectedClip();
          if (res) {
            playback.updateScene(res.updatedProject, useEditorStore.getState().mediaMap);
            playback.seek(res.junctionTime);
          }
        },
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
                data-testid={
                  tool.id === 'copy'
                    ? 'copy-layer-btn'
                    : tool.id === 'paste'
                      ? 'paste-layer-btn'
                      : `tool-${tool.id}`
                }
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

  // Root Mode (CapCut Main Bottom Bar)
  const rootTools = [
    ...(clipboardLayer
      ? [
          {
            id: 'paste',
            label: 'Colar',
            icon: ClipboardPaste,
            accent: '#00E5DF',
            onClick: () => pasteClipboardAt(playback.getTime()),
          },
        ]
      : []),
    {
      id: 'edit',
      label: 'Editar',
      icon: Scissors,
      onClick: () => {
        if (project.clips[0]) selectClip(project.clips[0].id);
      },
    },
    {
      id: 'overlay',
      label: 'Camadas',
      icon: Layers,
      onClick: () => setActiveDrawer('overlay'),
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
      id: 'filters',
      label: 'Filtros',
      icon: Palette,
      onClick: () => setActiveDrawer('filters', 'global'),
    },
    {
      id: 'adjust-layer',
      label: 'Ajustar',
      icon: SlidersHorizontal,
      onClick: () => {
        addAdjustmentLayerAt(playback.getTime(), 'none', true);
      },
    },
    {
      id: 'mask-global',
      label: 'Máscara',
      icon: Disc3,
      onClick: () => setActiveDrawer('mask', 'global'),
    },
    {
      id: 'canvas-bg',
      label: 'Fundo',
      icon: Palette,
      onClick: () => setActiveDrawer('canvas'),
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
      <div className="no-scrollbar" style={carouselStyle}>
        {rootTools.map((tool) => {
          const Icon = tool.icon;
          const accent = 'accent' in tool ? tool.accent : undefined;
          return (
            <button
              key={tool.id}
              type="button"
              data-testid={tool.id === 'paste' ? 'root-paste-btn' : `root-tool-${tool.id}`}
              onClick={tool.onClick}
              style={toolBtnStyle}
            >
              <Icon size={19} color={accent || '#ffffff'} />
              <span style={{ fontSize: 10, fontWeight: accent ? 700 : 500, color: accent || '#d1d5db' }}>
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
