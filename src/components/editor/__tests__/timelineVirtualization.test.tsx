import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultAdjustments } from '../../../constants/adjustments';
import {
  assignTimelineLanes, createDefaultAudioDucking, createDefaultCanvasBackground,
  createDefaultCrop, createDefaultMask, getClipDuration,
} from '../../../engine/math/timelineOps';
import { createDefaultSpeedRamp } from '../../../engine/math/speedRamp';
import type { PlaybackController } from '../../../engine/playback/PlaybackController';
import type { Project, TimelineClip } from '../../../types/editor';
import { Timeline } from '../Timeline';
import {
  createTimelineIntervalIndex, getVisibleReorderIndices, getVisibleTimelineCells,
  getVisibleTimelineLanes, resolveTimelineRenderWindow,
} from '../timelineVirtualization';

// Server rendering exercises the real JSX; only the external store subscription is replaced.
const fixture = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
vi.mock('../../../store/useEditorStore', () => ({
  useEditorStore: (selector: (state: Record<string, unknown>) => unknown) => selector(fixture.state),
  getActiveProjectFromStore: (state: Record<string, unknown>) => state.project,
}));

const clip = (id: string, start: number, duration = 5) => ({ id, timelineStart: start, duration });

describe('timeline viewport windows', () => {
  it('keeps React idle between overscan boundaries while covering every playback frame', () => {
    let current = resolveTimelineRenderWindow(null, 0, 1000, 100);
    let changes = 0;
    for (let frame = 0; frame < 120 * 60; frame++) {
      const time = frame / 60;
      const next = resolveTimelineRenderWindow(current, time, 1000, 100);
      if (next !== current) changes++;
      current = next;
      expect(current.start).toBeLessThanOrEqual(time - 5);
      expect(current.end).toBeGreaterThanOrEqual(time + 5);
    }
    expect(changes).toBeGreaterThan(10);
    expect(changes).toBeLessThan(25);
  });

  it('immediately follows distant seeks, reverse seeks, zoom and resize', () => {
    const initial = resolveTimelineRenderWindow(null, 10, 390, 80);
    expect(resolveTimelineRenderWindow(initial, 10.2, 390, 80)).toBe(initial);
    for (const [time, width, scale] of [[500, 390, 80], [0, 390, 80], [10, 390, 0.25], [10, 390, 300], [10, 1400, 80]]) {
      const next = resolveTimelineRenderWindow(initial, time, width, scale);
      expect(next).not.toBe(initial);
      expect(next.start).toBeLessThan(time - width / scale / 2);
      expect(next.end).toBeGreaterThan(time + width / scale / 2);
    }
  });
});

describe('indexed timeline tracks', () => {
  it('matches a full overlap scan, preserving original order and long enclosing intervals', () => {
    const items = Array.from({ length: 2000 }, (_, i) => clip(String(i), (i * 137) % 2000, i % 97 + 0.1));
    items.push(clip('long', 0, 5000));
    const index = createTimelineIntervalIndex(items, (item) => item.duration);
    for (const [start, end] of [[-10, 0], [107, 108], [380, 390], [2100, 2400], [5001, 6000]]) {
      const found = index.query(start, end, { first: 0, last: 0 });
      const expected = items.filter((item) => item.timelineStart <= end && item.timelineStart + item.duration >= start);
      expect(found.map((entry) => entry.item)).toEqual(expected);
      expect(found.map((entry) => entry.index)).toEqual(expected.map((item) => items.indexOf(item)));
    }
  });

  it('keeps original lane positions and renders only vertically visible overlapping layers', () => {
    const items = Array.from({ length: 2000 }, (_, i) => clip(String(i), 0, 100));
    const lanes = assignTimelineLanes(items.map((item) => ({ id: item.id, start: 0, end: 100 })));
    const index = createTimelineIntervalIndex(items, (item) => item.duration, lanes.laneById);
    const range = getVisibleTimelineLanes(66, lanes.laneCount, 32000, 32300);
    const found = index.query(40, 50, range);
    expect(found.length).toBeLessThanOrEqual(11);
    expect(found.every((entry) => entry.lane * 32 + 66 <= 32300 && entry.lane * 32 + 66 + 28 > 32000)).toBe(true);
    expect(found[0].index).toBeGreaterThan(990);
    expect(index.query(0, 1, getVisibleTimelineLanes(1000, 1, 0, 300))).toEqual([]);
  });

  it('retains the pointer owner through moves and trims outside either viewport without pinning the whole selection', () => {
    const items = [clip('selected', 0), clip('dragging', 500), clip('visible', 10)];
    const lanes = { selected: 0, dragging: 800, visible: 0 };
    let index = createTimelineIntervalIndex(items, (item) => item.duration, lanes);
    const query = () => index.query(8, 20, { first: 0, last: 2 }, 'dragging');
    expect(query().map((entry) => entry.item.id)).toEqual(['dragging', 'visible']);
    items[1] = clip('dragging', 1000, 0.05); // Live drag/trim rebuilds the index, retains the same ID.
    index = createTimelineIntervalIndex(items, (item) => item.duration, lanes);
    expect(query()[0].item).toBe(items[1]);
    expect(index.query(8, 20, { first: 0, last: 2 }).map((entry) => entry.item.id)).toEqual(['visible']);
    expect(index.query(8, 20, { first: 0, last: 2 }, 'visible')).toHaveLength(1);
  });

  it('uses retimed clip duration for visibility and keeps exact cut boundaries reachable', () => {
    const project = makeProject(2);
    const slow = { ...project.clips[0], speed: 0.25 };
    const fast = { ...project.clips[1], speed: 4, timelineStart: 20 };
    const index = createTimelineIntervalIndex([slow, fast], getClipDuration);
    expect(index.query(19, 20, { first: 0, last: 0 }).map((entry) => entry.item.id)).toEqual(['video-0', 'video-1']);
    expect(index.query(21.3, 25, { first: 0, last: 0 })).toEqual([]);
  });
});

describe('filmstrip, waveform and reorder virtualization', () => {
  it('slices hour-long filmstrips and dense waveforms to the visible pixels with stable positions', () => {
    const width = 3600 * 300;
    const thumbs = getVisibleTimelineCells(100, width, Math.ceil(width / 42), 500000, 501200);
    const wave = getVisibleTimelineCells(100, width, Math.floor(width / 4), 500000, 501200);
    expect(thumbs.length).toBeLessThan(31);
    expect(wave.length).toBeLessThanOrEqual(302);
    expect(thumbs[0].left + 100).toBeLessThanOrEqual(500000);
    expect(thumbs.at(-1)!.left + thumbs.at(-1)!.width + 100).toBeGreaterThanOrEqual(501200);
    const moved = getVisibleTimelineCells(100, width, Math.ceil(width / 42), 500010, 501210);
    expect(moved.find((cell) => cell.index === thumbs[1].index)).toEqual(thumbs[1]);
    expect(getVisibleTimelineCells(100, width, 10, 0, 99)).toEqual([]);
    expect(getVisibleTimelineCells(0, 0, 0, 0, 100)).toEqual([]);
  });

  it('includes every shifted reorder tile and the grabbed tile without mounting all clips', () => {
    const indices = getVisibleReorderIndices(10000, 24, 60000, 74, 390, 3);
    expect(indices).toContain(3);
    expect(indices.length).toBeLessThan(14);
    for (let index = 0; index < 10000; index++) {
      for (const shift of [-74, 0, 74]) {
        const left = 24 - 60000 + index * 74 + shift;
        if (left <= 390 && left + 64 >= 0) expect(indices).toContain(index);
      }
    }
    expect(getVisibleReorderIndices(0, 24, 0, 74, 390)).toEqual([]);
  });
});

function makeProject(count: number): Project {
  const base: TimelineClip = {
    id: '', mediaId: 'source', name: 'Video', sourceDuration: 5,
    trimStart: 0, trimEnd: 5, timelineStart: 0, speed: 1,
    speedRamp: createDefaultSpeedRamp(), reversed: false, isFreezeFrame: false,
    volume: 1, muted: false, mirrorH: false, mirrorV: false, rotation: 0,
    scaleMode: 'fit', crop: createDefaultCrop(), mask: createDefaultMask(),
    keyframes: [], adjustments: createDefaultAdjustments(),
    animation: { inType: 'none', inDuration: 0.5, outType: 'none', outDuration: 0.5 },
  };
  return {
    id: 'timeline', name: 'Timeline', createdAt: 0, updatedAt: 0, aspectRatio: '9:16',
    clips: Array.from({ length: count }, (_, i) => ({ ...base, id: `video-${i}`, timelineStart: i * 5 })),
    overlayClips: [], adjustmentClips: [], audioClips: [], textClips: [],
    canvasBackground: createDefaultCanvasBackground(),
    globalAdjustments: createDefaultAdjustments(), globalMask: createDefaultMask(),
    hasGlobalAdjustmentLayer: false, globalMuted: false,
    exportSettings: { resolution: '1080p', fps: 60, bitratePreset: 'recommended', customBitrateMbps: 20 },
  };
}

function renderTimeline(project: Project, time: number, scale = 80, selectedId?: string) {
  fixture.state = {
    project, mediaMap: { source: { thumbnails: ['data:image/png;base64,test'], waveform: Array(48).fill(0.5) } },
    pxPerSec: scale, selectedLayer: selectedId ? { kind: 'video', id: selectedId } : null,
    multiSelectMode: false, multiSelectedLayers: [],
  };
  return renderToStaticMarkup(<Timeline playback={{ getTime: () => time } as PlaybackController} />);
}

describe('Timeline rendered markup', () => {
  it('reduces a 1000-clip timeline from 1000 blocks/10000 thumbnails to 4 blocks/30 thumbnails', () => {
    const markup = renderTimeline(makeProject(1000), 2500, 80);
    expect(markup).toContain('data-total-clips="1000"');
    expect(markup).toContain('data-rendered-clips="4"');
    expect(markup.match(/<img /g)).toHaveLength(30);
  });

  it('mounts the current window across all five tracks, keeps selected trim handles and original clip indices', () => {
    const project = makeProject(2000);
    for (let i = 0; i < 2000; i++) {
      project.overlayClips.push({
        ...project.clips[i], id: `overlay-${i}`, opacity: 1, blendMode: 'normal',
        x: 0.5, y: 0.5, scale: 1, kind: 'video', rotationDeg: 0,
      });
      project.adjustmentClips.push({
        id: `adjustment-${i}`, name: 'Effect', timelineStart: i * 5, duration: 5,
        adjustments: createDefaultAdjustments(), mask: createDefaultMask(), effectPreset: 'none',
      });
      project.audioClips.push({
        id: `audio-${i}`, mediaId: 'source', name: 'Music', sourceDuration: 5,
        trimStart: 0, trimEnd: 5, timelineStart: i * 5, volume: 1, muted: false,
        fadeIn: 0, fadeOut: 0, beats: [], ducking: createDefaultAudioDucking(), volumeKeyframes: [],
      });
      project.textClips.push({
        id: `text-${i}`, text: 'Caption', timelineStart: i * 5, duration: 5,
        x: 0.5, y: 0.8, fontSize: 34, stylePreset: 'classic-outline', fadeIn: 0, fadeOut: 0,
      });
    }
    const markup = renderTimeline(project, 5000, 80, 'video-1000');
    expect(markup).toContain('data-total-clips="10000"');
    expect(markup).toContain('data-rendered-clips="20"');
    for (const prefix of ['timeline-clip-video-', 'overlay-layer-overlay-', 'adj-layer-adjustment-', 'audio-layer-audio-', 'text-layer-text-']) {
      expect(markup.match(new RegExp(`data-testid="${prefix}`, 'g'))).toHaveLength(4);
      expect(markup).not.toContain(`data-testid="${prefix}0"`);
      expect(markup).toContain(`data-testid="${prefix}1000"`);
    }
    expect(markup).toContain('data-video-clip-idx="1000"');
    expect(markup).toContain('data-testid="trim-handle-left"');
    expect(markup).toContain('data-testid="trim-handle-right"');
    expect(markup).toContain('data-testid="transition-node-video-1000"');
  });

  it('changes the mounted window after seek/zoom and bounds a long clip filmstrip', () => {
    const project = makeProject(2000);
    expect(renderTimeline(project, 0)).toContain('data-testid="timeline-clip-video-0"');
    const zoomed = renderTimeline(project, 5000, 300, 'video-0');
    expect(zoomed).not.toContain('data-testid="timeline-clip-video-0"');
    expect(zoomed.match(/data-testid="timeline-clip-video-/g)).toHaveLength(2);
    const long = makeProject(1);
    long.clips[0] = { ...long.clips[0], sourceDuration: 3600, trimEnd: 3600 };
    long.audioClips.push({
      id: 'music', mediaId: 'source', name: 'Music', sourceDuration: 3600,
      trimStart: 0, trimEnd: 3600, timelineStart: 0, volume: 1, muted: false,
      fadeIn: 0, fadeOut: 0, beats: [], ducking: createDefaultAudioDucking(), volumeKeyframes: [],
    });
    const markup = renderTimeline(long, 1800, 300);
    expect(markup.match(/<img /g)).toHaveLength(29); // Previously 60 thumbnails for this clip.
    expect(markup).toContain('data-testid="timeline-waveform-music" data-rendered-bars="2"'); // Previously all 48 bars.
    expect(markup).toContain('width:1080000px'); // Real trim edges remain at the original clip bounds.
  });
});
