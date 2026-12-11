import React, { useMemo, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { CURVE_CHANNELS } from '../../constants/adjustments';
import { evaluateCurveLut256 } from '../../engine/math/curvesLut';
import type { CurveChannelKey, CurvePoint, CurvesValues } from '../../types/editor';
import { useCommitGesture } from '../../hooks/useCommitGesture';

interface CurvesEditorProps {
  curves: CurvesValues;
  onChange: (next: CurvesValues) => void;
  onCommitStart?: () => void;
  onCommitEnd?: () => void;
}

export const CurvesEditor: React.FC<CurvesEditorProps> = ({
  curves,
  onChange,
  onCommitStart,
  onCommitEnd,
}) => {
  const [channel, setChannel] = useState<CurveChannelKey>('master');
  const [activePtIdx, setActivePtIdx] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const gesture = useCommitGesture(onCommitStart, onCommitEnd);
  const pointerIdRef = useRef<number | null>(null);

  const points = curves[channel];
  const activeChannelMeta = CURVE_CHANNELS.find((c) => c.key === channel)!;

  const pathD = useMemo(() => {
    const lut = evaluateCurveLut256(points);
    const cmds: string[] = [];
    for (let i = 0; i < 256; i += 4) {
      const x = (i / 255) * 100;
      const y = (1 - lut[i] / 255) * 100;
      cmds.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(2)} ${y.toFixed(2)}`);
    }
    cmds.push(`L 100 ${(1 - lut[255] / 255) * 100}`);
    return cmds.join(' ');
  }, [points]);

  const toNormalized = (clientX: number, clientY: number): CurvePoint => {
    const svg = svgRef.current;
    if (!svg) return { x: 0.5, y: 0.5 };
    const rect = svg.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const y = Math.max(0, Math.min(1, 1 - (clientY - rect.top) / Math.max(1, rect.height)));
    return { x, y };
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0 || pointerIdRef.current !== null) return;
    e.stopPropagation();
    pointerIdRef.current = e.pointerId;
    e.currentTarget.setPointerCapture(e.pointerId);
    gesture.begin();
    const pt = toNormalized(e.clientX, e.clientY);

    // Find closest existing point within radius
    let closestIdx = -1;
    let closestDist = 0.085;
    points.forEach((p, idx) => {
      const d = Math.hypot(p.x - pt.x, p.y - pt.y);
      if (d < closestDist) {
        closestDist = d;
        closestIdx = idx;
      }
    });

    if (closestIdx !== -1) {
      setActivePtIdx(closestIdx);
      return;
    }

    // Add new point (up to 7 points)
    if (points.length >= 7) return;
    const inserted = [...points, pt].sort((a, b) => a.x - b.x);
    const newIdx = inserted.findIndex((p) => p === pt);
    setActivePtIdx(newIdx);
    onChange({ ...curves, [channel]: inserted });
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (activePtIdx === null || pointerIdRef.current !== e.pointerId) return;
    e.stopPropagation();
    const pt = toNormalized(e.clientX, e.clientY);
    const next = [...points];
    const isFirst = activePtIdx === 0;
    const isLast = activePtIdx === next.length - 1;

    const minX = isFirst ? 0 : next[activePtIdx - 1].x + 0.03;
    const maxX = isLast ? 1 : next[activePtIdx + 1].x - 0.03;
    const clampedX = isFirst ? Math.min(0.35, Math.max(0, pt.x)) : isLast ? Math.max(0.65, Math.min(1, pt.x)) : Math.max(minX, Math.min(maxX, pt.x));

    next[activePtIdx] = {
      x: isFirst && pt.x < 0.04 ? 0 : isLast && pt.x > 0.96 ? 1 : clampedX,
      y: pt.y,
    };
    onChange({ ...curves, [channel]: next });
  };

  const handlePointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    if (pointerIdRef.current !== e.pointerId) return;
    pointerIdRef.current = null;
    setActivePtIdx(null);
    gesture.finish();
  };

  const resetChannel = () => {
    gesture.begin();
    onChange({
      ...curves,
      [channel]: [
        { x: 0, y: 0 },
        { x: 1, y: 1 },
      ],
    });
    gesture.finish();
  };

  const applyCurvePreset = (type: 's-curve' | 'matte' | 'linear') => {
    if (type === 'linear') {
      resetChannel();
      return;
    }
    gesture.begin();
    if (type === 's-curve') {
      onChange({
        ...curves,
        [channel]: [
          { x: 0, y: 0 },
          { x: 0.25, y: 0.18 },
          { x: 0.5, y: 0.5 },
          { x: 0.75, y: 0.82 },
          { x: 1, y: 1 },
        ],
      });
      gesture.finish();
      return;
    }
    // matte lifted blacks
    onChange({
      ...curves,
      [channel]: [
        { x: 0, y: 0.09 },
        { x: 0.3, y: 0.3 },
        { x: 0.75, y: 0.78 },
        { x: 1, y: 0.94 },
      ],
    });
    gesture.finish();
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {/* Channel Selector + Presets */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <div style={{ display: 'flex', gap: 6 }}>
          {CURVE_CHANNELS.map((ch) => {
            const active = ch.key === channel;
            return (
              <button
                key={ch.key}
                type="button"
                onClick={() => setChannel(ch.key)}
                style={{
                  background: active ? '#26262c' : 'transparent',
                  border: active ? `1px solid ${ch.color}` : '1px solid rgba(255,255,255,0.1)',
                  borderRadius: 999,
                  padding: '3px 9px',
                  fontSize: 11,
                  fontWeight: 600,
                  color: active ? ch.color : '#9ca3af',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 5,
                  cursor: 'pointer',
                }}
              >
                <span
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: '50%',
                    background: ch.color,
                  }}
                />
                {ch.label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={resetChannel}
          title="Redefinir canal"
          style={{
            background: '#1c1c21',
            border: 'none',
            borderRadius: 6,
            color: '#9ca3af',
            padding: '4px 8px',
            fontSize: 11,
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            cursor: 'pointer',
          }}
        >
          <RotateCcw size={11} /> Canal
        </button>
      </div>

      {/* Interactive Curve Canvas + Quick Curve Shapes */}
      <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
        <svg
          ref={svgRef}
          data-testid="curves-svg"
          viewBox="0 0 100 100"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onLostPointerCapture={handlePointerUp}
          style={{
            width: 152,
            height: 116,
            background: '#0b0b0d',
            borderRadius: 10,
            border: '1px solid rgba(255,255,255,0.12)',
            touchAction: 'none',
            flexShrink: 0,
            cursor: 'crosshair',
          }}
        >
          {/* 4x4 Grid */}
          {[25, 50, 75].map((g) => (
            <React.Fragment key={g}>
              <line x1={g} y1={0} x2={g} y2={100} stroke="rgba(255,255,255,0.07)" strokeWidth={0.6} />
              <line x1={0} y1={g} x2={100} y2={g} stroke="rgba(255,255,255,0.07)" strokeWidth={0.6} />
            </React.Fragment>
          ))}
          {/* Diagonal baseline */}
          <line
            x1={0}
            y1={100}
            x2={100}
            y2={0}
            stroke="rgba(255,255,255,0.16)"
            strokeDasharray="2 2"
            strokeWidth={0.7}
          />
          {/* Spline path */}
          <path
            d={pathD}
            fill="none"
            stroke={activeChannelMeta.color}
            strokeWidth={1.8}
            strokeLinecap="round"
          />
          {/* Control points */}
          {points.map((pt, idx) => (
            <circle
              key={idx}
              cx={pt.x * 100}
              cy={(1 - pt.y) * 100}
              r={activePtIdx === idx ? 4.2 : 3.2}
              fill={activePtIdx === idx ? '#00E5DF' : '#ffffff'}
              stroke="#000000"
              strokeWidth={1.1}
            />
          ))}
        </svg>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1 }}>
          <div style={{ fontSize: 10, color: '#6b7280', lineHeight: 1.35 }}>
            Toque na linha para criar pontos ou arraste para ajustar luz e contraste.
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
            <button type="button" onClick={() => applyCurvePreset('s-curve')} style={presetBtnStyle}>
              Curva S
            </button>
            <button type="button" onClick={() => applyCurvePreset('matte')} style={presetBtnStyle}>
              Matte
            </button>
            <button type="button" onClick={() => applyCurvePreset('linear')} style={presetBtnStyle}>
              Linear
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

const presetBtnStyle: React.CSSProperties = {
  background: '#1e1e24',
  border: '1px solid rgba(255,255,255,0.1)',
  color: '#e5e7eb',
  borderRadius: 6,
  padding: '4px 8px',
  fontSize: 11,
  fontWeight: 600,
  cursor: 'pointer',
};
