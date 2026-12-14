import { describe, expect, it } from 'vitest';
import { createDefaultAdjustments } from '../../constants/adjustments';
import type { Project, TimelineClip } from '../../types/editor';
import {
  createDefaultCanvasBackground, createDefaultCrop, createDefaultMask,
  findActiveTransitionAtTime, findClipAtTime, getClipDuration,
  getEffectiveAdjustmentsAtTime, recomputeTimelineStarts,
} from '../math/timelineOps';
import { createDefaultSpeedRamp } from '../math/speedRamp';
import {
  AdaptivePreviewQuality, PreparedPreviewTimeline, PreviewAdjustmentCache, PreviewFramePacer,
  PreviewTextureUploadCache, PreviewTimingSamples,
} from '../playback/previewPerformance';
import { getPreviewSourceBounds } from '../playback/previewRouting';

function fixture(): Project {
  const clip: TimelineClip = {
    id: 'clip', mediaId: 'video', name: 'Video', sourceDuration: 12,
    trimStart: 0, trimEnd: 12, timelineStart: 0, speed: 1,
    speedRamp: createDefaultSpeedRamp(), reversed: false, isFreezeFrame: false,
    volume: 1, muted: false, mirrorH: false, mirrorV: false, rotation: 0,
    scaleMode: 'fit', crop: createDefaultCrop(), mask: createDefaultMask(),
    keyframes: [], adjustments: { ...createDefaultAdjustments(), brightness: 9 },
    animation: { inType: 'none', inDuration: 0.5, outType: 'none', outDuration: 0.5 },
  };
  return {
    id: 'p', name: 'P', createdAt: 0, updatedAt: 0, clips: [clip],
    aspectRatio: '9:16', canvasBackground: createDefaultCanvasBackground(),
    overlayClips: [], audioClips: [], textClips: [],
    adjustmentClips: [
      { id: 'a', name: 'A', timelineStart: 2, duration: 3,
        adjustments: { ...createDefaultAdjustments(), exposure: 12 },
        effectPreset: 'retro-vhs', mask: { ...createDefaultMask(), type: 'radial' } },
      { id: 'b', name: 'B', timelineStart: 3, duration: 3,
        adjustments: { ...createDefaultAdjustments(), saturation: -10 },
        effectPreset: 'noir-grain', mask: createDefaultMask(), ignoreBakedClips: true },
    ],
    hasGlobalAdjustmentLayer: true, globalAdjustments: { ...createDefaultAdjustments(), contrast: 14 },
    globalMask: createDefaultMask(), globalMuted: false,
    exportSettings: { resolution: '1080p', fps: 60, bitratePreset: 'recommended', customBitrateMbps: 20 },
  };
}

describe('prepared main-track lookup', () => {
  it('matches the uncached evaluator across cuts, transitions, ramps, reverse and freeze frames', () => {
    const clips = recomputeTimelineStarts(Array.from({ length: 24 }, (_, index) => ({
      ...fixture().clips[0], id: `c${index}`, speed: index % 3 + 0.5,
      reversed: index % 4 === 0, isFreezeFrame: index % 7 === 0,
      speedRamp: { ...createDefaultSpeedRamp(), enabled: index % 3 === 0,
        points: [{ t: 0, speed: 0.5 }, { t: 0.5, speed: 2 }, { t: 1, speed: 1 }] },
      transitionOut: { type: 'dissolve' as const, duration: index % 2 ? 0.6 : 2 },
    })));
    const prepared = new PreparedPreviewTimeline(clips);
    const times = [-1, 0, prepared.duration, prepared.duration + 0.049, prepared.duration + 0.051];
    for (const clip of clips) {
      const end = clip.timelineStart + getClipDuration(clip);
      times.push(clip.timelineStart, clip.timelineStart + 0.1, end - 0.3, end - 0.001, end, end + 0.2);
    }
    for (const time of times.reverse()) {
      expect(prepared.findClip(time)).toEqual(findClipAtTime(clips, time));
      expect(prepared.findTransition(time)).toEqual(findActiveTransitionAtTime(clips, time));
    }
  });

  it('preserves irregular-track fallbacks and avoids walking 1000 inactive clips each frame', () => {
    const base = fixture().clips[0];
    for (const starts of [[2, 20, 40], [20, 0, 10], [0, 5, 15]]) {
      const clips = starts.map((timelineStart, index) => ({ ...base, id: String(index), timelineStart }));
      const prepared = new PreparedPreviewTimeline(clips);
      for (const time of [0, 5, 12, 15, 25, 50, 52.04, 53]) {
        expect(prepared.findClip(time)).toEqual(findClipAtTime(clips, time));
        expect(prepared.findTransition(time)).toEqual(findActiveTransitionAtTime(clips, time));
      }
    }
    let inactiveReads = 0;
    const clips = Array.from({ length: 1000 }, (_, index) => ({
      ...base, id: String(index), timelineStart: index * 12,
      get trimEnd() { if (index < 999) inactiveReads++; return 12; },
    }));
    const prepared = new PreparedPreviewTimeline(clips);
    inactiveReads = 0;
    for (let i = 0; i < 60; i++) {
      const time = 999 * 12 + i / 60;
      expect(prepared.findClip(time)?.index).toBe(999);
      expect(prepared.findTransition(time)).toBeNull();
    }
    expect(inactiveReads).toBe(0);
  });
});

describe('preview grade cache', () => {
  it('preserves graded frames through music-only edits and save snapshots', () => {
    const project = fixture();
    const cache = new PreviewAdjustmentCache();
    const first = cache.get(project.clips[0], project, 4);
    for (let i = 0; i < 20; i++) {
      const changed = { ...project, audioClips: [...project.audioClips], updatedAt: i, globalMuted: Boolean(i % 2) };
      expect(cache.get(project.clips[0], changed, 4)).toBe(first);
    }
    const maskChange = { ...project, globalMask: { ...project.globalMask, type: 'radial' as const } };
    expect(cache.get(project.clips[0], maskChange, 4)).not.toBe(first);
    const disabled = { ...project, hasGlobalAdjustmentLayer: false };
    expect(cache.get(project.clips[0], disabled, 4)).toEqual(getEffectiveAdjustmentsAtTime(project.clips[0], disabled, 4));
  });

  it('reuses one merged grade for repeated frames in the same layer window', () => {
    const project = fixture();
    const cache = new PreviewAdjustmentCache();
    const first = cache.get(project.clips[0], project, 3.2);
    for (let i = 0; i < 120; i++) {
      expect(cache.get(project.clips[0], project, 3.2 + i / 120)).toBe(first);
    }
    expect(first).toEqual(getEffectiveAdjustmentsAtTime(project.clips[0], project, 4));
  });

  it('preserves inclusive layer boundaries, reverse seeks and baked-clip rules', () => {
    const project = fixture();
    const cache = new PreviewAdjustmentCache();
    for (const baked of [false, true]) {
      const version = { ...project, clips: [{ ...project.clips[0], hasBakedEffects: baked }] };
      for (const time of [1, 2 - 1e-4, 2, 3, 5, 5 + 1e-4, 5.001, 6.001, 3, 1]) {
        expect(cache.get(version.clips[0], version, time))
          .toEqual(getEffectiveAdjustmentsAtTime(version.clips[0], version, time));
      }
    }
  });

  it('invalidates when the immutable project changes and keeps transition clips independent', () => {
    const project = fixture();
    const cache = new PreviewAdjustmentCache();
    const first = cache.get(project.clips[0], project, 4);
    const otherClip = { ...project.clips[0], id: 'incoming', adjustments: createDefaultAdjustments() };
    expect(cache.get(otherClip, project, 4).adjustments.brightness).toBe(0);
    expect(cache.get(project.clips[0], project, 4)).toBe(first);
    const changed = { ...project, globalAdjustments: { ...project.globalAdjustments, brightness: 18 } };
    expect(cache.get(project.clips[0], changed, 4).adjustments.brightness).toBe(27);
    cache.clear();
    expect(cache.get(project.clips[0], changed, 4)).not.toBe(first);
  });
});

describe('decoded-frame upload cache', () => {
  it('uploads 30 decoded frames only once across 60 animated render passes', () => {
    const cache = new PreviewTextureUploadCache<object, object>();
    const texture = {};
    const video = {};
    let uploads = 0;
    for (let raf = 0; raf < 60; raf++) {
      const decodedFrame = Math.floor(raf / 2);
      if (!cache.matches(texture, video, decodedFrame, 360, 640, 'direct')) {
        uploads++;
        cache.record(texture, video, decodedFrame, 360, 640, 'direct');
      }
    }
    expect(uploads).toBe(30);
  });

  it('invalidates on source/size/path changes and never freezes mutable canvases', () => {
    const cache = new PreviewTextureUploadCache<object, object>();
    const texture = {};
    const video = {};
    cache.record(texture, video, 3, 360, 640, 'direct');
    expect(cache.matches(texture, {}, 3, 360, 640, 'direct')).toBe(false);
    expect(cache.matches(texture, video, 3, 180, 320, 'direct')).toBe(false);
    expect(cache.matches(texture, video, 3, 360, 640, 'staging')).toBe(false);
    expect(cache.matches({}, video, 3, 360, 640, 'direct')).toBe(false);
    cache.record(texture, video, undefined, 360, 640, 'direct');
    expect(cache.matches(texture, video, undefined, 360, 640, 'direct')).toBe(false);
    expect(cache.matches(texture, video, 3, 360, 640, 'direct')).toBe(false);
  });
});

describe('adaptive preview quality', () => {
  it('draws 30 frames across 60 RAF ticks with 5ms CPU cost at pressure level 2', () => {
    const quality = new AdaptivePreviewQuality();
    for (let i = 0; i < 80; i++) quality.observe(30, 40, i * 40);
    expect(quality.level).toBe(2);
    const pacer = new PreviewFramePacer();
    let rendered = 0;
    for (let tick = 0; tick < 60; tick++) {
      const startedAt = 4000 + tick * (1000 / 60);
      if (!pacer.shouldRender(startedAt, quality.minFrameIntervalMs)) continue;
      rendered++;
      pacer.recordDraw(5, startedAt + 5);
      quality.observe(5, 1000 / 60, startedAt + 5);
    }
    expect(rendered).toBe(30);
    expect(quality.level).toBe(2);
  });

  it('does not oscillate on isolated spikes, lowers sustained load and restores slowly', () => {
    const quality = new AdaptivePreviewQuality();
    quality.observe(2, 16.7, 0);
    quality.observe(45, 80, 80);
    expect(quality.level).toBe(0);
    for (let i = 1; i <= 80; i++) quality.observe(30, 40, i * 40);
    expect(quality.level).toBe(2);
    expect(quality.minFrameIntervalMs).toBeCloseTo(1000 / 30);
    for (let i = 1; i <= 40; i++) quality.observe(2, 16.7, 3200 + i * 16.7);
    expect(quality.level).toBe(2);
    for (let i = 41; i <= 420; i++) quality.observe(2, 16.7, 3200 + i * 16.7);
    expect(quality.level).toBe(0);
  });

  it('accepts a healthy 30Hz display and ignores tab-resume gaps', () => {
    const quality = new AdaptivePreviewQuality();
    for (let i = 0; i < 180; i++) quality.observe(3, 1000 / 30, i * 1000 / 30);
    expect(quality.level).toBe(0);
    for (let i = 0; i < 30; i++) quality.observe(50, 5000, 6000 + i * 5000);
    expect(quality.level).toBe(0);
  });

  it('reduces all live shader bounds while pause retains detail at any pressure', () => {
    for (const webkit of [false, true]) {
      const normal = getPreviewSourceBounds(true, false, webkit, 0);
      const overloaded = getPreviewSourceBounds(true, false, webkit, 2);
      expect(overloaded.maxShort * overloaded.maxLong).toBeLessThan(normal.maxShort * normal.maxLong * 0.35);
      expect(getPreviewSourceBounds(false, true, webkit, 2)).toEqual({ maxShort: 480, maxLong: 854 });
    }
  });
});

it('reports bounded rolling CPU and RAF percentiles without retaining an entire session', () => {
  const samples = new PreviewTimingSamples();
  for (let i = 1; i <= 120; i++) samples.record(i, 16.7);
  expect(samples.summary()).toMatchObject({ samples: 120, renderCpuP50Ms: 60, renderCpuP95Ms: 114, rafGapP95Ms: 16.7 });
  for (let i = 0; i < 120; i++) samples.record(2, 33.3);
  expect(samples.summary()).toMatchObject({ samples: 120, renderCpuP95Ms: 2, rafGapP95Ms: 33.3 });
});
