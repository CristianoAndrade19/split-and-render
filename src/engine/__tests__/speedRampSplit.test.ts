import { describe, expect, it } from 'vitest';
import { SPEED_RAMP_PRESETS } from '../math/speedRamp';
import { resamplePcmVarispeed } from '../audio/varispeedResampler';
import {
  getClipDuration,
  getTotalTimelineDuration,
  normalizeClip,
  resolveClipSourceTime,
  splitClipAtPlayhead,
} from '../math/timelineOps';
import type { SpeedRampPoint } from '../../types/editor';

function makeClip(points: SpeedRampPoint[], reversed = false, span = 10) {
  return normalizeClip({
    id: 'original', mediaId: 'media', name: 'Ramp', sourceDuration: span + 4,
    trimStart: 2, trimEnd: span + 2, timelineStart: 0, reversed,
    speedRamp: { enabled: true, preset: 'custom', points },
  });
}

describe('splitting retimed clips without changing the edit', () => {
  for (const reversed of [false, true]) {
    for (const preset of SPEED_RAMP_PRESETS) {
      it(`preserves every sampled source position and speed: ${preset.id}, reverse=${reversed}`, () => {
        const clip = makeClip(preset.points, reversed);
        const original = structuredClone(clip);
        const duration = getClipDuration(clip);
        const splitTime = duration * 0.37;
        const result = splitClipAtPlayhead([clip], clip.id, splitTime, () => 'right')!;
        const [left, right] = result.clips;
        expect(getClipDuration(left)).toBeCloseTo(splitTime, 8);
        expect(right.timelineStart).toBeCloseTo(splitTime, 8);
        expect(getTotalTimelineDuration(result.clips)).toBeCloseTo(duration, 8);
        for (let i = 0; i <= 100; i++) {
          const t = duration * i / 100;
          const part = t < splitTime ? left : right;
          const actual = resolveClipSourceTime(part, t - part.timelineStart);
          const expected = resolveClipSourceTime(clip, t);
          expect(actual.sourceTime).toBeCloseTo(expected.sourceTime, 8);
          expect(actual.instantSpeed).toBeCloseTo(expected.instantSpeed, 8);
        }
        expect(clip).toEqual(original);
        expect(left.speedRamp.points).not.toBe(right.speedRamp.points);
      });
    }
  }

  it('keeps a cut at 4.621 seconds at that position instead of moving it to 3.081', () => {
    const clip = makeClip([{ t: 0, speed: 0.5 }, { t: 1, speed: 2 }]);
    const t = getClipDuration(clip) / 2;
    const result = splitClipAtPlayhead([clip], clip.id, t, () => 'right')!;
    expect(t).toBeCloseTo(4.6209812037, 8);
    expect(result.clips[1].timelineStart).toBeCloseTo(t, 8);
  });

  it('preserves slow-motion segments whose source span is shorter than 50 ms', () => {
    const clip = makeClip([{ t: 0, speed: 0.2 }, { t: 1, speed: 0.2 }], false, 0.08);
    const result = splitClipAtPlayhead([clip], clip.id, 0.15, () => 'right')!;
    expect(getClipDuration(result.clips[0])).toBeCloseTo(0.15, 8);
    expect(getClipDuration(result.clips[1])).toBeCloseTo(0.25, 8);
    expect(getTotalTimelineDuration(result.clips)).toBeCloseTo(0.4, 8);
    for (const part of result.clips) {
      const audio = resamplePcmVarispeed({
        srcChannels: [new Float32Array(30_000)], srcSampleRate: 8000, outSampleRate: 8000,
        trimStart: part.trimStart, trimEnd: part.trimEnd, speed: part.speed, speedRamp: part.speedRamp,
      });
      expect(audio.duration).toBeCloseTo(getClipDuration(part), 8);
    }
  });

  it('supports repeated cuts across a multi-segment reversed ramp', () => {
    const clip = makeClip(SPEED_RAMP_PRESETS.find((p) => p.id === 'montage')!.points, true);
    const duration = getClipDuration(clip);
    let id = 0;
    const first = splitClipAtPlayhead([clip], clip.id, duration * 0.3, () => `part-${++id}`)!;
    const second = splitClipAtPlayhead(first.clips, first.rightClipId, duration * 0.7, () => `part-${++id}`)!;
    expect(second.clips[2].timelineStart).toBeCloseTo(duration * 0.7, 8);
    for (const part of second.clips) {
      for (const fraction of [0, 0.2, 0.5, 0.9, 1]) {
        const local = getClipDuration(part) * fraction;
        expect(resolveClipSourceTime(part, local).sourceTime).toBeCloseTo(
          resolveClipSourceTime(clip, part.timelineStart + local).sourceTime, 8,
        );
      }
    }
  });

  it.each([false, true])('preserves frozen-image timing with speed ramps, reverse=%s', (reversed) => {
    const clip = { ...makeClip([{ t: 0, speed: 0.5 }, { t: 1, speed: 2 }], reversed), isFreezeFrame: true };
    const duration = getClipDuration(clip);
    const result = splitClipAtPlayhead([clip], clip.id, duration / 2, () => 'right')!;
    expect(result.clips[1].timelineStart).toBeCloseTo(duration / 2, 8);
    expect(getTotalTimelineDuration(result.clips)).toBeCloseTo(duration, 8);
    for (const part of result.clips) {
      expect(part.isFreezeFrame).toBe(true);
      expect(resolveClipSourceTime(part, 0.1).sourceTime).toBe(0);
    }
  });
});
