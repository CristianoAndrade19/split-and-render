import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Layers, RotateCcw, Wand2, X } from 'lucide-react';
import { createDefaultAdjustments } from '../../constants/adjustments';
import {
  computeColorMatchAdjustments,
  sampleMediaFrameColorStats,
  type FrameColorStats,
} from '../../engine/math/colorMatch';
import type { PlaybackController } from '../../engine/playback/PlaybackController';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import type { ClipAdjustments, Project } from '../../types/editor';
import { CapCutSlider } from './CapCutSlider';

interface ColorMatchPanelProps {
  playback: PlaybackController;
}

interface CandidateRefClip {
  key: string;
  id: string;
  kind: 'video' | 'overlay';
  mediaId: string;
  name: string;
  trimStart: number;
  trimEnd: number;
  isDifferentMedia: boolean;
  thumb?: string;
}

export const ColorMatchPanel: React.FC<ColorMatchPanelProps> = ({ playback }) => {
  const project = useEditorStore(getActiveProjectFromStore);
  const mediaMap = useEditorStore((s) => s.mediaMap);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const selectedLayer = useEditorStore((s) => s.selectedLayer);
  const activeDrawer = useEditorStore((s) => s.activeDrawer);
  const adjustTarget = useEditorStore((s) => s.adjustTarget);

  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const updateAdjustments = useEditorStore((s) => s.updateAdjustments);
  const applyAdjustmentsToSameMedia = useEditorStore((s) => s.applyAdjustmentsToSameMedia);
  const commitHistorySnapshot = useEditorStore((s) => s.commitHistorySnapshot);
  const showToast = useEditorStore((s) => s.showToast);

  const [selectedRefKey, setSelectedRefKey] = useState<string | null>(null);
  const [refSampleTime, setRefSampleTime] = useState<number>(0);
  const [strength, setStrength] = useState<number>(100);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [targetSample, setTargetSample] = useState<{ stats: FrameColorStats; previewUrl: string } | null>(null);
  const [refSample, setRefSample] = useState<{ stats: FrameColorStats; previewUrl: string } | null>(null);
  const [computedAdj, setComputedAdj] = useState<ClipAdjustments | null>(null);

  const beforeSnapRef = useRef<Project | null>(null);
  const statsCacheRef = useRef<Map<string, { stats: FrameColorStats; previewUrl: string }>>(new Map());

  const targetInfo = useMemo(() => {
    if (!project || activeDrawer !== 'color-match') return null;
    if (adjustTarget === 'overlay' && selectedLayer?.kind === 'overlay') {
      const ov = (project.overlayClips || []).find((o) => o.id === selectedLayer.id);
      if (!ov) return null;
      const mid = Math.max(ov.trimStart, (ov.trimStart + ov.trimEnd) * 0.5);
      return {
        id: ov.id,
        kind: 'overlay' as const,
        mediaId: ov.mediaId,
        name: ov.name,
        sampleTime: mid,
        adjustments: ov.adjustments || createDefaultAdjustments(),
      };
    }
    if (selectedClipId) {
      const clip = project.clips.find((c) => c.id === selectedClipId);
      if (!clip || clip.isFreezeFrame) return null;
      const playT = playback.getTime();
      const inside =
        playT >= clip.timelineStart && playT <= clip.timelineStart + Math.max(0.1, clip.trimEnd - clip.trimStart);
      const local = inside
        ? clip.trimStart + (playT - clip.timelineStart) * (clip.speed || 1)
        : (clip.trimStart + clip.trimEnd) * 0.5;
      return {
        id: clip.id,
        kind: 'video' as const,
        mediaId: clip.mediaId,
        name: clip.name,
        sampleTime: Math.max(clip.trimStart, Math.min(clip.trimEnd, local)),
        adjustments: clip.adjustments,
      };
    }
    return null;
  }, [project, activeDrawer, adjustTarget, selectedLayer, selectedClipId, playback]);

  const candidates = useMemo<CandidateRefClip[]>(() => {
    if (!project || !targetInfo) return [];
    const list: CandidateRefClip[] = [];
    for (const c of project.clips) {
      if (targetInfo.kind === 'video' && c.id === targetInfo.id) continue;
      if (c.isFreezeFrame) continue;
      const asset = mediaMap[c.mediaId];
      if (!asset) continue;
      list.push({
        key: `video:${c.id}`,
        id: c.id,
        kind: 'video',
        mediaId: c.mediaId,
        name: c.name,
        trimStart: c.trimStart,
        trimEnd: c.trimEnd,
        isDifferentMedia: c.mediaId !== targetInfo.mediaId,
        thumb: asset.thumbnails?.[0],
      });
    }
    for (const ov of project.overlayClips || []) {
      if (targetInfo.kind === 'overlay' && ov.id === targetInfo.id) continue;
      const asset = mediaMap[ov.mediaId];
      if (!asset) continue;
      list.push({
        key: `overlay:${ov.id}`,
        id: ov.id,
        kind: 'overlay',
        mediaId: ov.mediaId,
        name: ov.name,
        trimStart: ov.trimStart,
        trimEnd: ov.trimEnd,
        isDifferentMedia: ov.mediaId !== targetInfo.mediaId,
        thumb: asset.thumbnails?.[0],
      });
    }
    list.sort((a, b) => Number(b.isDifferentMedia) - Number(a.isDifferentMedia));
    return list;
  }, [project, targetInfo, mediaMap]);

  // Capture undo baseline when opening Match Ajuste drawer
  useEffect(() => {
    if (activeDrawer === 'color-match' && project && !beforeSnapRef.current) {
      beforeSnapRef.current = structuredClone(project);
      setStrength(100);
      setErrorMsg(null);
    } else if (activeDrawer !== 'color-match') {
      beforeSnapRef.current = null;
      setSelectedRefKey(null);
      setComputedAdj(null);
      setTargetSample(null);
      setRefSample(null);
    }
  }, [activeDrawer, project]);

  // Auto-select first reference candidate when drawer opens or target changes
  useEffect(() => {
    if (activeDrawer !== 'color-match' || candidates.length === 0) return;
    const stillValid = candidates.some((c) => c.key === selectedRefKey);
    if (!stillValid) {
      const first = candidates[0];
      setSelectedRefKey(first.key);
      setRefSampleTime(Number(((first.trimStart + first.trimEnd) * 0.5).toFixed(2)));
    }
  }, [activeDrawer, candidates, selectedRefKey]);

  const activeCandidate = useMemo(
    () => candidates.find((c) => c.key === selectedRefKey) ?? null,
    [candidates, selectedRefKey],
  );

  // Sample target + reference frames and auto-apply shader-calibrated color match
  useEffect(() => {
    if (activeDrawer !== 'color-match' || !targetInfo || !activeCandidate) return;
    const targetAsset = mediaMap[targetInfo.mediaId];
    const refAsset = mediaMap[activeCandidate.mediaId];
    if (!targetAsset || !refAsset) return;

    let cancelled = false;
    const sampleCached = async (asset: typeof targetAsset, timeSec: number) => {
      const cacheKey = `${asset.id}:${timeSec.toFixed(2)}`;
      const cached = statsCacheRef.current.get(cacheKey);
      if (cached) return cached;
      const fresh = await sampleMediaFrameColorStats(asset, timeSec);
      if (fresh) statsCacheRef.current.set(cacheKey, fresh);
      return fresh;
    };

    setLoading(true);
    setErrorMsg(null);
    void (async () => {
      try {
        const [tRes, rRes] = await Promise.all([
          sampleCached(targetAsset, targetInfo.sampleTime),
          sampleCached(refAsset, refSampleTime),
        ]);
        if (cancelled) return;
        if (!tRes || !rRes) {
          setErrorMsg('Não foi possível ler os quadros dos dois vídeos.');
          setLoading(false);
          return;
        }
        setTargetSample(tRes);
        setRefSample(rRes);
        const matched = computeColorMatchAdjustments(tRes.stats, rRes.stats, strength / 100);
        setComputedAdj(matched);
        updateAdjustments(() => matched, false);
        setLoading(false);
      } catch {
        if (!cancelled) {
          setErrorMsg('Erro ao analisar cores deste clipe.');
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    activeDrawer,
    targetInfo?.id,
    targetInfo?.mediaId,
    targetInfo?.sampleTime,
    activeCandidate?.key,
    activeCandidate?.mediaId,
    refSampleTime,
    mediaMap,
  ]);

  // Re-scale computed color match live when user adjusts Strength slider
  const handleStrengthChange = (pct: number) => {
    setStrength(pct);
    if (!targetSample || !refSample) return;
    const next = computeColorMatchAdjustments(targetSample.stats, refSample.stats, pct / 100);
    setComputedAdj(next);
    updateAdjustments(() => next, false);
  };

  if (!project || activeDrawer !== 'color-match' || !targetInfo) return null;

  const handleCancel = () => {
    if (beforeSnapRef.current) {
      const snap = beforeSnapRef.current;
      const restoredTarget =
        targetInfo.kind === 'overlay'
          ? snap.overlayClips.find((o) => o.id === targetInfo.id)?.adjustments ||
            createDefaultAdjustments()
          : snap.clips.find((c) => c.id === targetInfo.id)?.adjustments ||
            createDefaultAdjustments();
      updateAdjustments(() => restoredTarget, false);
      beforeSnapRef.current = null;
    }
    setActiveDrawer(null);
  };

  const handleConfirm = () => {
    if (beforeSnapRef.current) {
      commitHistorySnapshot(beforeSnapRef.current);
      beforeSnapRef.current = null;
    }
    setActiveDrawer(null);
    showToast('Match Ajuste aplicado!');
  };

  const handleApplySameMedia = () => {
    if (!computedAdj) return;
    beforeSnapRef.current = null;
    applyAdjustmentsToSameMedia(targetInfo.mediaId, computedAdj);
    setActiveDrawer(null);
  };

  return (
    <div
      data-testid="color-match-panel"
      className="no-scrollbar"
      style={{
        background: '#121215',
        borderTop: '1px solid rgba(255,255,255,0.08)',
        padding: '8px 12px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        maxHeight: 280,
        overflowY: 'auto',
        flexShrink: 0,
      }}
    >
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Wand2 size={15} color="#00E5DF" />
          <span style={{ fontSize: 13, fontWeight: 700 }}>Match Ajuste</span>
          <span
            style={{
              fontSize: 10,
              color: '#9ca3af',
              background: '#1c1c22',
              borderRadius: 999,
              padding: '2px 7px',
            }}
          >
            Alvo: {targetInfo.name}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            data-testid="color-match-cancel-btn"
            className="cc-icon-btn"
            onClick={handleCancel}
            aria-label="Cancelar match ajuste"
          >
            <X size={18} color="#9ca3af" />
          </button>
          <button
            type="button"
            data-testid="color-match-confirm-btn"
            className="cc-icon-btn"
            onClick={handleConfirm}
            aria-label="Concluir match ajuste"
          >
            <Check size={20} color="#00E5DF" strokeWidth={2.7} />
          </button>
        </div>
      </div>

      {candidates.length === 0 ? (
        <div style={{ fontSize: 11, color: '#9ca3af', textAlign: 'center', padding: '12px 4px' }}>
          Adicione pelo menos 2 clipes ou outro vídeo na timeline para copiar a cor e iluminação de
          referência.
        </div>
      ) : (
        <>
          {/* Reference Clip Selector */}
          <div>
            <div style={{ fontSize: 10, color: '#9ca3af', fontWeight: 600, marginBottom: 4 }}>
              Vídeo / Clipe de Referência (copiar aparência deste celular):
            </div>
            <div className="no-scrollbar" style={{ display: 'flex', gap: 6, overflowX: 'auto' }}>
              {candidates.map((cand, idx) => {
                const active = cand.key === selectedRefKey;
                return (
                  <button
                    key={cand.key}
                    type="button"
                    data-testid={`cm-ref-chip-${idx}`}
                    onClick={() => {
                      setSelectedRefKey(cand.key);
                      setRefSampleTime(
                        Number(((cand.trimStart + cand.trimEnd) * 0.5).toFixed(2)),
                      );
                    }}
                    style={{
                      flexShrink: 0,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '4px 8px',
                      borderRadius: 9,
                      background: active ? 'rgba(0, 229, 223, 0.16)' : '#1a1a20',
                      border: active
                        ? '1px solid #00E5DF'
                        : '1px solid rgba(255,255,255,0.08)',
                      color: active ? '#00E5DF' : '#e5e7eb',
                      cursor: 'pointer',
                    }}
                  >
                    {cand.thumb && (
                      <img
                        src={cand.thumb}
                        alt=""
                        style={{ width: 22, height: 22, borderRadius: 4, objectFit: 'cover' }}
                      />
                    )}
                    <div style={{ textAlign: 'left' }}>
                      <div style={{ fontSize: 10.5, fontWeight: 700, lineHeight: 1.1 }}>
                        {cand.name}
                      </div>
                      <div style={{ fontSize: 9, color: cand.isDifferentMedia ? '#34d399' : '#9ca3af' }}>
                        {cand.isDifferentMedia ? 'Outro vídeo' : `${cand.trimStart.toFixed(1)}s`}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Mini Previews + Reference Time Scrubber */}
          {activeCandidate && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                {refSample?.previewUrl && (
                  <img
                    src={refSample.previewUrl}
                    alt="Referência"
                    title="Quadro de referência"
                    style={{
                      width: 38,
                      height: 38,
                      borderRadius: 6,
                      objectFit: 'cover',
                      border: '1.5px solid #00E5DF',
                    }}
                  />
                )}
                <span style={{ fontSize: 11, color: '#9ca3af' }}>→</span>
                {targetSample?.previewUrl && (
                  <img
                    src={targetSample.previewUrl}
                    alt="Alvo"
                    title="Clipe alvo"
                    style={{
                      width: 38,
                      height: 38,
                      borderRadius: 6,
                      objectFit: 'cover',
                      border: '1px solid rgba(255,255,255,0.2)',
                    }}
                  />
                )}
              </div>

              <div style={{ flex: 1, minWidth: 0 }}>
                <div
                  className="tabular-nums"
                  style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: '#9ca3af' }}
                >
                  <span>Quadro da referência</span>
                  <span style={{ color: '#00E5DF', fontWeight: 700 }}>{refSampleTime.toFixed(2)}s</span>
                </div>
                <input
                  type="range"
                  data-testid="cm-ref-scrubber"
                  min={activeCandidate.trimStart}
                  max={Math.max(activeCandidate.trimStart + 0.1, activeCandidate.trimEnd)}
                  step={0.05}
                  value={refSampleTime}
                  onChange={(e) => setRefSampleTime(Number(e.target.value))}
                  style={{ width: '100%', accentColor: '#00E5DF' }}
                />
              </div>
            </div>
          )}

          {/* Strength Slider */}
          <CapCutSlider
            label="Intensidade do Match (%)"
            testId="cm-strength-slider"
            value={strength}
            min={0}
            max={100}
            step={2}
            defaultValue={100}
            onChange={handleStrengthChange}
          />

          {/* Computed Diff Summary & Actions */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
            <div className="tabular-nums" style={{ fontSize: 9.5, color: '#9ca3af', display: 'flex', gap: 6 }}>
              {loading ? (
                <span style={{ color: '#00E5DF' }}>Analisando quadro...</span>
              ) : errorMsg ? (
                <span style={{ color: '#ff453a' }}>{errorMsg}</span>
              ) : computedAdj ? (
                <>
                  <span>Exp {computedAdj.exposure > 0 ? `+${computedAdj.exposure}` : computedAdj.exposure}</span>
                  <span>Contr {computedAdj.contrast > 0 ? `+${computedAdj.contrast}` : computedAdj.contrast}</span>
                  <span>Temp {computedAdj.temp > 0 ? `+${computedAdj.temp}` : computedAdj.temp}</span>
                  <span>Matiz {computedAdj.tint > 0 ? `+${computedAdj.tint}` : computedAdj.tint}</span>
                  <span>Sat {computedAdj.saturation > 0 ? `+${computedAdj.saturation}` : computedAdj.saturation}</span>
                </>
              ) : null}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                onClick={() => handleStrengthChange(0)}
                style={{
                  background: '#1c1c22',
                  border: '1px solid rgba(255,255,255,0.1)',
                  color: '#d1d5db',
                  borderRadius: 7,
                  padding: '4px 8px',
                  fontSize: 10,
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  cursor: 'pointer',
                }}
              >
                <RotateCcw size={11} />
                <span>Zerar</span>
              </button>
              <button
                type="button"
                data-testid="color-match-apply-same-media-btn"
                disabled={!computedAdj}
                onClick={handleApplySameMedia}
                style={{
                  background: 'rgba(0, 229, 223, 0.16)',
                  border: '1px solid #00E5DF',
                  color: '#00E5DF',
                  borderRadius: 7,
                  padding: '4px 9px',
                  fontSize: 10.5,
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  cursor: computedAdj ? 'pointer' : 'not-allowed',
                  opacity: computedAdj ? 1 : 0.5,
                }}
              >
                <Layers size={11} />
                <span>Aplicar a todos deste vídeo</span>
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
