import React, { useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { useCommitGesture } from '../../hooks/useCommitGesture';

interface CapCutSliderProps {
  label?: string;
  ariaLabel?: string;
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
  ariaLabel,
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
  const gesture = useCommitGesture(onCommitStart, onCommitEnd);
  const pointerIdRef = useRef<number | null>(null);
  const liveValueRef = useRef(value);
  liveValueRef.current = value;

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
    liveValueRef.current = clamped;
    onChange(clamped);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || pointerIdRef.current !== null) return;
    e.stopPropagation();
    pointerIdRef.current = e.pointerId;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic or non-active pointer ids
    }
    setDragging(true);
    gesture.begin();
    updateFromClientX(e.clientX);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (pointerIdRef.current !== e.pointerId) return;
    e.stopPropagation();
    updateFromClientX(e.clientX);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (pointerIdRef.current !== e.pointerId) return;
    e.stopPropagation();
    pointerIdRef.current = null;
    setDragging(false);
    gesture.finish();
  };

  const keyboardKeys = ['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End'];
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!keyboardKeys.includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    gesture.begin();
    const direction = e.key === 'ArrowLeft' || e.key === 'ArrowDown' || e.key === 'PageDown' ? -1 : 1;
    const next = e.key === 'Home' ? min : e.key === 'End' ? max
      : liveValueRef.current + direction * step * (e.key.startsWith('Page') ? 10 : 1);
    const clamped = Math.max(min, Math.min(max, Number(next.toFixed(2))));
    liveValueRef.current = clamped;
    onChange(clamped);
  };

  const fillLeft = Math.min(norm, zeroNorm) * 100;
  const fillWidth = Math.abs(norm - zeroNorm) * 100;
  const resetValue = Math.max(min, Math.min(max, defaultValue));
  const resetLabel = `Restaurar ${ariaLabel || label || 'ajuste'}`;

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

      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div
          ref={trackRef}
          data-testid={testId}
          className="cc-slider-wrap"
          role="slider"
          tabIndex={0}
          aria-label={ariaLabel || label || 'Ajuste'}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuenow={value}
          style={{ flex: 1, minWidth: 0 }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onLostPointerCapture={handlePointerUp}
          onKeyDown={handleKeyDown}
          onKeyUp={(e) => {
            if (keyboardKeys.includes(e.key)) gesture.finish();
          }}
          onBlur={() => {
            pointerIdRef.current = null;
            setDragging(false);
            gesture.finish();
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
        <button
          type="button"
          aria-label={resetLabel}
          title={resetLabel}
          disabled={value === resetValue}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            gesture.begin();
            liveValueRef.current = resetValue;
            onChange(resetValue);
            gesture.finish();
          }}
          style={{
            width: 30,
            height: 32,
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            border: 'none',
            borderRadius: 6,
            background: 'transparent',
            color: value === resetValue ? '#4b5563' : '#9ca3af',
            cursor: value === resetValue ? 'default' : 'pointer',
          }}
        >
          <RotateCcw size={13} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};
