import { describe, expect, it } from 'vitest';
import { createDefaultAdjustments, createDefaultCurves } from '../../constants/adjustments';
import type { TimelineClip } from '../../types/editor';
import {
  computeExportDimensions,
  estimateExportSizeMB,
  getBitrateBps,
} from '../export/VideoExporter';
import { buildCurvesRgbaLut, evaluateCurveLut256 } from '../math/curvesLut';
import {
  computeClipAnimationPose,
  getClipDuration,
  getTotalTimelineDuration,
  mergeAdjustments,
  recomputeTimelineStarts,
  splitClipAtPlayhead,
  trimClipEdge,
} from '../math/timelineOps';

function makeClip(id: string, duration = 4): TimelineClip {
  return {
    id,
    mediaId: 'm1',
    name: 'Clip',
    sourceDuration: duration,
    trimStart: 0,
    trimEnd: duration,
    timelineStart: 0,
    speed: 1,
    volume: 1,
    muted: false,
    mirrorH: false,
    rotation: 0,
    scaleMode: 'fit',
    adjustments: createDefaultAdjustments(),
    animation: {
      inType: 'none',
      inDuration: 0.5,
      outType: 'none',
      outDuration: 0.5,
    },
  };
}

describe('timelineOps', () => {
  it('splits a clip accurately at playhead, preserving adjustments and splitting animations', () => {
    const c1 = makeClip('c1', 4);
    c1.adjustments.brightness = 25;
    c1.adjustments.hsl.cyan.saturation = 40;
    c1.animation = { inType: 'fade', inDuration: 0.8, outType: 'fade', outDuration: 0.6 };

    let nextId = 1;
    const res = splitClipAtPlayhead([c1], 'c1', 1.5, () => `c_${++nextId}`);
    expect(res).not.toBeNull();
    expect(res!.clips).toHaveLength(2);

    const [left, right] = res!.clips;
    expect(left.trimStart).toBe(0);
    expect(left.trimEnd).toBeCloseTo(1.5, 4);
    expect(left.timelineStart).toBe(0);
    expect(left.adjustments.brightness).toBe(25);
    expect(left.animation.inType).toBe('fade');
    expect(left.animation.outType).toBe('none');

    expect(right.trimStart).toBeCloseTo(1.5, 4);
    expect(right.trimEnd).toBe(4);
    expect(right.timelineStart).toBeCloseTo(1.5, 4);
    expect(right.adjustments.hsl.cyan.saturation).toBe(40);
    expect(right.animation.inType).toBe('none');
    expect(right.animation.outType).toBe('fade');
    expect(getTotalTimelineDuration(res!.clips)).toBeCloseTo(4, 4);
  });

  it('rejects split when too close to clip edges (< 0.1s)', () => {
    const c1 = makeClip('c1', 4);
    expect(splitClipAtPlayhead([c1], 'c1', 0.05, () => 'c2')).toBeNull();
    expect(splitClipAtPlayhead([c1], 'c1', 3.95, () => 'c2')).toBeNull();
  });

  it('trims clip edges safely and ripples subsequent clips', () => {
    const c1 = makeClip('c1', 4);
    const c2 = makeClip('c2', 3);
    const initial = recomputeTimelineStarts([c1, c2]);

    const afterStartTrim = trimClipEdge(initial, 'c1', 'start', 1.0);
    expect(afterStartTrim[0].trimStart).toBeCloseTo(1.0, 4);
    expect(getClipDuration(afterStartTrim[0])).toBeCloseTo(3.0, 4);
    expect(afterStartTrim[1].timelineStart).toBeCloseTo(3.0, 4);

    const afterEndTrim = trimClipEdge(afterStartTrim, 'c1', 'end', -1.0);
    expect(afterEndTrim[0].trimEnd).toBeCloseTo(3.0, 4);
    expect(getClipDuration(afterEndTrim[0])).toBeCloseTo(2.0, 4);
    expect(afterEndTrim[1].timelineStart).toBeCloseTo(2.0, 4);
  });

  it('computes fade-in and fade-out animation poses cleanly', () => {
    const c = makeClip('c1', 4);
    c.animation = { inType: 'fade', inDuration: 1.0, outType: 'fade', outDuration: 1.0 };

    const atStart = computeClipAnimationPose(c, 0);
    expect(atStart.opacity).toBeCloseTo(0, 4);
    expect(atStart.audioGain).toBeCloseTo(0, 4);

    const atMid = computeClipAnimationPose(c, 2.0);
    expect(atMid.opacity).toBeCloseTo(1, 4);
    expect(atMid.audioGain).toBeCloseTo(1, 4);

    const atEnd = computeClipAnimationPose(c, 4.0);
    expect(atEnd.opacity).toBeCloseTo(0, 4);
    expect(atEnd.audioGain).toBeCloseTo(0, 4);
  });

  it('merges clip and global adjustments with clamping', () => {
    const clipAdj = createDefaultAdjustments();
    const globalAdj = createDefaultAdjustments();
    clipAdj.brightness = 35;
    globalAdj.brightness = 30;
    globalAdj.contrast = -20;

    const merged = mergeAdjustments(clipAdj, globalAdj, true);
    expect(merged.brightness).toBe(50); // clamped
    expect(merged.contrast).toBe(-20);
  });
});

describe('curvesLut', () => {
  it('produces exact linear identity LUT for default curves', () => {
    const curves = createDefaultCurves();
    const rgba = buildCurvesRgbaLut(curves);
    expect(rgba).toHaveLength(256 * 4);
    for (let i = 0; i < 256; i++) {
      expect(rgba[i * 4 + 0]).toBe(i);
      expect(rgba[i * 4 + 1]).toBe(i);
      expect(rgba[i * 4 + 2]).toBe(i);
      expect(rgba[i * 4 + 3]).toBe(255);
    }
  });

  it('keeps S-curve monotonic and bounded in [0..255]', () => {
    const lut = evaluateCurveLut256([
      { x: 0, y: 0 },
      { x: 0.25, y: 0.15 },
      { x: 0.75, y: 0.85 },
      { x: 1, y: 1 },
    ]);
    expect(lut[0]).toBe(0);
    expect(lut[255]).toBe(255);
    for (let i = 1; i < 256; i++) {
      expect(lut[i]).toBeGreaterThanOrEqual(lut[i - 1]);
      expect(lut[i]).toBeLessThanOrEqual(255);
    }
  });
});

describe('VideoExporter dimensions and bitrate', () => {
  it('computes even 1080p dimensions for portrait and landscape aspects', () => {
    expect(computeExportDimensions(9 / 16, '1080p')).toEqual({ width: 1080, height: 1920 });
    expect(computeExportDimensions(16 / 9, '1080p')).toEqual({ width: 1920, height: 1080 });
    expect(computeExportDimensions(1, '720p')).toEqual({ width: 720, height: 720 });
  });

  it('computes high-bitrate targets for 1080p 60fps and estimates size', () => {
    const highSettings = {
      resolution: '1080p' as const,
      fps: 60 as const,
      bitratePreset: 'high' as const,
      customBitrateMbps: 32,
    };
    expect(getBitrateBps(highSettings)).toBe(32_000_000);
    expect(estimateExportSizeMB(8, highSettings)).toBeGreaterThan(30);
  });
});
