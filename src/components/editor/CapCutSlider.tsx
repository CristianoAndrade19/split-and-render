import React, { useRef, useState } from 'react';

interface CapCutSliderProps {
  label?: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  defaultValue?: number;
  accentColor?: string;
  testId?: string;
  onChange: (value: number) => void;
  onCommitStart?: () => void;
  onCommitEnd?: () => void;
}

export const CapCutSlider: React.FC<CapCutSliderProps> = ({
  label,
  value,
  min,
  max,
  step = 1,
  defaultValue = 0,
  accentColor = '#ffffff',
  testId,
  onChange,
  onCommitStart,
  onCommitEnd,
}) => {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);

  const range = Math.max(1e-5, max - min);
  const norm = Math.max(0, Math.min(1, (value - min) / range));
  const zeroNorm = Math.max(0, Math.min(1, (defaultValue - min) / range));

  const updateFromClientX = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    let raw = min + ratio * range;

    // Snap magnetically near defaultValue (0) just like CapCut Mobile
    if (min < defaultValue && max > defaultValue) {
      const snapThreshold = range * 0.025;
      if (Math.abs(raw - defaultValue) < snapThreshold) {
        raw = defaultValue;
      }
    }

    const stepped = Math.round(raw / step) * step;
    const clamped = Math.max(min, Math.min(max, Number(stepped.toFixed(2))));
    onChange(clamped);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic or non-active pointer ids
    }
    setDragging(true);
    onCommitStart?.();
    updateFromClientX(e.clientX);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    e.stopPropagation();
    updateFromClientX(e.clientX);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    e.stopPropagation();
    setDragging(false);
    onCommitEnd?.();
  };

  const fillLeft = Math.min(norm, zeroNorm) * 100;
  const fillWidth = Math.abs(norm - zeroNorm) * 100;

  return (
    <div style={{ width: '100%' }}>
      {label && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 2,
            fontSize: 11,
            color: '#9ca3af',
          }}
        >
          <span>{label}</span>
          <span
            className="tabular-nums"
            style={{
              color: value !== defaultValue ? '#00E5DF' : '#e5e7eb',
              fontWeight: 700,
            }}
          >
            {value > 0 && min < 0 ? `+${value}` : value}
          </span>
        </div>
      )}

      <div
        ref={trackRef}
        data-testid={testId}
        className="cc-slider-wrap"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onDoubleClick={() => {
          onCommitStart?.();
          onChange(defaultValue);
          onCommitEnd?.();
        }}
      >
        <div className="cc-slider-track">
          <div
            className="cc-slider-fill"
            style={{
              left: `${fillLeft}%`,
              width: `${fillWidth}%`,
              background: value !== defaultValue ? '#00E5DF' : accentColor,
            }}
          />
          {min < defaultValue && max > defaultValue && (
            <div className="cc-slider-zero-tick" style={{ left: `${zeroNorm * 100}%` }} />
          )}
          <div
            className={`cc-slider-thumb ${dragging ? 'active' : ''}`}
            style={{ left: `${norm * 100}%` }}
          />
        </div>

        {dragging && !label && (
          <div
            className="tabular-nums"
            style={{
              position: 'absolute',
              left: `${norm * 100}%`,
              top: -22,
              transform: 'translateX(-50%)',
              background: '#27272d',
              color: '#00E5DF',
              fontSize: 11,
              fontWeight: 700,
              padding: '2px 7px',
              borderRadius: 6,
              pointerEvents: 'none',
              boxShadow: '0 2px 8px rgba(0,0,0,0.6)',
            }}
          >
            {value > 0 && min < 0 ? `+${value}` : value}
          </div>
        )}
      </div>
    </div>
  );
};
