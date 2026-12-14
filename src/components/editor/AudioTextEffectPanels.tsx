import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowDownToLine,
  Check,
  ChevronLeft,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Diamond,
  Disc3,
  Loader2,
  Music,
  Plus,
  Scissors,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Type,
  Upload,
  Volume1,
} from 'lucide-react';
import type { BeatSensitivity } from '../../engine/audio/beatDetector';
import {
  createDefaultAudioDucking,
  evaluateVolumeKeyframes,
  findClipsAffectedByAdjustmentLayer,
  getAudioClipDuration,
} from '../../engine/math/timelineOps';
import type { PlaybackController } from '../../engine/playback/PlaybackController';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import type { EffectPresetId, TextStylePreset } from '../../types/editor';
import { CapCutSlider } from './CapCutSlider';
import { useProjectHistoryGesture } from '../../hooks/useProjectHistoryGesture';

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
  const isDetectingBeats = useEditorStore((s) => s.isDetectingBeats);

  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const addAudioFilesToActiveProject = useEditorStore((s) => s.addAudioFilesToActiveProject);
  const updateAudioClip = useEditorStore((s) => s.updateAudioClip);
  const splitSelectedAudioAtTime = useEditorStore((s) => s.splitSelectedAudioAtTime);
  const deleteAudioClip = useEditorStore((s) => s.deleteAudioClip);
  const detectBeatsForAudioClip = useEditorStore((s) => s.detectBeatsForAudioClip);
  const toggleManualBeatAt = useEditorStore((s) => s.toggleManualBeatAt);
  const clearAudioBeats = useEditorStore((s) => s.clearAudioBeats);
  const splitVideoOnAudioBeats = useEditorStore((s) => s.splitVideoOnAudioBeats);
  const updateAudioDucking = useEditorStore((s) => s.updateAudioDucking);
  const upsertAudioVolumeKeyframe = useEditorStore((s) => s.upsertAudioVolumeKeyframe);
  const deleteAudioVolumeKeyframe = useEditorStore((s) => s.deleteAudioVolumeKeyframe);

  const addAdjustmentLayerAt = useEditorStore((s) => s.addAdjustmentLayerAt);
  const updateAdjustmentClip = useEditorStore((s) => s.updateAdjustmentClip);
  const deleteAdjustmentClip = useEditorStore((s) => s.deleteAdjustmentClip);
  const bakeAdjustmentLayerToClips = useEditorStore((s) => s.bakeAdjustmentLayerToClips);
  const toggleAdjustmentLayerIgnoreBaked = useEditorStore(
    (s) => s.toggleAdjustmentLayerIgnoreBaked,
  );
  const selectLayer = useEditorStore((s) => s.selectLayer);
  const alignLayerToClipAtTime = useEditorStore((s) => s.alignLayerToClipAtTime);
  const snapLayerEdgeToTime = useEditorStore((s) => s.snapLayerEdgeToTime);
  const clipboardLayer = useEditorStore((s) => s.clipboardLayer);
  const copySelectedLayer = useEditorStore((s) => s.copySelectedLayer);
  const pasteClipboardAt = useEditorStore((s) => s.pasteClipboardAt);

  const addTextClipAt = useEditorStore((s) => s.addTextClipAt);
  const updateTextClip = useEditorStore((s) => s.updateTextClip);
  const deleteTextClip = useEditorStore((s) => s.deleteTextClip);

  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const volumeTimeRef = useRef<number | null>(null);
  const [audioTab, setAudioTab] = useState<'general' | 'beats' | 'ducking'>('general');
  const [beatSens, setBeatSens] = useState<BeatSensitivity>('medium');
  const history = useProjectHistoryGesture(`${project?.id}:${activeDrawer}:${selectedLayer?.id}:${audioTab}`);
  const [playheadSec, setPlayheadSec] = useState(playback.getTime());
  const [duckingPending, setDuckingPending] = useState(false);
  useEffect(() => playback.subscribeAudioPreparation(setDuckingPending), [playback]);
  const activeAudio = selectedLayer?.kind === 'audio'
    ? project?.audioClips?.find((clip) => clip.id === selectedLayer.id) ?? null : null;
  const visibleBeats = useMemo(() => activeAudio && audioTab === 'beats'
    ? (activeAudio.beats || []).filter((beat) => beat >= activeAudio.trimStart && beat <= activeAudio.trimEnd)
      .map((beat) => activeAudio.timelineStart + beat - activeAudio.trimStart).sort((a, b) => a - b)
    : [], [activeAudio?.beats, activeAudio?.trimStart, activeAudio?.trimEnd, activeAudio?.timelineStart, audioTab]);
  useEffect(() => {
    if (activeDrawer !== 'audio' || audioTab === 'general') return;
    setPlayheadSec(playback.getTime());
    let lastUpdate = 0;
    return playback.subscribe((time, playing) => {
      const now = performance.now();
      if (!playing || now - lastUpdate >= 100) {
        lastUpdate = now;
        setPlayheadSec(time);
      }
    });
  }, [activeDrawer, audioTab, playback]);

  if (!project) return null;

  // ---- AUDIO DRAWER ----
  if (activeDrawer === 'audio') {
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
            {/* Audio Sub-tabs: Geral | Batidas | Ducking & Vol */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6 }}>
              <button
                type="button"
                onClick={() => setAudioTab('general')}
                style={audioSubTabStyle(audioTab === 'general', '#10b981')}
              >
                Geral
              </button>
              <button
                type="button"
                onClick={() => setAudioTab('beats')}
                style={audioSubTabStyle(audioTab === 'beats', '#facc15')}
              >
                <Activity size={11} /> Batidas
              </button>
              <button
                type="button"
                onClick={() => setAudioTab('ducking')}
                style={audioSubTabStyle(audioTab === 'ducking', '#00E5DF')}
              >
                <Volume1 size={11} /> Ducking
              </button>
            </div>

            {audioTab === 'general' && (() => {
              const audioDur = getAudioClipDuration(activeAudio);
              const maxFadeSec = Number(Math.min(8, Math.max(4, Math.ceil(audioDur))).toFixed(1));
              const handleAudioCommitStart = history.begin;
              const handleAudioCommitEnd = history.finish;
              return (
                <>
                  <CapCutSlider
                    testId="audio-volume-slider"
                    label="Volume da faixa (%)"
                    value={activeAudio.muted ? 0 : Math.round(activeAudio.volume * 100)}
                    min={0}
                    max={200}
                    step={5}
                    defaultValue={100}
                    onCommitStart={handleAudioCommitStart}
                    onCommitEnd={handleAudioCommitEnd}
                    onChange={(v) =>
                      updateAudioClip(activeAudio.id, { volume: v / 100, muted: v === 0 })
                    }
                  />
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                    <CapCutSlider
                      testId="audio-fadein-slider"
                      label="Fade In (s)"
                      value={Number(activeAudio.fadeIn.toFixed(1))}
                      min={0}
                      max={maxFadeSec}
                      step={0.1}
                      defaultValue={0}
                      onCommitStart={handleAudioCommitStart}
                      onCommitEnd={handleAudioCommitEnd}
                      onChange={(v) => updateAudioClip(activeAudio.id, { fadeIn: v })}
                    />
                    <CapCutSlider
                      testId="audio-fadeout-slider"
                      label="Fade Out (s)"
                      value={Number(activeAudio.fadeOut.toFixed(1))}
                      min={0}
                      max={maxFadeSec}
                      step={0.1}
                      defaultValue={0}
                      onCommitStart={handleAudioCommitStart}
                      onCommitEnd={handleAudioCommitEnd}
                      onChange={(v) => updateAudioClip(activeAudio.id, { fadeOut: v })}
                    />
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      data-testid="audio-mute-btn"
                      onClick={() =>
                        updateAudioClip(
                          activeAudio.id,
                          {
                            muted: !activeAudio.muted,
                            volume:
                              activeAudio.muted && activeAudio.volume <= 0.01
                                ? 1
                                : activeAudio.volume,
                          },
                          true,
                        )
                      }
                      style={{
                        ...subBtnStyle,
                        flex: '0 0 auto',
                        color: activeAudio.muted ? '#fbbf24' : '#d1d5db',
                        borderColor: activeAudio.muted
                          ? 'rgba(251, 191, 36, 0.5)'
                          : 'rgba(255,255,255,0.1)',
                      }}
                    >
                      {activeAudio.muted ? 'Ativar som' : 'Mudo'}
                    </button>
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
                      <Trash2 size={13} /> Excluir
                    </button>
                  </div>
                </>
              );
            })()}

            {audioTab === 'beats' && (() => {
              const nowT = playheadSec;
              const prevBeat = [...visibleBeats].reverse().find((t) => t < nowT - 0.04);
              const nextBeat = visibleBeats.find((t) => t > nowT + 0.04);

              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <div style={{ display: 'flex', gap: 4 }}>
                      {(['low', 'medium', 'high'] as BeatSensitivity[]).map((s) => (
                        <button
                          key={s}
                          type="button"
                          onClick={() => setBeatSens(s)}
                          style={{
                            padding: '4px 8px',
                            borderRadius: 6,
                            fontSize: 10,
                            fontWeight: 700,
                            background: beatSens === s ? 'rgba(250, 204, 21, 0.2)' : '#1b1b22',
                            border:
                              beatSens === s
                                ? '1px solid #facc15'
                                : '1px solid rgba(255,255,255,0.08)',
                            color: beatSens === s ? '#fde047' : '#9ca3af',
                            cursor: 'pointer',
                          }}
                        >
                          {s === 'low' ? 'Baixa' : s === 'medium' ? 'Média' : 'Alta'}
                        </button>
                      ))}
                    </div>
                    <span className="tabular-nums" style={{ fontSize: 11, color: '#facc15', fontWeight: 700 }}>
                      {visibleBeats.length} batidas{activeAudio.bpm ? ` · ${activeAudio.bpm} BPM` : ''}
                    </span>
                  </div>

                  <button
                    type="button"
                    data-testid="detect-beats-btn"
                    disabled={isDetectingBeats}
                    onClick={() => {
                      playback.pause();
                      void detectBeatsForAudioClip(activeAudio.id, beatSens);
                    }}
                    style={{
                      width: '100%',
                      padding: '8px 10px',
                      borderRadius: 9,
                      background: 'rgba(250, 204, 21, 0.16)',
                      border: '1px solid rgba(250, 204, 21, 0.6)',
                      color: '#fde047',
                      fontSize: 12,
                      fontWeight: 700,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 6,
                      cursor: isDetectingBeats ? 'wait' : 'pointer',
                    }}
                  >
                    {isDetectingBeats ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <Activity size={14} />
                    )}
                    <span>
                      {isDetectingBeats ? 'Analisando batidas...' : 'Detectar Batidas Automático'}
                    </span>
                  </button>

                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      onClick={() => prevBeat !== undefined && playback.seek(prevBeat)}
                      disabled={prevBeat === undefined}
                      style={{ ...subBtnStyle, flex: '0 0 auto', padding: '7px 10px', opacity: prevBeat === undefined ? 0.4 : 1 }}
                      title="Ir para batida anterior"
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleManualBeatAt(activeAudio.id, playback.getTime())}
                      style={subBtnStyle}
                    >
                      + / - Batida aqui
                    </button>
                    <button
                      type="button"
                      onClick={() => nextBeat !== undefined && playback.seek(nextBeat)}
                      disabled={nextBeat === undefined}
                      style={{ ...subBtnStyle, flex: '0 0 auto', padding: '7px 10px', opacity: nextBeat === undefined ? 0.4 : 1 }}
                      title="Ir para próxima batida"
                    >
                      <ChevronRight size={14} />
                    </button>
                    {visibleBeats.length > 0 && (
                      <button
                        type="button"
                        onClick={() => clearAudioBeats(activeAudio.id)}
                        style={{ ...subBtnStyle, flex: '0 0 auto', padding: '7px 10px', color: '#9ca3af' }}
                      >
                        Limpar
                      </button>
                    )}
                  </div>

                  {visibleBeats.length > 0 && (
                    <button
                      type="button"
                      data-testid="split-on-beats-btn"
                      onClick={() => splitVideoOnAudioBeats(activeAudio.id)}
                      style={{
                        width: '100%',
                        padding: '8px 10px',
                        borderRadius: 9,
                        background: '#00E5DF',
                        border: 'none',
                        color: '#000000',
                        fontSize: 12,
                        fontWeight: 800,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 6,
                        cursor: 'pointer',
                      }}
                    >
                      <Scissors size={14} /> Dividir vídeo nas batidas ({visibleBeats.length})
                    </button>
                  )}
                </div>
              );
            })()}

            {audioTab === 'ducking' && (() => {
              const duck = activeAudio.ducking || createDefaultAudioDucking();
              const dur = getAudioClipDuration(activeAudio);
              const localT = Math.max(0, Math.min(dur, playheadSec - activeAudio.timelineStart));
              const curVol = evaluateVolumeKeyframes(
                activeAudio.volume,
                activeAudio.volumeKeyframes,
                localT,
              );
              const nearKf = (activeAudio.volumeKeyframes || []).find(
                (k) => Math.abs(k.time - localT) < 0.1,
              );

              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {/* Auto-Ducking Toggle */}
                  <button
                    type="button"
                    data-testid="toggle-ducking-btn"
                    onClick={() =>
                      updateAudioDucking(activeAudio.id, { enabled: !duck.enabled }, true)
                    }
                    style={{
                      width: '100%',
                      padding: '8px 10px',
                      borderRadius: 9,
                      background: duck.enabled ? 'rgba(0, 229, 223, 0.18)' : '#1c1c22',
                      border: duck.enabled
                        ? '1.5px solid #00E5DF'
                        : '1px solid rgba(255,255,255,0.1)',
                      color: duck.enabled ? '#00E5DF' : '#d1d5db',
                      fontSize: 12,
                      fontWeight: 700,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      cursor: 'pointer',
                    }}
                  >
                    <span>Auto-Ducking (baixar música na fala)</span>
                    <span style={{ fontSize: 10, fontWeight: 800 }}>
                      {duck.enabled ? 'ATIVO' : 'DESLIGADO'}
                    </span>
                  </button>

                  {duck.enabled && (
                    <>
                      {duckingPending && (
                        <div role="status" style={{ fontSize: 11, color: '#a1a1aa' }}>
                          {playback.getIsPlaying() ? 'Pause para concluir a análise de fala.' : 'Analisando fala…'}
                        </div>
                      )}
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                        <CapCutSlider
                          label="Redução (%)"
                          value={Math.round(duck.reductionPct)}
                          min={10}
                          max={95}
                          step={5}
                          defaultValue={70}
                          onCommitStart={history.begin}
                          onCommitEnd={history.finish}
                          onChange={(v) => updateAudioDucking(activeAudio.id, { reductionPct: v })}
                        />
                        <CapCutSlider
                          label="Sensib. fala"
                          value={Math.round(duck.threshold * 100)}
                          min={2}
                          max={35}
                          step={1}
                          defaultValue={8}
                          onCommitStart={history.begin}
                          onCommitEnd={history.finish}
                          onChange={(v) =>
                            updateAudioDucking(activeAudio.id, { threshold: v / 100 })
                          }
                        />
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                        <CapCutSlider
                          label="Ataque (s)"
                          value={Number(duck.attackSec.toFixed(2))}
                          min={0.05}
                          max={0.8}
                          step={0.05}
                          defaultValue={0.15}
                          onCommitStart={history.begin}
                          onCommitEnd={history.finish}
                          onChange={(v) => updateAudioDucking(activeAudio.id, { attackSec: v })}
                        />
                        <CapCutSlider
                          label="Retorno (s)"
                          value={Number(duck.releaseSec.toFixed(2))}
                          min={0.1}
                          max={1.5}
                          step={0.05}
                          defaultValue={0.45}
                          onCommitStart={history.begin}
                          onCommitEnd={history.finish}
                          onChange={(v) => updateAudioDucking(activeAudio.id, { releaseSec: v })}
                        />
                      </div>
                    </>
                  )}

                  {/* Manual Volume Keyframes */}
                  <div
                    style={{
                      borderTop: '1px solid rgba(255,255,255,0.08)',
                      paddingTop: 7,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <span style={{ fontSize: 11, color: '#9ca3af', fontWeight: 600 }}>
                        Keyframes de Volume ({localT.toFixed(1)}s)
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          const at = Math.max(0, Math.min(dur, playback.getTime() - activeAudio.timelineStart));
                          const currentPoint = (activeAudio.volumeKeyframes || []).find((k) => Math.abs(k.time - at) < 0.1);
                          if (currentPoint) {
                            deleteAudioVolumeKeyframe(activeAudio.id, currentPoint.id);
                          } else {
                            upsertAudioVolumeKeyframe(activeAudio.id, at, evaluateVolumeKeyframes(activeAudio.volume, activeAudio.volumeKeyframes, at));
                          }
                        }}
                        style={{
                          padding: '4px 9px',
                          borderRadius: 999,
                          background: nearKf ? 'rgba(255,69,58,0.18)' : 'rgba(0,229,223,0.18)',
                          border: nearKf ? '1px solid #ff453a' : '1px solid #00E5DF',
                          color: nearKf ? '#ff6961' : '#00E5DF',
                          fontSize: 10,
                          fontWeight: 700,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          cursor: 'pointer',
                        }}
                      >
                        <Diamond size={10} />
                        {nearKf ? 'Remover ponto' : 'Marcar volume aqui'}
                      </button>
                    </div>
                    <CapCutSlider
                      label="Volume neste ponto (%)"
                      value={Math.round(curVol * 100)}
                      min={0}
                      max={200}
                      step={5}
                      defaultValue={100}
                      onCommitStart={() => {
                        playback.pause();
                        volumeTimeRef.current = Math.max(0, Math.min(dur, playback.getTime() - activeAudio.timelineStart));
                        history.begin();
                      }}
                      onCommitEnd={() => {
                        history.finish();
                        volumeTimeRef.current = null;
                      }}
                      onChange={(v) => upsertAudioVolumeKeyframe(activeAudio.id, volumeTimeRef.current ?? localT, v / 100, false)}
                    />
                  </div>
                </div>
              );
            })()}
          </div>
        )}
      </div>
    );
  }

  // ---- EFFECTS / ADJUSTMENT LAYER DRAWER ----
  if (activeDrawer === 'effects') {
    const adjList = project.adjustmentClips || [];
    const activeLayer =
      selectedLayer?.kind === 'adjustment'
        ? adjList.find((a) => a.id === selectedLayer.id) ?? null
        : null;

    return (
      <div data-testid="effects-panel" style={drawerStyle}>
        <div style={headerStyle}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Sparkles size={15} color="#a855f7" />
            <span style={{ fontSize: 13, fontWeight: 700 }}>
              Efeitos & Ajustes ({adjList.length})
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {clipboardLayer?.kind === 'adjustment' && (
              <button
                type="button"
                data-testid="drawer-paste-adj-btn"
                onClick={() => pasteClipboardAt(playback.getTime())}
                style={{
                  background: 'rgba(0, 229, 223, 0.18)',
                  border: '1px solid #00E5DF',
                  borderRadius: 999,
                  padding: '4px 10px',
                  color: '#00E5DF',
                  fontSize: 11,
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  cursor: 'pointer',
                }}
              >
                <ClipboardPaste size={12} /> Colar
              </button>
            )}
            <button
              type="button"
              data-testid="new-adj-layer-btn"
              onClick={() => addAdjustmentLayerAt(playback.getTime(), 'cinema-glow', false)}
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

        {adjList.length > 1 && (
          <div className="no-scrollbar" style={{ display: 'flex', gap: 6, overflowX: 'auto' }}>
            {adjList.map((layer, idx) => {
              const sel = activeLayer?.id === layer.id;
              return (
                <button
                  key={layer.id}
                  type="button"
                  onClick={() => selectLayer({ kind: 'adjustment', id: layer.id })}
                  style={{
                    flexShrink: 0,
                    padding: '4px 9px',
                    borderRadius: 999,
                    background: sel ? 'rgba(168, 85, 247, 0.26)' : '#191920',
                    border: sel ? '1px solid #a855f7' : '1px solid rgba(255,255,255,0.08)',
                    color: sel ? '#f3e8ff' : '#9ca3af',
                    fontSize: 10,
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  #{idx + 1} · {layer.name}
                </button>
              );
            })}
          </div>
        )}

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

        {activeLayer && (() => {
          const affectedClipCount = findClipsAffectedByAdjustmentLayer(
            project.clips,
            activeLayer,
          ).length;
          const ignoreBaked = Boolean(activeLayer.ignoreBakedClips);
          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  data-testid="align-adj-clip-btn"
                  onClick={() =>
                    alignLayerToClipAtTime('adjustment', activeLayer.id, playback.getTime())
                  }
                  style={{
                    ...subBtnStyle,
                    background: 'rgba(0, 229, 223, 0.14)',
                    borderColor: 'rgba(0, 229, 223, 0.4)',
                    color: '#00E5DF',
                  }}
                >
                  Alinhar ao clipe
                </button>
                <button
                  type="button"
                  data-testid="align-adj-playhead-btn"
                  onClick={() =>
                    snapLayerEdgeToTime('adjustment', activeLayer.id, playback.getTime())
                  }
                  style={subBtnStyle}
                >
                  Encaixar na linha
                </button>
                <button
                  type="button"
                  data-testid="effects-bake-layer-btn"
                  onClick={() => bakeAdjustmentLayerToClips(activeLayer.id)}
                  style={{
                    ...subBtnStyle,
                    background:
                      affectedClipCount > 0 ? 'rgba(168, 85, 247, 0.22)' : '#1c1c21',
                    borderColor:
                      affectedClipCount > 0
                        ? 'rgba(168, 85, 247, 0.65)'
                        : 'rgba(255,255,255,0.12)',
                    color: affectedClipCount > 0 ? '#e9d5ff' : '#9ca3af',
                  }}
                  title="Incorporar efeito e ajustes desta camada diretamente nos clipes afetados"
                >
                  <ArrowDownToLine size={13} /> Incorporar ({affectedClipCount})
                </button>
                <button
                  type="button"
                  data-testid="effects-ignore-baked-btn"
                  aria-pressed={ignoreBaked}
                  onClick={() => toggleAdjustmentLayerIgnoreBaked(activeLayer.id)}
                  style={{
                    ...subBtnStyle,
                    background: ignoreBaked ? 'rgba(250, 204, 21, 0.2)' : '#1c1c21',
                    borderColor: ignoreBaked
                      ? 'rgba(250, 204, 21, 0.7)'
                      : 'rgba(255,255,255,0.12)',
                    color: ignoreBaked ? '#fef08a' : '#9ca3af',
                  }}
                  title="Não afetar clipes que já possuem efeitos incorporados"
                >
                  <ShieldCheck size={13} color={ignoreBaked ? '#fde047' : '#9ca3af'} />
                  Ignorar incorporados
                </button>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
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
                  <SlidersHorizontal size={13} /> Ajustar Cor
                </button>
                <button
                  type="button"
                  onClick={() => setActiveDrawer('mask', 'layer')}
                  style={{
                    ...subBtnStyle,
                    background: 'rgba(244, 63, 94, 0.14)',
                    borderColor: 'rgba(244, 63, 94, 0.45)',
                    color: '#fda4af',
                  }}
                >
                  <Disc3 size={13} /> Máscara
                </button>
                <button
                  type="button"
                  data-testid="drawer-copy-adj-btn"
                  onClick={() => copySelectedLayer()}
                  style={{ ...subBtnStyle, flex: '0 0 auto' }}
                  title="Copiar camada de efeito/ajuste"
                >
                  <Copy size={13} /> Copiar
                </button>
                <button
                  type="button"
                  onClick={() => deleteAdjustmentClip(activeLayer.id)}
                  style={{ ...subBtnStyle, flex: '0 0 auto', color: '#ff453a', borderColor: 'rgba(255,69,58,0.35)' }}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          );
        })()}
      </div>
    );
  }

  // ---- TEXT / SUBTITLES DRAWER ----
  if (activeDrawer === 'text') {
    const textList = project.textClips || [];
    const activeText =
      selectedLayer?.kind === 'text'
        ? textList.find((t) => t.id === selectedLayer.id) ?? null
        : null;

    return (
      <div data-testid="text-panel" style={drawerStyle} onPointerDownCapture={(e) => {
        if (e.target instanceof Element && e.target.closest('input')) return;
        // Native blur must finish typing before a slider can capture its baseline.
        const focused = document.activeElement;
        if (focused instanceof HTMLInputElement && e.currentTarget.contains(focused)) focused.blur();
        history.finish();
      }}>
        <div style={headerStyle}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Type size={15} color="#f59e0b" />
            <span style={{ fontSize: 13, fontWeight: 700 }}>
              Legendas & Texto ({textList.length})
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {clipboardLayer?.kind === 'text' && (
              <button
                type="button"
                data-testid="drawer-paste-text-btn"
                onClick={() => pasteClipboardAt(playback.getTime())}
                style={{
                  background: 'rgba(0, 229, 223, 0.18)',
                  border: '1px solid #00E5DF',
                  borderRadius: 999,
                  padding: '4px 10px',
                  color: '#00E5DF',
                  fontSize: 11,
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  cursor: 'pointer',
                }}
              >
                <ClipboardPaste size={12} /> Colar
              </button>
            )}
            <button
              type="button"
              data-testid="new-text-layer-btn"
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

        {textList.length > 1 && (
          <div className="no-scrollbar" style={{ display: 'flex', gap: 6, overflowX: 'auto' }}>
            {textList.map((txt, idx) => {
              const sel = activeText?.id === txt.id;
              return (
                <button
                  key={txt.id}
                  type="button"
                  onClick={() => selectLayer({ kind: 'text', id: txt.id })}
                  style={{
                    flexShrink: 0,
                    maxWidth: 130,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    padding: '4px 9px',
                    borderRadius: 999,
                    background: sel ? 'rgba(245, 158, 11, 0.24)' : '#191920',
                    border: sel ? '1px solid #f59e0b' : '1px solid rgba(255,255,255,0.08)',
                    color: sel ? '#fde68a' : '#9ca3af',
                    fontSize: 10,
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  #{idx + 1} · {txt.text || 'Texto'}
                </button>
              );
            })}
          </div>
        )}

        {activeText ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <input
              type="text"
              value={activeText.text}
              onFocus={history.begin}
              onBlur={history.finish}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur();
              }}
              onChange={(e) => {
                history.begin();
                updateTextClip(activeText.id, { text: e.target.value });
              }}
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
                onCommitStart={history.begin}
                onCommitEnd={history.finish}
                onChange={(v) => updateTextClip(activeText.id, { fontSize: v })}
              />
              <CapCutSlider
                label="Altura (Y %)"
                value={Math.round(activeText.y * 100)}
                min={12}
                max={92}
                step={2}
                defaultValue={82}
                onCommitStart={history.begin}
                onCommitEnd={history.finish}
                onChange={(v) => updateTextClip(activeText.id, { y: v / 100 })}
              />
            </div>

            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                data-testid="align-text-clip-btn"
                onClick={() =>
                  alignLayerToClipAtTime('text', activeText.id, playback.getTime())
                }
                style={{
                  ...subBtnStyle,
                  background: 'rgba(0, 229, 223, 0.14)',
                  borderColor: 'rgba(0, 229, 223, 0.4)',
                  color: '#00E5DF',
                }}
              >
                Alinhar ao clipe
              </button>
              <button
                type="button"
                data-testid="align-text-playhead-btn"
                onClick={() =>
                  snapLayerEdgeToTime('text', activeText.id, playback.getTime())
                }
                style={subBtnStyle}
              >
                Encaixar na linha
              </button>
            </div>

            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                data-testid="drawer-copy-text-btn"
                onClick={() => copySelectedLayer()}
                style={{ ...subBtnStyle, flex: '0 0 auto' }}
              >
                <Copy size={13} /> Copiar
              </button>
              <button
                type="button"
                onClick={() => deleteTextClip(activeText.id)}
                style={{ ...subBtnStyle, color: '#ff453a', borderColor: 'rgba(255,69,58,0.35)' }}
              >
                <Trash2 size={13} /> Excluir legenda
              </button>
            </div>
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
  maxHeight: 280,
  overflowY: 'auto',
  flexShrink: 0,
};

function audioSubTabStyle(active: boolean, color: string): React.CSSProperties {
  return {
    padding: '6px 6px',
    borderRadius: 8,
    background: active ? `${color}22` : '#1a1a20',
    border: active ? `1px solid ${color}` : '1px solid rgba(255,255,255,0.08)',
    color: active ? color : '#9ca3af',
    fontSize: 11,
    fontWeight: 700,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    cursor: 'pointer',
  };
}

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
