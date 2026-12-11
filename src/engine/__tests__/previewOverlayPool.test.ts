import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OverlayClip } from '../../types/editor';
import { createDefaultMask, getActiveOverlaysAtTime } from '../math/timelineOps';
import { PlaybackController } from '../playback/PlaybackController';
import { PreparedPreviewOverlays } from '../playback/previewPerformance';

function overlay(id: string, start: number, duration = 0.75): OverlayClip {
  return { id, mediaId: 'source', kind: 'video', name: id, sourceDuration: 20,
    trimStart: 1, trimEnd: 1 + duration, timelineStart: start,
    x: 0.5, y: 0.5, scale: 0.4, rotationDeg: 0, opacity: 1,
    blendMode: 'normal', mask: createDefaultMask(), volume: 1, muted: true };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('preview overlay window', () => {
  it('matches active source times and stacking order for unsorted, overlapping video/image layers', () => {
    const clips = [overlay('top', 5, 8), overlay('bottom', 0, 10),
      { ...overlay('image', 1, 4), kind: 'image' as const }, overlay('tiny', 2, 0)];
    const index = new PreparedPreviewOverlays(clips);
    for (const time of [-1, 0, 1 - 1e-4, 2, 2.04, 5, 5 + 1e-4, 10, 10.0002, 13, 14, 3]) {
      expect(index.activeAt(time)).toEqual(getActiveOverlaysAtTime(clips, time));
    }
    const simultaneous = new PreparedPreviewOverlays(Array.from({ length: 20 }, (_, i) => overlay(String(i), 0)));
    expect(simultaneous.videosForWindow(0.2)).toHaveLength(20);
  });

  it('creates only active + 2 upcoming video elements from 1000 PiPs and releases decoders when seeking away', () => {
    const clips = Array.from({ length: 1000 }, (_, i) => overlay(String(i), i));
    const videos: ReturnType<typeof makeVideo>[] = [];
    function makeVideo() {
      return { src: '', style: {}, setAttribute: vi.fn(), addEventListener: vi.fn(),
        requestVideoFrameCallback: vi.fn(() => 42), cancelVideoFrameCallback: vi.fn(),
        pause: vi.fn(), load: vi.fn(), remove: vi.fn(), removeAttribute: vi.fn() };
    }
    const createElement = vi.fn((_tag: string) => { const video = makeVideo(); videos.push(video); return video; });
    vi.stubGlobal('document', { createElement });
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${videos.length}`);
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    type Harness = {
      syncOverlayVideoElements: (time: number) => OverlayClip[];
      overlayVideos: Map<string, { el: ReturnType<typeof makeVideo> }>;
      videoFrameCallbacks: Map<object, number>;
      previewSuspended: boolean;
    };
    const controller = Object.create(PlaybackController.prototype) as Harness;
    Object.assign(controller, {
      previewOverlays: new PreparedPreviewOverlays(clips), previewSuspended: false,
      overlayVideos: new Map(), videoFrameCallbacks: new Map(), videoFrameSerials: new WeakMap(),
      mediaMap: { source: { objectUrl: 'blob:source', blob: new Blob(['source']) } },
      domHost: { appendChild: vi.fn() }, webglCanvas: { dataset: {} },
    });

    controller.syncOverlayVideoElements(0.2);
    expect(createElement).toHaveBeenCalledTimes(3);
    expect(createElement.mock.calls.every((call) => call[0] === 'video')).toBe(true);
    expect([...controller.overlayVideos.keys()]).toEqual(['0', '1', '2']);
    const sharedUpcoming = controller.overlayVideos.get('2');
    for (let i = 0; i < 60; i++) controller.syncOverlayVideoElements(0.2 + i / 1000);
    expect(createElement).toHaveBeenCalledTimes(3);

    controller.syncOverlayVideoElements(2.2);
    expect(controller.overlayVideos.get('2')).toBe(sharedUpcoming);
    expect(createElement).toHaveBeenCalledTimes(5);
    expect(videos[0].cancelVideoFrameCallback).toHaveBeenCalledWith(42);
    expect(videos[0].removeAttribute).toHaveBeenCalledWith('src');
    expect(videos[0].load).toHaveBeenCalledTimes(2);
    expect(videos[0].remove).toHaveBeenCalledOnce();
    expect(revokeUrl).toHaveBeenCalledTimes(2);

    controller.syncOverlayVideoElements(500.2);
    expect(createElement).toHaveBeenCalledTimes(8);
    expect([...controller.overlayVideos.keys()]).toEqual(['500', '501', '502']);
    expect(controller.videoFrameCallbacks.size).toBe(3);
    controller.syncOverlayVideoElements(1001);
    expect(controller.overlayVideos.size).toBe(0);
    expect(controller.videoFrameCallbacks.size).toBe(0);
    expect(revokeUrl).toHaveBeenCalledTimes(createUrl.mock.calls.length);

    controller.previewSuspended = true;
    controller.syncOverlayVideoElements(0.2);
    expect(controller.overlayVideos.size).toBe(0);
    expect(createElement).toHaveBeenCalledTimes(8);
  });
});
