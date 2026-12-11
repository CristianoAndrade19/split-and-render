import React, { useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { COLOR_WHEEL_TABS } from '../../constants/adjustments';
import type { ColorWheelKey, ColorWheelsValues } from '../../types/editor';
import { CapCutSlider } from './CapCutSlider';
import { useCommitGesture } from '../../hooks/useCommitGesture';

interface ColorWheelsEditorProps {
  wheels: ColorWheelsValues;
  onChange: (next: ColorWheelsValues) => void;
  onCommitStart?: () => void;
  onCommitEnd?: () => void;
}

export const ColorWheelsEditor: React.FC<ColorWheelsEditorProps> = ({
  wheels,
  onChange,
  onCommitStart,
  onCommitEnd,
}) => {
  const [activeTab, setActiveTab] = useState<ColorWheelKey>('shadows');
  const [draggingWheel, setDraggingWheel] = useState(false);
  const wheelRef = useRef<HTMLDivElement | null>(null);
  const gesture = useCommitGesture(onCommitStart, onCommitEnd);
  const pointerIdRef = useRef<number | null>(null);

  const current = wheels[activeTab];

  const updateWheelFromPointer = (clientX: number, clientY: number) => {
    const el = wheelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const radius = rect.width / 2;
    const cx = rect.left + radius;
    const cy = rect.top + radius;
    let dx = (clientX - cx) / radius;
    let dy = -(clientY - cy) / radius; // +Y up = top of wheel
    const len = Math.hypot(dx, dy);
    if (len > 1) {
      dx /= len;
      dy /= len;
    } else if (len < 0.05) {
      dx = 0;
      dy = 0;
    }
    onChange({
      ...wheels,
      [activeTab]: {
        ...current,
        x: Number(dx.toFixed(3)),
        y: Number(dy.toFixed(3)),
      },
    });
  };

  const resetActiveWheel = () => {
    gesture.begin();
    onChange({
      ...wheels,
      [activeTab]: { x: 0, y: 0, luma: 0 },
    });
    gesture.finish();
  };

  const finishWheel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (pointerIdRef.current !== e.pointerId) return;
    pointerIdRef.current = null;
    setDraggingWheel(false);
    gesture.finish();
  };

  const dotLeft = 50 + current.x * 46;
  const dotTop = 50 - current.y * 46;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {/* Tabs: Sombras | Tons médios | Destaques | Global */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {COLOR_WHEEL_TABS.map((t) => {
            const active = t.key === activeTab;
            return (
              <button
                key={t.key}
                type="button"
                onClick={() => setActiveTab(t.key)}
                style={{
                  background: active ? '#26262c' : 'transparent',
                  border: active ? '1px solid #00E5DF' : '1px solid rgba(255,255,255,0.08)',
                  borderRadius: 999,
                  padding: '3px 9px',
                  fontSize: 11,
                  fontWeight: 600,
                  color: active ? '#00E5DF' : '#9ca3af',
                  cursor: 'pointer',
                }}
              >
                {t.label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          aria-label={`Restaurar roda: ${COLOR_WHEEL_TABS.find((t) => t.key === activeTab)?.label}`}
          title="Restaurar roda de cores"
          disabled={current.x === 0 && current.y === 0 && current.luma === 0}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            resetActiveWheel();
          }}
          style={{
            background: '#1c1c21',
            border: 'none',
            borderRadius: 6,
            color: '#9ca3af',
            padding: '4px 7px',
            fontSize: 11,
            display: 'flex',
            alignItems: 'center',
            gap: 3,
            cursor: 'pointer',
          }}
        >
          <RotateCcw size={11} />
        </button>
      </div>

      {/* Color Wheel + Luminance Slider */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
        <div
          ref={wheelRef}
          data-testid="color-wheel-disc"
          onPointerDown={(e) => {
            if (e.button !== 0 || pointerIdRef.current !== null) return;
            e.stopPropagation();
            pointerIdRef.current = e.pointerId;
            e.currentTarget.setPointerCapture(e.pointerId);
            setDraggingWheel(true);
            gesture.begin();
            updateWheelFromPointer(e.clientX, e.clientY);
          }}
          onPointerMove={(e) => {
            if (!draggingWheel || pointerIdRef.current !== e.pointerId) return;
            e.stopPropagation();
            updateWheelFromPointer(e.clientX, e.clientY);
          }}
          onPointerUp={finishWheel}
          onPointerCancel={finishWheel}
          onLostPointerCapture={finishWheel}
          style={{
            width: 98,
            height: 98,
            borderRadius: '50%',
            flexShrink: 0,
            position: 'relative',
            touchAction: 'none',
            cursor: 'crosshair',
            background:
              'radial-gradient(circle, rgba(255,255,255,0.92) 0%, rgba(255,255,255,0.18) 48%, rgba(0,0,0,0.05) 100%), conic-gradient(from 90deg, #ff3b30, #ffcc00, #34c759, #00e5df, #0a84ff, #af52de, #ff3b30)',
            border: '2px solid rgba(255,255,255,0.22)',
            boxShadow: 'inset 0 0 12px rgba(0,0,0,0.45)',
          }}
        >
          {/* Crosshair */}
          <div
            style={{
              position: 'absolute',
              left: '50%',
              top: '50%',
              width: 8,
              height: 8,
              borderRadius: '50%',
              border: '1px solid rgba(0,0,0,0.45)',
              transform: 'translate(-50%, -50%)',
              pointerEvents: 'none',
            }}
          />
          {/* Active Thumb */}
          <div
            style={{
              position: 'absolute',
              left: `${dotLeft}%`,
              top: `${dotTop}%`,
              width: 14,
              height: 14,
              borderRadius: '50%',
              background: '#ffffff',
              border: '2px solid #000000',
              boxShadow: '0 0 6px rgba(0,0,0,0.8)',
              transform: 'translate(-50%, -50%)',
              pointerEvents: 'none',
            }}
          />
        </div>

        <div style={{ flex: 1 }}>
          <CapCutSlider
            label="Luminância"
            value={current.luma}
            min={-50}
            max={50}
            defaultValue={0}
            onCommitStart={onCommitStart}
            onCommitEnd={onCommitEnd}
            onChange={(luma) =>
              onChange({
                ...wheels,
                [activeTab]: { ...current, luma },
              })
            }
          />
          <div style={{ fontSize: 10, color: '#6b7280', marginTop: 4 }}>
            Arraste no disco para tingir {COLOR_WHEEL_TABS.find((t) => t.key === activeTab)?.label.toLowerCase()}. Use o botão de restaurar para redefinir.
          </div>
        </div>
      </div>
    </div>
  );
};
