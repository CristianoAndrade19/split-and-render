import type { SpeedRampConfig, SpeedRampPoint, SpeedRampPresetId } from '../../types/editor';

export const SPEED_RAMP_PRESETS: {
  id: SpeedRampPresetId;
  label: string;
  points: SpeedRampPoint[];
}[] = [
  {
    id: 'none',
    label: 'Normal',
    points: [
      { t: 0, speed: 1 },
      { t: 1, speed: 1 },
    ],
  },
  {
    id: 'montage',
    label: 'Montagem',
    points: [
      { t: 0, speed: 0.45 },
      { t: 0.25, speed: 2.6 },
      { t: 0.55, speed: 0.5 },
      { t: 0.82, speed: 2.2 },
      { t: 1, speed: 0.8 },
    ],
  },
  {
    id: 'hero',
    label: 'Herói',
    points: [
      { t: 0, speed: 2.4 },
      { t: 0.3, speed: 0.4 },
      { t: 0.7, speed: 0.4 },
      { t: 1, speed: 2.4 },
    ],
  },
  {
    id: 'bullet',
    label: 'Bala',
    points: [
      { t: 0, speed: 3.2 },
      { t: 0.22, speed: 0.35 },
      { t: 0.78, speed: 0.35 },
      { t: 1, speed: 3.0 },
    ],
  },
  {
    id: 'flash-in',
    label: 'Flash In',
    points: [
      { t: 0, speed: 3.4 },
      { t: 0.35, speed: 1.0 },
      { t: 1, speed: 1.0 },
    ],
  },
  {
    id: 'flash-out',
    label: 'Flash Out',
    points: [
      { t: 0, speed: 1.0 },
      { t: 0.65, speed: 1.0 },
      { t: 1, speed: 3.4 },
    ],
  },
  {
    id: 'jump-cut',
    label: 'Pulo',
    points: [
      { t: 0, speed: 0.5 },
      { t: 0.35, speed: 0.5 },
      { t: 0.5, speed: 3.5 },
      { t: 0.65, speed: 0.5 },
      { t: 1, speed: 0.5 },
    ],
  },
];

export function createDefaultSpeedRamp(): SpeedRampConfig {
  return {
    enabled: false,
    preset: 'none',
    points: [
      { t: 0, speed: 1 },
      { t: 0.25, speed: 1 },
      { t: 0.5, speed: 1 },
      { t: 0.75, speed: 1 },
      { t: 1, speed: 1 },
    ],
  };
}

/** Keep only an interval of the playback-direction curve, preserving boundary speeds. */
export function sliceSpeedRamp(
  ramp: SpeedRampConfig | undefined,
  startProgress: number,
  endProgress: number,
): SpeedRampConfig {
  const original = ramp || createDefaultSpeedRamp();
  if (!original.enabled || !original.points || original.points.length < 2) return structuredClone(original);

  const start = Math.max(0, Math.min(1, startProgress));
  const end = Math.max(start, Math.min(1, endProgress));
  const points = sanitizePoints(original.points);
  const speedAt = (t: number) => {
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i];
      const b = points[i + 1];
      if (t <= b.t && b.t > a.t) {
        return a.speed + (b.speed - a.speed) * ((t - a.t) / (b.t - a.t));
      }
    }
    return points[points.length - 1].speed;
  };
  const span = end - start;
  if (span < 1e-9) {
    const speed = speedAt(start);
    return { ...original, preset: 'custom', points: [{ t: 0, speed }, { t: 1, speed }] };
  }
  return {
    ...original,
    preset: 'custom',
    points: [
      { t: 0, speed: speedAt(start) },
      ...points.filter((p) => p.t > start && p.t < end)
        .map((p) => ({ t: (p.t - start) / span, speed: p.speed })),
      { t: 1, speed: speedAt(end) },
    ],
  };
}

function sanitizePoints(points: SpeedRampPoint[]): SpeedRampPoint[] {
  if (!points || points.length < 2) {
    return [
      { t: 0, speed: 1 },
      { t: 1, speed: 1 },
    ];
  }
  const sorted = [...points]
    .map((p) => ({
      t: Math.max(0, Math.min(1, p.t)),
      speed: Math.max(0.2, Math.min(5.0, p.speed || 1)),
    }))
    .sort((a, b) => a.t - b.t);
  sorted[0].t = 0;
  sorted[sorted.length - 1].t = 1;
  return sorted;
}

/**
 * Exact analytical timeline duration for a linear speed segment [v0 -> v1] over source span ds:
 * integral_0^ds (1 / (v0 + (v1 - v0)*(s/ds))) ds = ds * ln(v1/v0) / (v1 - v0)
 */
function segmentDuration(ds: number, v0: number, v1: number): number {
  if (ds <= 1e-6) return 0;
  if (Math.abs(v1 - v0) < 1e-4) return ds / v0;
  return (ds * Math.log(v1 / v0)) / (v1 - v0);
}

/**
 * Computes total playback duration on timeline for a clip given its source span and speed ramp.
 */
export function computeSpeedRampDuration(
  sourceSpan: number,
  constantSpeed: number,
  ramp?: SpeedRampConfig,
): number {
  const safeSpan = Math.max(1e-6, sourceSpan);
  if (!ramp || !ramp.enabled || !ramp.points || ramp.points.length < 2) {
    return safeSpan / Math.max(0.1, constantSpeed || 1);
  }
  const pts = sanitizePoints(ramp.points);
  let total = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const ds = (pts[i + 1].t - pts[i].t) * safeSpan;
    total += segmentDuration(ds, pts[i].speed, pts[i + 1].speed);
  }
  return Math.max(0.1, total);
}

/**
 * Maps local timeline playback time -> exact source offset (0..sourceSpan) and instantaneous speed.
 */
export function mapLocalTimeToSourceOffset(
  localTime: number,
  sourceSpan: number,
  constantSpeed: number,
  ramp?: SpeedRampConfig,
): { sourceOffset: number; instantSpeed: number } {
  const safeSpan = Math.max(1e-6, sourceSpan);
  if (!ramp || !ramp.enabled || !ramp.points || ramp.points.length < 2) {
    const spd = Math.max(0.1, constantSpeed || 1);
    return {
      sourceOffset: Math.max(0, Math.min(safeSpan, localTime * spd)),
      instantSpeed: spd,
    };
  }

  const pts = sanitizePoints(ramp.points);
  const clampedT = Math.max(0, localTime);
  let accTime = 0;

  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i];
    const p1 = pts[i + 1];
    const s0 = p0.t * safeSpan;
    const ds = (p1.t - p0.t) * safeSpan;
    const segDur = segmentDuration(ds, p0.speed, p1.speed);

    if (clampedT <= accTime + segDur || i === pts.length - 2) {
      const tau = Math.max(0, Math.min(segDur, clampedT - accTime));
      if (ds <= 1e-6) {
        return { sourceOffset: s0, instantSpeed: p0.speed };
      }
      if (Math.abs(p1.speed - p0.speed) < 1e-4) {
        return {
          sourceOffset: Math.min(safeSpan, s0 + tau * p0.speed),
          instantSpeed: p0.speed,
        };
      }
      // Exact inverse of the logarithmic duration integral
      const dv = p1.speed - p0.speed;
      const vTau = p0.speed * Math.exp((tau * dv) / ds);
      const offsetInSeg = (ds * (vTau - p0.speed)) / dv;
      return {
        sourceOffset: Math.max(0, Math.min(safeSpan, s0 + offsetInSeg)),
        instantSpeed: Math.max(0.2, Math.min(5.0, vTau)),
      };
    }
    accTime += segDur;
  }

  return {
    sourceOffset: safeSpan,
    instantSpeed: pts[pts.length - 1].speed,
  };
}
