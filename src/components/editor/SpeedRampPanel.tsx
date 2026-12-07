import React, { useRef, useState } from 'react';
import { Activity, Check, Gauge, Plus, RotateCcw } from 'lucide-react';
import {
  SPEED_RAMP_PRESETS,
  createDefaultSpeedRamp,
} from '../../engine/math/speedRamp';
import { getClipDuration } from '../../engine/math/timelineOps';
import { getActiveProjectFromStore, useEditorStore } from '../../store/useEditorStore';
import type { FrameInterpolationMode, SpeedRampPoint } from '../../types/editor';
import { CapCutSlider } from './CapCutSlider';

const CLIP_INTERP_OPTIONS: { value: FrameInterpolationMode; label: string }[] = [
  { value: 'none', label: 'Desativado' },
  { value: 'blend', label: 'Mesclar' },
  { value: 'optical-flow', label: 'Fluxo óptico' },
];

const MIN_SPEED = 0.2;
const MAX_SPEED = 5.0;

function speedToY(speed: number, height: number): number {
  const norm = (Math.max(MIN_SPEED, Math.min(MAX_SPEED, speed)) - MIN_SPEED) / (MAX_SPEED - MIN_SPEED);
  return height - 12 - norm * (height - 24);
}

function yToSpeed(y: number, height: number): number {
  const norm = Math.max(0, Math.min(1, (height - 12 - y) / Math.max(1, height - 24)));
  return Number((MIN_SPEED + norm * (MAX_SPEED - MIN_SPEED)).toFixed(2));
}

export const SpeedRampPanel: React.FC = () => {
  const project = useEditorStore(getActiveProjectFromStore);
  const activeDrawer = useEditorStore((s) => s.activeDrawer);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);

  const setActiveDrawer = useEditorStore((s) => s.setActiveDrawer);
  const setClipSpeed = useEditorStore((s) => s.setClipSpeed);
  const updateClipSpeedRamp = useEditorStore((s) => s.updateClipSpeedRamp);
  const setClipFrameInterpolation = useEditorStore((s) => s.setClipFrameInterpolation);
  const applyFrameInterpolationToAllClips = useEditorStore(
    (s) => s.applyFrameInterpolationToAllClips,
  );
  const commitHistorySnapshot = useEditorStore((s) => s.commitHistorySnapshot);

  const selectedClip =
    project && selectedClipId
      ? project.clips.find((c) => c.id === selectedClipId) ?? null
      : null;

  const [tab, setTab] = useState<'normal' | 'curve'>(
    selectedClip?.speedRamp?.enabled ? 'curve' : 'normal',
  );
  const [activePtIdx, setActivePtIdx] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const beforeRef = useRef<NonNullable<typeof project> | null>(null);

  if (!project || activeDrawer !== 'speed' || !selectedClip) return null;

  const ramp = selectedClip.speedRamp || createDefaultSpeedRamp();
  const points = ramp.points?.length >= 2 ? ramp.points : createDefaultSpeedRamp().points;
  const dur = getClipDuration(selectedClip);

  const svgW = 320;
  const svgH = 112;
  const padX = 14;
  const innerW = svgW - padX * 2;

  const updatePointFromClient = (idx: number, clientX: number, clientY: number) => {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const xSvg = ((clientX - rect.left) / Math.max(1, rect.width)) * svgW;
    const ySvg = ((clientY - rect.top) / Math.max(1, rect.height)) * svgH;

    const nextSpeed = yToSpeed(ySvg, svgH);
    const nextPts: SpeedRampPoint[] = points.map((p) => ({ ...p }));

    if (idx > 0 && idx < nextPts.length - 1) {
      const minT = nextPts[idx - 1].t + 0.05;
      const maxT = nextPts[idx + 1].t - 0.05;
      const rawT = (xSvg - padX) / innerW;
      nextPts[idx].t = Number(Math.max(minT, Math.min(maxT, rawT)).toFixed(3));
    }
    nextPts[idx].speed = nextSpeed;
    updateClipSpeedRamp(selectedClip.id, {
      enabled: true,
      preset: 'custom',
      points: nextPts,
    });
  };

  const addCurvePoint = () => {
    // Split widest interval
    let bestIdx = 0;
    let bestGap = 0;
    for (let i = 0; i < points.length - 1; i++) {
      const gap = points[i + 1].t - points[i].t;
      if (gap > bestGap) {
        bestGap = gap;
        bestIdx = i;
      }
    }
    if (bestGap < 0.1) return;
    const midT = Number(((points[bestIdx].t + points[bestIdx + 1].t) * 0.5).toFixed(3));
    const midSpd = Number(((points[bestIdx].speed + points[bestIdx + 1].speed) * 0.5).toFixed(2));
    const nextPts = [...points];
    nextPts.splice(bestIdx + 1, 0, { t: midT, speed: midSpd });
    updateClipSpeedRamp(
      selectedClip.id,
      { enabled: true, preset: 'custom', points: nextPts },
      true,
    );
  };

  const pathD = points
    .map((p, i) => {
      const x = padX + p.t * innerW;
      const y = speedToY(p.speed, svgH);
      return `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(' ');

  return (
    <div
      data-testid="speed-panel"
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
      {/* Header + Normal / Curva tabs */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            onClick={() => setTab('normal')}
            style={tabPillStyle(tab === 'normal')}
          >
            <Gauge size={12} /> Normal
          </button>
          <button
            type="button"
            onClick={() => setTab('curve')}
            style={tabPillStyle(tab === 'curve')}
          >
            <Activity size={12} /> Curva
          </button>
          <span className="tabular-nums" style={{ fontSize: 11, color: '#9ca3af', fontWeight: 600 }}>
            {dur.toFixed(2)}s
          </span>
        </div>

        <button
          type="button"
          className="cc-icon-btn"
          onClick={() => setActiveDrawer(null)}
          aria-label="Concluir velocidade"
        >
          <Check size={20} color="#00E5DF" strokeWidth={2.7} />
        </button>
      </div>

      {tab === 'normal' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <CapCutSlider
            label="Velocidade constante (x)"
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
                  background:
                    !ramp.enabled && Math.abs(selectedClip.speed - preset) < 0.02
                      ? '#00E5DF'
                      : '#1e1e24',
                  color:
                    !ramp.enabled && Math.abs(selectedClip.speed - preset) < 0.02
                      ? '#000'
                      : '#e5e7eb',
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
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {/* Speed Ramp Presets */}
          <div className="no-scrollbar" style={{ display: 'flex', gap: 6, overflowX: 'auto' }}>
            {SPEED_RAMP_PRESETS.map((preset) => {
              const active =
                (preset.id === 'none' && !ramp.enabled) ||
                (ramp.enabled && ramp.preset === preset.id);
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => {
                    updateClipSpeedRamp(
                      selectedClip.id,
                      {
                        enabled: preset.id !== 'none',
                        preset: preset.id,
                        points: preset.points.map((p) => ({ ...p })),
                      },
                      true,
                    );
                  }}
                  style={{
                    flexShrink: 0,
                    padding: '5px 10px',
                    borderRadius: 8,
                    background: active ? 'rgba(0,229,223,0.18)' : '#1b1b22',
                    border: active ? '1px solid #00E5DF' : '1px solid rgba(255,255,255,0.08)',
                    color: active ? '#00E5DF' : '#d1d5db',
                    fontSize: 11,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          {/* Interactive SVG Speed Curve Graph */}
          <div
            style={{
              background: '#0b0b0e',
              borderRadius: 10,
              border: '1px solid rgba(255,255,255,0.08)',
              padding: '4px 6px',
            }}
          >
            <svg
              ref={svgRef}
              viewBox={`0 0 ${svgW} ${svgH}`}
              style={{ width: '100%', height: 110, display: 'block', touchAction: 'none' }}
              onPointerMove={(e) => {
                if (activePtIdx === null) return;
                e.stopPropagation();
                updatePointFromClient(activePtIdx, e.clientX, e.clientY);
              }}
              onPointerUp={() => {
                if (activePtIdx !== null && beforeRef.current) {
                  commitHistorySnapshot(beforeRef.current);
                  beforeRef.current = null;
                }
                setActivePtIdx(null);
              }}
              onPointerCancel={() => setActivePtIdx(null)}
            >
              {/* 1.0x reference line */}
              <line
                x1={padX}
                x2={svgW - padX}
                y1={speedToY(1.0, svgH)}
                y2={speedToY(1.0, svgH)}
                stroke="rgba(255,255,255,0.22)"
                strokeDasharray="4 4"
                strokeWidth="1"
              />
              <text x={padX + 2} y={speedToY(1.0, svgH) - 3} fill="#6b7280" fontSize="9">
                1.0x
              </text>
              <text x={padX + 2} y={12} fill="#6b7280" fontSize="9">
                5.0x
              </text>
              <text x={padX + 2} y={svgH - 4} fill="#6b7280" fontSize="9">
                0.2x
              </text>

              {/* Curve Path */}
              <path
                d={pathD}
                fill="none"
                stroke={ramp.enabled ? '#00E5DF' : '#6b7280'}
                strokeWidth="2.4"
                strokeLinejoin="round"
              />

              {/* Draggable Control Points */}
              {points.map((pt, idx) => {
                const cx = padX + pt.t * innerW;
                const cy = speedToY(pt.speed, svgH);
                const isDragging = activePtIdx === idx;
                return (
                  <g
                    key={idx}
                    style={{ cursor: 'grab' }}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      svgRef.current?.setPointerCapture(e.pointerId);
                      beforeRef.current = structuredClone(project);
                      setActivePtIdx(idx);
                    }}
                  >
                    <circle cx={cx} cy={cy} r={14} fill="transparent" />
                    <circle
                      cx={cx}
                      cy={cy}
                      r={isDragging ? 7 : 5.5}
                      fill={isDragging ? '#ffffff' : '#00E5DF'}
                      stroke="#000000"
                      strokeWidth="2"
                    />
                    {isDragging && (
                      <text
                        x={cx}
                        y={Math.max(12, cy - 11)}
                        textAnchor="middle"
                        fill="#00E5DF"
                        fontSize="10"
                        fontWeight="700"
                      >
                        {pt.speed.toFixed(1)}x
                      </text>
                    )}
                  </g>
                );
              })}
            </svg>
          </div>

          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              onClick={addCurvePoint}
              style={{
                flex: 1,
                background: '#1c1c24',
                border: '1px solid rgba(255,255,255,0.1)',
                borderRadius: 8,
                padding: '6px 8px',
                color: '#e5e7eb',
                fontSize: 11,
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 4,
                cursor: 'pointer',
              }}
            >
              <Plus size={13} /> Adicionar ponto
            </button>
            <button
              type="button"
              onClick={() => updateClipSpeedRamp(selectedClip.id, createDefaultSpeedRamp(), true)}
              style={{
                flex: 1,
                background: '#1c1c24',
                border: '1px solid rgba(255,255,255,0.1)',
                borderRadius: 8,
                padding: '6px 8px',
                color: '#9ca3af',
                fontSize: 11,
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 4,
                cursor: 'pointer',
              }}
            >
              <RotateCcw size={12} /> Resetar curva
            </button>
          </div>
        </div>
      )}

      {/* Fluidez entre quadros (CapCut Mais suave: Mesclar / Fluxo óptico) */}
      <div
        data-testid="clip-interpolation-control"
        style={{
          borderTop: '1px solid rgba(255,255,255,0.08)',
          paddingTop: 8,
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ fontSize: 11, fontWeight: 700, color: '#e5e7eb' }}>
            Fluidez entre quadros
          </span>
          {project.clips.length > 1 && (
            <button
              type="button"
              onClick={() =>
                applyFrameInterpolationToAllClips(selectedClip.frameInterpolation || 'none')
              }
              style={{
                background: 'transparent',
                border: 'none',
                color: '#00E5DF',
                fontSize: 10,
                fontWeight: 700,
                cursor: 'pointer',
                padding: '2px 4px',
              }}
            >
              Aplicar a todos
            </button>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            background: '#0b0b0e',
            borderRadius: 8,
            padding: 3,
            gap: 3,
            border: '1px solid rgba(255,255,255,0.06)',
          }}
        >
          {CLIP_INTERP_OPTIONS.map((opt) => {
            const current = selectedClip.frameInterpolation || 'none';
            const active = current === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                data-testid={`clip-interp-${opt.value}`}
                onClick={() => setClipFrameInterpolation(selectedClip.id, opt.value)}
                style={{
                  flex: 1,
                  border: 'none',
                  borderRadius: 6,
                  padding: '6px 4px',
                  fontSize: 11,
                  fontWeight: active ? 700 : 500,
                  background: active ? 'rgba(0, 229, 223, 0.18)' : 'transparent',
                  color: active ? '#00E5DF' : '#9ca3af',
                  cursor: 'pointer',
                }}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        <div style={{ fontSize: 10, color: '#6b7280', lineHeight: 1.3 }}>
          Suaviza câmera lenta e vídeos 30→60fps na renderização (GPU).
        </div>
      </div>
    </div>
  );
};

function tabPillStyle(active: boolean): React.CSSProperties {
  return {
    padding: '5px 10px',
    borderRadius: 999,
    fontSize: 11,
    fontWeight: 700,
    background: active ? 'rgba(0, 229, 223, 0.18)' : '#1c1c22',
    border: active ? '1px solid #00E5DF' : '1px solid rgba(255,255,255,0.08)',
    color: active ? '#00E5DF' : '#9ca3af',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    cursor: 'pointer',
  };
}
