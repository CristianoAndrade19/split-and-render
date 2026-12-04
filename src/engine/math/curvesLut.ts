import type { CurvePoint, CurvesValues } from '../../types/editor';

/**
 * Evaluates a monotonic cubic Hermite spline (Fritsch-Carlson) for sorted 2D control points.
 * Produces a 256-entry lookup table mapped to [0..255].
 */
export function evaluateCurveLut256(rawPoints: CurvePoint[]): Uint8Array {
  const lut = new Uint8Array(256);
  if (!rawPoints || rawPoints.length === 0) {
    for (let i = 0; i < 256; i++) lut[i] = i;
    return lut;
  }

  const pts = [...rawPoints]
    .map((p) => ({
      x: Math.max(0, Math.min(1, p.x)),
      y: Math.max(0, Math.min(1, p.y)),
    }))
    .sort((a, b) => a.x - b.x);

  // Deduplicate identical x coordinates safely
  const clean: CurvePoint[] = [];
  for (const p of pts) {
    if (clean.length === 0 || p.x - clean[clean.length - 1].x > 1e-4) {
      clean.push(p);
    } else {
      clean[clean.length - 1] = p;
    }
  }

  if (clean.length === 1) {
    const val = Math.round(clean[0].y * 255);
    lut.fill(val);
    return lut;
  }

  const n = clean.length;
  const dx = new Float64Array(n - 1);
  const dy = new Float64Array(n - 1);
  const m = new Float64Array(n);

  for (let i = 0; i < n - 1; i++) {
    dx[i] = Math.max(1e-5, clean[i + 1].x - clean[i].x);
    dy[i] = clean[i + 1].y - clean[i].y;
  }

  const secants = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    secants[i] = dy[i] / dx[i];
  }

  m[0] = secants[0];
  m[n - 1] = secants[n - 2];

  for (let i = 1; i < n - 1; i++) {
    if (secants[i - 1] * secants[i] <= 0) {
      m[i] = 0;
    } else {
      m[i] = (secants[i - 1] + secants[i]) * 0.5;
    }
  }

  // Fritsch-Carlson overshoot suppression
  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(secants[i]) < 1e-6) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const a = m[i] / secants[i];
      const b = m[i + 1] / secants[i];
      const h = Math.hypot(a, b);
      if (h > 3) {
        const t = 3 / h;
        m[i] = t * a * secants[i];
        m[i + 1] = t * b * secants[i];
      }
    }
  }

  let seg = 0;
  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    if (x <= clean[0].x) {
      lut[i] = Math.round(Math.max(0, Math.min(1, clean[0].y)) * 255);
      continue;
    }
    if (x >= clean[n - 1].x) {
      lut[i] = Math.round(Math.max(0, Math.min(1, clean[n - 1].y)) * 255);
      continue;
    }

    while (seg < n - 2 && x > clean[seg + 1].x) {
      seg++;
    }

    const h = dx[seg];
    const t = (x - clean[seg].x) / h;
    const t2 = t * t;
    const t3 = t2 * t;

    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;

    const y =
      h00 * clean[seg].y +
      h10 * h * m[seg] +
      h01 * clean[seg + 1].y +
      h11 * h * m[seg + 1];

    lut[i] = Math.round(Math.max(0, Math.min(1, y)) * 255);
  }

  return lut;
}

/**
 * Combines master + R/G/B curves into a 256x1 RGBA8 texture buffer for O(1) GPU lookup.
 */
export function buildCurvesRgbaLut(curves: CurvesValues): Uint8Array {
  const masterLut = evaluateCurveLut256(curves.master);
  const redLut = evaluateCurveLut256(curves.red);
  const greenLut = evaluateCurveLut256(curves.green);
  const blueLut = evaluateCurveLut256(curves.blue);

  const rgba = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const m = masterLut[i];
    rgba[i * 4 + 0] = redLut[m];
    rgba[i * 4 + 1] = greenLut[m];
    rgba[i * 4 + 2] = blueLut[m];
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}
