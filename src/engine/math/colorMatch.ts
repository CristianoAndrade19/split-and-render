import { createDefaultAdjustments } from '../../constants/adjustments';
import type { ClipAdjustments, CurvePoint, MediaAsset } from '../../types/editor';

export interface FrameColorStats {
  meanR: number;
  meanG: number;
  meanB: number;
  meanLuma: number;
  stdLuma: number;
  p05Luma: number;
  p15Luma: number;
  p50Luma: number;
  p85Luma: number;
  p95Luma: number;
  rQ: [number, number, number]; // [p15, p50, p85]
  gQ: [number, number, number]; // [p15, p50, p85]
  bQ: [number, number, number]; // [p15, p50, p85]
  meanSat: number;
  wbWarm: number; // meanR - meanB
  wbTint: number; // (meanR + meanB) * 0.5 - meanG
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / Math.max(1e-5, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function quantileFromHist(hist: Uint32Array, total: number, q: number): number {
  if (total <= 0) return q;
  const target = clamp(q, 0, 1) * (total - 1);
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= target) {
      return i / 255;
    }
  }
  return 1;
}

/**
 * Extracts robust luminance, contrast, white-balance, saturation & RGB quantiles
 * from an RGBA frame buffer, ignoring a 4% border margin to exclude black letterboxes.
 */
export function extractFrameColorStats(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): FrameColorStats {
  const histLAll = new Uint32Array(256);
  const histRAll = new Uint32Array(256);
  const histGAll = new Uint32Array(256);
  const histBAll = new Uint32Array(256);

  const histLMid = new Uint32Array(256);
  const histRMid = new Uint32Array(256);
  const histGMid = new Uint32Array(256);
  const histBMid = new Uint32Array(256);

  const x0 = Math.floor(width * 0.04);
  const x1 = Math.max(x0 + 1, Math.ceil(width * 0.96));
  const y0 = Math.floor(height * 0.04);
  const y1 = Math.max(y0 + 1, Math.ceil(height * 0.96));

  let allCount = 0;
  let allR = 0;
  let allG = 0;
  let allB = 0;
  let allL = 0;
  let allL2 = 0;
  let allSat = 0;

  let midCount = 0;
  let midR = 0;
  let midG = 0;
  let midB = 0;
  let midL = 0;
  let midL2 = 0;
  let midSat = 0;

  for (let y = y0; y < y1; y++) {
    const rowOff = y * width;
    for (let x = x0; x < x1; x++) {
      const idx = (rowOff + x) * 4;
      const a = rgba[idx + 3];
      if (a < 20) continue;

      const ri = rgba[idx];
      const gi = rgba[idx + 1];
      const bi = rgba[idx + 2];
      const r = ri / 255;
      const g = gi / 255;
      const b = bi / 255;
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const li = clamp(Math.round(luma * 255), 0, 255);
      const sat = Math.max(r, g, b) - Math.min(r, g, b);

      allCount++;
      allR += r;
      allG += g;
      allB += b;
      allL += luma;
      allL2 += luma * luma;
      allSat += sat;
      histLAll[li]++;
      histRAll[ri]++;
      histGAll[gi]++;
      histBAll[bi]++;

      if (luma >= 0.015 && luma <= 0.985) {
        midCount++;
        midR += r;
        midG += g;
        midB += b;
        midL += luma;
        midL2 += luma * luma;
        midSat += sat;
        histLMid[li]++;
        histRMid[ri]++;
        histGMid[gi]++;
        histBMid[bi]++;
      }
    }
  }

  const useMid = allCount > 0 && midCount >= allCount * 0.2;
  const count = useMid ? midCount : Math.max(1, allCount);
  const hL = useMid ? histLMid : histLAll;
  const hR = useMid ? histRMid : histRAll;
  const hG = useMid ? histGMid : histGAll;
  const hB = useMid ? histBMid : histBAll;

  const meanR = (useMid ? midR : allR) / count;
  const meanG = (useMid ? midG : allG) / count;
  const meanB = (useMid ? midB : allB) / count;
  const meanLuma = (useMid ? midL : allL) / count;
  const meanL2 = (useMid ? midL2 : allL2) / count;
  const stdLuma = Math.sqrt(Math.max(1e-6, meanL2 - meanLuma * meanLuma));
  const meanSat = (useMid ? midSat : allSat) / count;

  return {
    meanR,
    meanG,
    meanB,
    meanLuma,
    stdLuma,
    p05Luma: quantileFromHist(hL, count, 0.05),
    p15Luma: quantileFromHist(hL, count, 0.15),
    p50Luma: quantileFromHist(hL, count, 0.5),
    p85Luma: quantileFromHist(hL, count, 0.85),
    p95Luma: quantileFromHist(hL, count, 0.95),
    rQ: [
      quantileFromHist(hR, count, 0.15),
      quantileFromHist(hR, count, 0.5),
      quantileFromHist(hR, count, 0.85),
    ],
    gQ: [
      quantileFromHist(hG, count, 0.15),
      quantileFromHist(hG, count, 0.5),
      quantileFromHist(hG, count, 0.85),
    ],
    bQ: [
      quantileFromHist(hB, count, 0.15),
      quantileFromHist(hB, count, 0.5),
      quantileFromHist(hB, count, 0.85),
    ],
    meanSat,
    wbWarm: meanR - meanB,
    wbTint: (meanR + meanB) * 0.5 - meanG,
  };
}

/**
 * Exact JS mirror of Pass 1 shader scalar color/light pipeline (`shaders.ts` steps 1–6 & 10),
 * used to solve residual shadow/highlight/channel-curve offsets cleanly without overshooting.
 */
export function simulatePass1Scalars(
  rIn: number,
  gIn: number,
  bIn: number,
  adj: ClipAdjustments,
): [number, number, number] {
  let r = clamp(rIn, 0, 1);
  let g = clamp(gIn, 0, 1);
  let b = clamp(bIn, 0, 1);

  const uExp = adj.exposure / 50;
  const uBright = adj.brightness / 50;
  const uContr = adj.contrast / 50;
  const uHigh = adj.highlights / 50;
  const uShad = adj.shadows / 50;
  const uTemp = adj.temp / 50;
  const uTint = adj.tint / 50;
  const uSat = adj.saturation / 50;

  if (Math.abs(uExp) > 1e-4) {
    const kExp = Math.pow(2, uExp * 1.85);
    const stepExp = (v: number) => {
      let lin = Math.pow(Math.max(v, 1e-5), 2.2) * kExp;
      lin = lin / (1 + Math.max(0, lin - 0.85) * 0.45);
      return Math.pow(clamp(lin, 1e-5, 1), 1 / 2.2);
    };
    r = stepExp(r);
    g = stepExp(g);
    b = stepExp(b);
  }

  if (Math.abs(uBright) > 1e-4) {
    r = clamp(r + uBright * 0.28, 0, 1);
    g = clamp(g + uBright * 0.28, 0, 1);
    b = clamp(b + uBright * 0.28, 0, 1);
  }

  if (Math.abs(uContr) > 1e-4) {
    const k = uContr >= 0 ? 1 + uContr * 0.85 : 1 + uContr * 0.65;
    r = clamp((r - 0.48) * k + 0.48, 0, 1);
    g = clamp((g - 0.48) * k + 0.48, 0, 1);
    b = clamp((b - 0.48) * k + 0.48, 0, 1);
  }

  if (Math.abs(uHigh) > 1e-4 || Math.abs(uShad) > 1e-4) {
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const shadowMask = Math.pow(Math.max(1e-5, 1 - smoothstep(0, 0.58, l)), 1.35);
    const highMask = Math.pow(Math.max(1e-5, smoothstep(0.42, 1, l)), 1.35);
    const delta = uShad * 0.42 * shadowMask + uHigh * 0.42 * highMask;
    r = clamp(r + delta, 0, 1);
    g = clamp(g + delta, 0, 1);
    b = clamp(b + delta, 0, 1);
  }

  if (Math.abs(uTemp) > 1e-4 || Math.abs(uTint) > 1e-4) {
    const prevL = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = Math.max(0, r + uTemp * 0.2 + uTint * 0.09);
    g = Math.max(0, g - uTint * 0.16);
    b = Math.max(0, b - uTemp * 0.22 - uTint * 0.09);
    const newL = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (newL > 1e-4) {
      const m = 1 + (prevL / newL - 1) * 0.65;
      r *= m;
      g *= m;
      b *= m;
    }
    r = clamp(r, 0, 1);
    g = clamp(g, 0, 1);
    b = clamp(b, 0, 1);
  }

  if (Math.abs(uSat) > 1e-4) {
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const s = 1 + uSat;
    r = clamp(l + (r - l) * s, 0, 1);
    g = clamp(l + (g - l) * s, 0, 1);
    b = clamp(l + (b - l) * s, 0, 1);
  }

  return [r, g, b];
}

function buildMonotonicResidualCurve(
  srcVals: [number, number, number],
  refVals: [number, number, number],
  strength: number,
): CurvePoint[] {
  const xs = [0.15, 0.5, 0.85];
  const pts: CurvePoint[] = [{ x: 0, y: 0 }];
  for (let i = 0; i < 3; i++) {
    const x = clamp(srcVals[i], 0.08 + i * 0.22, 0.92 - (2 - i) * 0.22);
    const rawDelta = clamp(refVals[i] - srcVals[i], -0.12, 0.12) * strength;
    const prevY = pts[pts.length - 1].y;
    const y = clamp(Math.max(prevY + 0.02, x + rawDelta), 0.02, 0.98);
    pts.push({ x: Number(x.toFixed(3)), y: Number(y.toFixed(3)) });
  }
  pts.push({ x: 1, y: 1 });
  // Ensure strict monotonic x & y
  for (let i = 1; i < pts.length - 1; i++) {
    pts[i].x = Math.max(pts[i - 1].x + 0.03, Math.min(pts[i + 1].x - 0.03, pts[i].x));
    pts[i].y = Math.max(pts[i - 1].y + 0.01, Math.min(0.99, pts[i].y));
  }
  if (Math.abs(strength) < 0.005) {
    return [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ];
  }
  void xs;
  return pts;
}

/**
 * Computes shader-calibrated `ClipAdjustments` that match `sourceStats` (e.g. Phone B)
 * closely to `refStats` (e.g. Phone A), scaled by `strength` (`0..1`).
 */
export function computeColorMatchAdjustments(
  sourceStats: FrameColorStats,
  refStats: FrameColorStats,
  strength = 1,
): ClipAdjustments {
  const k = clamp(strength, 0, 1);
  const adj = createDefaultAdjustments();
  if (k <= 0.001) return adj;

  // 1. Exposure (linear luminance ratio at median)
  const srcLin = Math.pow(clamp(sourceStats.p50Luma, 0.03, 0.97), 2.2);
  const refLin = Math.pow(clamp(refStats.p50Luma, 0.03, 0.97), 2.2);
  const expRaw = (Math.log2(refLin / srcLin) / 1.85) * 50 * 0.78;
  adj.exposure = Math.round(clamp(expRaw, -50, 50) * k);

  // 2. Contrast (IQR spread + stdDev ratio calibrated to Pass 1 slope)
  const srcSpread = Math.max(0.05, sourceStats.p85Luma - sourceStats.p15Luma);
  const refSpread = Math.max(0.05, refStats.p85Luma - refStats.p15Luma);
  const iqrRatio = refSpread / srcSpread;
  const stdRatio = refStats.stdLuma / Math.max(0.03, sourceStats.stdLuma);
  const targetSlope = clamp(iqrRatio * 0.65 + stdRatio * 0.35, 0.45, 1.85);
  const slopeCoeff = targetSlope >= 1 ? 0.85 : 0.65;
  const contrastRaw = ((targetSlope - 1) / slopeCoeff) * 50;
  adj.contrast = Math.round(clamp(contrastRaw, -45, 50) * k);

  // Simulate exposure + contrast on source median before computing brightness
  const [medAfterEC] = simulatePass1Scalars(
    sourceStats.p50Luma,
    sourceStats.p50Luma,
    sourceStats.p50Luma,
    adj,
  );
  const remMedDelta = refStats.p50Luma - medAfterEC;
  adj.brightness = Math.round(clamp((remMedDelta / 0.28) * 50 * 0.85, -35, 35) * k);

  // 3. Shadows & Highlights from residual p15 and p85 luma deltas
  const [p15AfterECB] = simulatePass1Scalars(
    sourceStats.p15Luma,
    sourceStats.p15Luma,
    sourceStats.p15Luma,
    adj,
  );
  const [p85AfterECB] = simulatePass1Scalars(
    sourceStats.p85Luma,
    sourceStats.p85Luma,
    sourceStats.p85Luma,
    adj,
  );
  const shadRaw = ((refStats.p15Luma - p15AfterECB) / (0.42 * 0.55)) * 50;
  const highRaw = ((refStats.p85Luma - p85AfterECB) / (0.42 * 0.55)) * 50;
  adj.shadows = Math.round(clamp(shadRaw, -50, 50) * k);
  adj.highlights = Math.round(clamp(highRaw, -50, 50) * k);

  // 4. White Balance: Warmth (temp) & Green-Magenta (tint)
  const warmDelta = refStats.wbWarm - sourceStats.wbWarm;
  const tintDelta = refStats.wbTint - sourceStats.wbTint;
  adj.temp = Math.round(clamp((warmDelta / 0.42) * 50, -50, 50) * k);
  adj.tint = Math.round(clamp((tintDelta / 0.25) * 50, -50, 50) * k);

  // 5. Saturation ratio
  const satRatio = refStats.meanSat / Math.max(0.03, sourceStats.meanSat);
  adj.saturation = Math.round(clamp((satRatio - 1) * 50, -45, 50) * k);

  // 6. Residual per-channel RGB curves after full scalar pass (handles camera sensor tint shifts across shadows/mids/highlights)
  const postQ0 = simulatePass1Scalars(
    sourceStats.rQ[0],
    sourceStats.gQ[0],
    sourceStats.bQ[0],
    { ...adj, exposure: Math.round(adj.exposure), contrast: Math.round(adj.contrast) },
  );
  const postQ1 = simulatePass1Scalars(
    sourceStats.rQ[1],
    sourceStats.gQ[1],
    sourceStats.bQ[1],
    adj,
  );
  const postQ2 = simulatePass1Scalars(
    sourceStats.rQ[2],
    sourceStats.gQ[2],
    sourceStats.bQ[2],
    adj,
  );

  adj.curves.red = buildMonotonicResidualCurve(
    [postQ0[0], postQ1[0], postQ2[0]],
    refStats.rQ,
    k * 0.85,
  );
  adj.curves.green = buildMonotonicResidualCurve(
    [postQ0[1], postQ1[1], postQ2[1]],
    refStats.gQ,
    k * 0.85,
  );
  adj.curves.blue = buildMonotonicResidualCurve(
    [postQ0[2], postQ1[2], postQ2[2]],
    refStats.bQ,
    k * 0.85,
  );

  return adj;
}

/**
 * Samples a single frame from a video or image MediaAsset on a small offscreen 160x160 canvas
 * and extracts its color stats + miniature preview thumbnail without leaking decoder resources.
 */
export async function sampleMediaFrameColorStats(
  asset: MediaAsset,
  sourceTimeSec: number,
): Promise<{ stats: FrameColorStats; previewUrl: string } | null> {
  if (typeof document === 'undefined') return null;

  const canvas = document.createElement('canvas');
  const targetSize = 160;
  let drawW = targetSize;
  let drawH = targetSize;

  if (asset.kind === 'image') {
    const img = await new Promise<HTMLImageElement | null>((resolve) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => resolve(null);
      el.src = asset.objectUrl;
    });
    if (!img || img.naturalWidth <= 0) return null;
    const aspect = img.naturalWidth / Math.max(1, img.naturalHeight);
    if (aspect >= 1) drawH = Math.max(32, Math.round(targetSize / aspect));
    else drawW = Math.max(32, Math.round(targetSize * aspect));
    canvas.width = drawW;
    canvas.height = drawH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, drawW, drawH);
    const data = ctx.getImageData(0, 0, drawW, drawH);
    const stats = extractFrameColorStats(data.data, drawW, drawH);
    const previewUrl = canvas.toDataURL('image/jpeg', 0.72);
    return { stats, previewUrl };
  }

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  if (asset.objectUrl.startsWith('http')) {
    video.crossOrigin = 'anonymous';
  }
  video.src = asset.objectUrl;

  try {
    await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.removeEventListener('loadedmetadata', onMeta);
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('loadeddata', onData);
        video.removeEventListener('error', onErr);
        resolve(ok);
      };
      const onSeeked = () => {
        if (video.readyState >= 2) done(true);
      };
      const onData = () => {
        if (video.readyState >= 2) done(true);
      };
      const onMeta = () => {
        const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : asset.duration;
        const clamped = Math.max(0.02, Math.min(Math.max(0.02, dur - 0.05), sourceTimeSec));
        try {
          video.currentTime = clamped;
        } catch {
          done(false);
        }
      };
      const onErr = () => done(false);
      const timer = window.setTimeout(() => done(video.readyState >= 2), 2500);
      video.addEventListener('loadedmetadata', onMeta);
      video.addEventListener('seeked', onSeeked);
      video.addEventListener('loadeddata', onData);
      video.addEventListener('error', onErr);
      video.load();
    });

    if (video.readyState < 2 || video.videoWidth <= 0) return null;
    const aspect = video.videoWidth / Math.max(1, video.videoHeight);
    if (aspect >= 1) drawH = Math.max(32, Math.round(targetSize / aspect));
    else drawW = Math.max(32, Math.round(targetSize * aspect));
    canvas.width = drawW;
    canvas.height = drawH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, drawW, drawH);
    const data = ctx.getImageData(0, 0, drawW, drawH);
    const stats = extractFrameColorStats(data.data, drawW, drawH);
    const previewUrl = canvas.toDataURL('image/jpeg', 0.72);
    return { stats, previewUrl };
  } finally {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {
      // ignore
    }
  }
}
