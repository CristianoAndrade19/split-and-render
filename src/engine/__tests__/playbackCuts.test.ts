import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultAdjustments } from '../../constants/adjustments';
import type { AudioTrackClip, MediaAsset, Project, TimelineClip } from '../../types/editor';
import { createDefaultAudioDucking, createDefaultCanvasBackground, createDefaultCrop, createDefaultMask, recomputeTimelineStarts } from '../math/timelineOps';
import { createDefaultSpeedRamp } from '../math/speedRamp';
import { PlaybackController, isContiguousVideoCut } from '../playback/PlaybackController';
import { settleCutClockOffset } from '../playback/cutPlayback';
import { VideoRenderer } from '../webgl/VideoRenderer';
import { createMockWebGLCanvas } from './helpers/mockWebGL';

class FakeMedia extends EventTarget {
  style = {};
  readyState = 0;
  paused = true;
  seeking = false;
  ended = false;
  private isMuted = false;
  pauseOnUnmute = false;
  get muted() { return this.isMuted; }
  set muted(value: boolean) {
    if (this.isMuted && !value && this.pauseOnUnmute) this.pause();
    this.isMuted = value;
  }
  volume = 1;
  playbackRate = 1;
  videoWidth = 1920;
  videoHeight = 1080;
  private url = '';
  private position = 0;
  seeks: number[] = [];
  get src() { return this.url; }
  set src(value: string) { this.url = value; this.readyState = 0; this.position = 0; this.seeking = false; this.paused = true; }
  get currentTime() { return this.position; }
  set currentTime(value: number) { this.position = value; this.seeking = true; this.seeks.push(value); }
  nativeTime(value: number) { this.position = value; }
  metadata() { this.readyState = 1; this.dispatchEvent(new Event('loadedmetadata')); }
  decoded() { this.readyState = 2; this.seeking = false; this.dispatchEvent(new Event('seeked')); }
  play = vi.fn((): Promise<void> => { this.paused = false; return Promise.resolve(); });
  pause = vi.fn(() => { this.paused = true; });
  load = vi.fn();
  remove = vi.fn();
  setAttribute = vi.fn();
  removeAttribute = vi.fn();
  appendChild = vi.fn();
}

interface Internals {
  renderer: VideoRenderer | null;
  videoA: FakeMedia;
  videoB: FakeMedia;
  activeSlot: 'A' | 'B';
  currentTime: number;
  currentClipId: string | null;
  currentClipRef: TimelineClip | null;
  isPlaying: boolean;
  lastPerfNow: number;
  lastObservedVideoCt: number;
  lastVideoAdvancePerf: number;
  prerollingClipId: string | null;
  preloadedTargetClipId: string | null;
  pendingActiveSeek: string | null;
  autoplayMutedFallback: boolean;
  externalAudioCtx: AudioContext | null;
  decodedExternalAudioCache: Map<string, AudioBuffer | null>;
  audioElements: Map<string, { el: FakeMedia }>;
  externalAudioVoices: Map<string, unknown>;
  syncExternalAudioClips(force: boolean): void;
  unlockExternalAudioInUserGesture(): void;
  ensureSlotMedia(slot: 'A' | 'B', id: string): void;
  preloadNextClip(index: number, id: string): void;
  syncActiveClipForPlayback(force: boolean): void;
  safePlayVideo(slot: 'A' | 'B', video: FakeMedia, fallback: boolean): void;
  performSeekAndRender(time: number): void;
  getImageForMedia(id: string): HTMLImageElement | null;
  renderSceneAt(time: number): void;
  tick(time: number): void;
}

function musicClip(duration = 4, start = 0): AudioTrackClip {
  return { id: 'music', mediaId: 'music', name: 'Music', sourceDuration: duration,
    trimStart: 0, trimEnd: duration, timelineStart: start, volume: 0.7, muted: false,
    fadeIn: 0.2, fadeOut: 0.2, beats: [], ducking: createDefaultAudioDucking(), volumeKeyframes: [] };
}

function attachMusic(internal: Internals, streaming = false) {
  const sources: Array<{ start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }> = [];
  const ctx = {
    state: 'running', currentTime: 0, destination: {}, sampleRate: 48000,
    close: vi.fn(async () => {}), resume: vi.fn(async () => {}), suspend: vi.fn(async () => {}),
    createBuffer: vi.fn(() => ({})),
    createBufferSource: vi.fn(() => {
      const source = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() };
      sources.push(source);
      return source;
    }),
    createMediaElementSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
    createGain: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn(),
      gain: { setValueAtTime: vi.fn(), setTargetAtTime: vi.fn() } })),
  };
  internal.externalAudioCtx = ctx as unknown as AudioContext;
  internal.decodedExternalAudioCache.set('music', streaming ? null :
    { duration: 120, length: 48000, numberOfChannels: 2 } as AudioBuffer);
  return { ctx, sources };
}

function clip(id: string, mediaId = id, trimStart = 0, duration = 1): TimelineClip {
  return {
    id, mediaId, name: id, sourceDuration: 120, timelineStart: 0, trimStart, trimEnd: trimStart + duration,
    speed: 1, speedRamp: createDefaultSpeedRamp(), reversed: false, isFreezeFrame: false,
    volume: 1, muted: false, rotation: 0, mirrorH: false, mirrorV: false, scaleMode: 'fit',
    crop: createDefaultCrop(), mask: createDefaultMask(), keyframes: [], adjustments: createDefaultAdjustments(),
    animation: { inType: 'none', inDuration: 0.5, outType: 'none', outDuration: 0.5 },
  };
}

let now = 1000;
const controllers: PlaybackController[] = [];
beforeEach(() => {
  now = 1000;
  vi.useFakeTimers();
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  vi.stubGlobal('document', { createElement: () => new FakeMedia(), body: { appendChild: vi.fn() } });
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setup(
  clips = [clip('a'), clip('b', 'b', 45), clip('c')],
  Controller = PlaybackController,
) {
  const project: Project = {
    id: 'cuts', name: 'Cuts', createdAt: 0, updatedAt: 0, clips: recomputeTimelineStarts(clips),
    overlayClips: [], audioClips: [], textClips: [], adjustmentClips: [],
    aspectRatio: 'original', canvasBackground: createDefaultCanvasBackground(),
    globalAdjustments: createDefaultAdjustments(), globalMask: createDefaultMask(),
    globalMuted: false, hasGlobalAdjustmentLayer: false,
    exportSettings: { resolution: '1080p', fps: 30, bitratePreset: 'recommended', customBitrateMbps: 16 },
  };
  const media: Record<string, MediaAsset> = {};
  for (const c of clips) media[c.mediaId] = { id: c.mediaId, name: c.mediaId, kind: 'video',
    duration: 120, width: 1920, height: 1080, sizeBytes: 1, thumbnails: [],
    blob: new Blob(['video']), objectUrl: `blob:${c.mediaId}` };
  const controller = new Controller();
  controllers.push(controller);
  vi.spyOn(controller, 'renderAtTime').mockImplementation(() => {});
  controller.updateScene(project, media);
  const internal = controller as unknown as Internals;
  internal.ensureSlotMedia('A', clips[0].mediaId);
  internal.currentClipId = clips[0].id;
  internal.currentClipRef = project.clips[0];
  internal.videoA.readyState = 2;
  internal.videoA.nativeTime(clips[0].trimStart);
  internal.videoA.paused = false;
  internal.isPlaying = true;
  internal.lastPerfNow = now;
  internal.lastVideoAdvancePerf = now;
  internal.lastObservedVideoCt = clips[0].trimStart;
  const prepare = () => {
    internal.preloadNextClip(0, clips[0].id);
    internal.videoB.metadata();
    internal.videoB.decoded();
  };
  return { controller, internal, project, media, prepare };
}

function attachRenderer(internal: Internals) {
  const renderer = {
    renderFrame: vi.fn(), renderTransitionFrame: vi.fn(), clearBlack: vi.fn(),
    shouldRenderPreview: vi.fn(() => true), recordPreviewTiming: vi.fn(),
    hasTransitionSourceFrame: vi.fn(() => true), clearTransitionSourceFrames: vi.fn(),
    preparePausedSource: vi.fn(),
    setLivePlaying: vi.fn(), dispose: vi.fn(),
  };
  internal.renderer = renderer as unknown as VideoRenderer;
  return renderer;
}

describe('real controller cut scheduling with delayed media events', () => {
  it.each([0, 45])('stages entry %ss on metadata, and marks prepared only after a decoded seek', (entry) => {
    const { internal } = setup([clip('a'), clip('b', 'b', entry), clip('c')]);
    const target = Math.max(0.001, entry);
    internal.preloadNextClip(0, 'a');
    expect(internal.preloadedTargetClipId).toBeNull();
    internal.videoB.metadata();
    expect(internal.videoB.seeks).toEqual([target]);
    expect(internal.preloadedTargetClipId).toBeNull();
    internal.videoB.decoded();
    expect(internal.preloadedTargetClipId).toBe('b');
    for (let i = 0; i < 10; i++) internal.preloadNextClip(0, 'a');
    expect(internal.videoB.seeks).toEqual([target]);
  });

  it('begins preload with readyState 2 during a short clip instead of waiting 30% of its duration', () => {
    const { internal } = setup([clip('a', 'a', 0, 0.12), clip('b', 'b', 45)]);
    internal.currentTime = 0.01;
    internal.videoA.nativeTime(0.01);
    internal.syncActiveClipForPlayback(false);
    expect(internal.videoB.load).toHaveBeenCalledOnce();
    internal.videoB.metadata();
    expect(internal.videoB.seeks).toEqual([45]);
  });

  it('hands off a prepared paused frame without a seek or a 160ms pre-entry catch-up', () => {
    const { internal, controller, prepare } = setup();
    prepare();
    internal.currentTime = 1.002;
    internal.syncActiveClipForPlayback(false);
    expect(internal.activeSlot).toBe('B');
    expect(internal.videoB.seeks).toEqual([45]);
    expect(internal.videoB.play).toHaveBeenCalledOnce();
    expect(controller.getLastCutDiagnostics()).toMatchObject({ route: 'prepared', seekAtCut: false, firstReadyMs: 0 });
    internal.videoB.nativeTime(45.018);
    internal.tick(now += 16);
    expect(controller.getTime()).toBeCloseTo(1.018, 3);
    expect(controller.getLastCutDiagnostics()?.firstAdvanceMs).toBe(16);
  });

  it.each(['shared', 'different'])('keeps a decoded entry after a late frame on a %s source cut', (mediaId) => {
    const { internal, controller, prepare } = setup([clip('a', 'shared'), clip('b', mediaId, 45)]);
    prepare();
    internal.currentTime = 0.98;
    internal.videoA.nativeTime(1.08);
    internal.tick(now += 100);
    expect(internal.activeSlot).toBe('B');
    expect(internal.videoB.seeks).toEqual([45]);
    expect(internal.videoB.seeking).toBe(false);
    expect(controller.getLastCutDiagnostics()).toMatchObject({ route: 'prepared', seekAtCut: false });
    const atCut = controller.getTime();
    internal.videoB.nativeTime(45.02);
    internal.tick(now += 20);
    expect(controller.getTime()).toBeGreaterThan(atCut);
  });

  it.each([0.25, 2, 4])('keeps a late prepared cut at %sx speed', (speed) => {
    const { internal, prepare } = setup([clip('a'), { ...clip('b', 'b', 45), speed }]);
    prepare();
    internal.videoA.nativeTime(1.08);
    internal.tick(now += 100);
    expect(internal.videoB.seeks).toEqual([45]);
    expect(internal.videoB.playbackRate).toBe(speed);
  });

  it.each(['explicit seek', 'large jump', 'edited trim'])('still seeks a prepared slot on an %s', (kind) => {
    const { internal, controller, project, media, prepare } = setup();
    prepare();
    if (kind === 'edited trim') {
      const clips = project.clips.map((c) => c.id === 'b' ? { ...c, trimStart: 50, trimEnd: 51 } : c);
      controller.updateScene({ ...project, clips }, media);
    }
    internal.currentTime = kind === 'large jump' ? 1.4 : 1.08;
    internal.syncActiveClipForPlayback(kind === 'explicit seek');
    expect(internal.videoB.seeks).toHaveLength(2);
    expect(internal.videoB.seeks[1]).toBeCloseTo(kind === 'edited trim' ? 50.08 : kind === 'large jump' ? 45.4 : 45.08);
  });

  it.each(['shared', 'different'])('does not restart both decoders during a rendered %s source transition', (mediaId) => {
    const a = { ...clip('a', 'shared'), transitionOut: { type: 'glitch' as const, duration: 0.4 } };
    const { internal, prepare } = setup([a, clip('b', mediaId, 45)]);
    const renderer = attachRenderer(internal);
    prepare();
    internal.currentTime = 0.98;
    internal.videoA.nativeTime(0.98);
    internal.renderSceneAt(0.98);
    expect(renderer.renderTransitionFrame).toHaveBeenCalledOnce();
    const lastOutgoingFrame = renderer.renderTransitionFrame.mock.calls[0][0].sourceFrameId;
    internal.videoA.nativeTime(1.08);
    internal.tick(now += 100);
    expect(internal.videoB.seeks).toEqual([45]);
    expect(internal.videoA.seeks).toEqual([]);
    expect(renderer.renderTransitionFrame.mock.lastCall?.[0].sourceFrameId).toBe(lastOutgoingFrame);
    internal.videoB.nativeTime(45.03);
    internal.tick(now += 30);
    expect(internal.videoA.seeks).toEqual([]);
  });

  it('retargets a small trim edit instead of treating it as late-frame overshoot', () => {
    const { internal, controller, project, media, prepare } = setup();
    prepare();
    const clips = project.clips.map((c) => c.id === 'b' ? { ...c, trimStart: 45.08, trimEnd: 46.08 } : c);
    controller.updateScene({ ...project, clips }, media);
    internal.currentTime = 1.001;
    internal.syncActiveClipForPlayback(false);
    expect(internal.videoB.seeks).toHaveLength(2);
    expect(internal.videoB.seeks[1]).toBeCloseTo(45.081);
  });

  it.each(['cold cache', 'paused', 'seek'])('positions the transition partner exactly after %s', (kind) => {
    const a = { ...clip('a'), transitionOut: { type: 'dissolve' as const, duration: 0.4 } };
    const { internal, controller, prepare } = setup([a, clip('b', 'b', 45)]);
    const renderer = attachRenderer(internal);
    prepare();
    internal.currentTime = 0.98;
    internal.videoA.nativeTime(0.98);
    internal.renderSceneAt(0.98);
    internal.videoA.nativeTime(1.08);
    internal.tick(now += 100);
    expect(internal.videoA.seeks).toEqual([]);
    if (kind === 'cold cache') renderer.hasTransitionSourceFrame.mockReturnValue(false);
    if (kind === 'paused') controller.pause();
    if (kind === 'seek') {
      controller.seek(1.1);
      internal.videoB.decoded();
    }
    internal.renderSceneAt(1.1);
    expect(internal.videoA.seeks).toEqual([1]);
    expect(renderer.renderTransitionFrame.mock.lastCall?.[0].holdSourceFrame).toBe(true);
    // No new transition draw using a partner whose exact seek is unfinished.
    expect(renderer.renderTransitionFrame).toHaveBeenCalledTimes(2);
  });

  it.each(['outgoing', 'incoming'])('renders an %s freeze-frame transition independently of unused decoder state', (side) => {
    const a = { ...clip('a'), isFreezeFrame: side === 'outgoing',
      transitionOut: { type: 'dissolve' as const, duration: 0.4 } };
    const b = { ...clip('b', 'b', 45), isFreezeFrame: side === 'incoming' };
    const { internal } = setup([a, b]);
    const renderer = attachRenderer(internal);
    vi.spyOn(internal, 'getImageForMedia').mockReturnValue({ naturalWidth: 1920, naturalHeight: 1080 } as HTMLImageElement);
    internal.ensureSlotMedia('B', 'b');
    internal.videoB.readyState = 2;
    internal.videoB.nativeTime(45);
    internal.currentTime = 0.98;
    internal.videoA.nativeTime(0.98);
    if (side === 'outgoing') internal.videoA.seeking = true;
    else internal.videoB.seeking = true;
    internal.renderSceneAt(0.98);
    expect(renderer.renderTransitionFrame).toHaveBeenCalledOnce();
  });

  it.each([false, true])('keeps music running through the rendered late cut (streaming=%s)', (streaming) => {
    const a = { ...clip('a'), transitionOut: { type: 'glitch' as const, duration: 0.4 } };
    const { internal, controller, project, media, prepare } = setup([a, clip('b', 'b', 45)]);
    vi.stubGlobal('HTMLVideoElement', FakeMedia);
    vi.stubGlobal('HTMLImageElement', class {});
    vi.stubGlobal('navigator', { userAgent: 'Chrome', platform: 'Win32', maxTouchPoints: 0 });
    const { canvas, texImage2D } = createMockWebGLCanvas();
    const renderer = new VideoRenderer(canvas);
    renderer.setLivePlaying(true);
    internal.renderer = renderer;
    const { ctx, sources } = attachMusic(internal, streaming);
    internal.currentTime = 0.98;
    internal.videoA.nativeTime(0.98);
    ctx.currentTime = 0.98;
    const music = musicClip();
    const scene = { ...project, audioClips: [music] };
    const assets = { ...media, music: { ...media.a, id: 'music', kind: 'audio' as const, objectUrl: 'blob:music' } };
    controller.updateScene(scene, assets);
    const stream = internal.audioElements.get('music')?.el;
    if (streaming) stream!.decoded();
    prepare();
    internal.renderSceneAt(0.98);
    const streamSeekCount = stream?.seeks.length;
    internal.videoA.nativeTime(1.08);
    ctx.currentTime = 1.08;
    stream?.nativeTime(1.08);
    internal.tick(now += 100);
    controller.updateScene({ ...scene, audioClips: [{ ...music, volume: 0.4, fadeIn: 2 }] }, assets);
    internal.videoB.nativeTime(45.03);
    ctx.currentTime = 1.11;
    stream?.nativeTime(1.11);
    internal.tick(now += 30);
    expect(internal.videoA.seeks).toEqual([]);
    expect(internal.videoB.seeks).toEqual([45]);
    expect(texImage2D.mock.calls.filter((call) => call.at(-1) === internal.videoA)).toHaveLength(1);
    expect(ctx.suspend).not.toHaveBeenCalled();
    if (streaming) {
      expect(stream!.play).toHaveBeenCalledOnce();
      expect(stream!.seeks).toHaveLength(streamSeekCount!);
      expect(stream!.paused).toBe(false);
    } else {
      expect(sources).toHaveLength(1);
      expect(sources[0].stop).not.toHaveBeenCalled();
    }
    expect(controller.getTime()).toBeGreaterThan(1.08);
    renderer.dispose();
  });

  it('applies a trimmed entry when metadata arrives after the slot has already changed', () => {
    const { internal, controller } = setup();
    internal.preloadNextClip(0, 'a');
    internal.currentTime = 1.001;
    internal.syncActiveClipForPlayback(false);
    expect(internal.pendingActiveSeek).toBe('b');
    internal.videoB.metadata();
    expect(internal.videoB.seeks).toEqual([45.001]);
    internal.videoB.decoded();
    internal.videoB.nativeTime(45.02);
    internal.tick(now += 16);
    expect(controller.getTime()).toBeCloseTo(1.02, 3);
  });

  it('preserves elapsed media time across a contiguous split without pause, seek or slot swap', () => {
    const { internal, controller } = setup([clip('a', 'shared'), clip('b', 'shared', 1), clip('c')]);
    internal.currentTime = 0.99;
    internal.videoA.nativeTime(1.017);
    internal.videoA.pause.mockClear();
    internal.tick(now += 17);
    expect(controller.getTime()).toBeCloseTo(1.017, 5);
    expect(internal.activeSlot).toBe('A');
    expect(internal.videoA.pause).not.toHaveBeenCalled();
    expect(internal.videoA.seeks).toEqual([]);
    expect(controller.getLastCutDiagnostics()?.route).toBe('continuous');
  });

  it('keeps warmed standby playback through visual edits and save snapshots', () => {
    const { internal, controller, project, media, prepare } = setup();
    prepare();
    internal.prerollingClipId = 'b';
    internal.videoB.paused = false;
    internal.videoB.pause.mockClear();
    controller.updateScene({ ...project, updatedAt: 10, globalAdjustments: { ...project.globalAdjustments, contrast: 15 } }, { ...media });
    internal.preloadNextClip(0, 'a');
    expect(internal.prerollingClipId).toBe('b');
    expect(internal.videoB.pause).not.toHaveBeenCalled();
    expect(internal.videoB.seeks).toEqual([45]);
  });

  it('reserves separate slots for a transition even between contiguous cuts of the same file', () => {
    const a = { ...clip('a', 'shared'), transitionOut: { type: 'dissolve' as const, duration: 0.4 } };
    const { internal, prepare } = setup([a, clip('b', 'shared', 1), clip('c')]);
    internal.currentTime = 0.9;
    prepare();
    expect(internal.videoB.seeks).toEqual([1]);
    internal.currentTime = 1.01;
    internal.syncActiveClipForPlayback(false);
    expect(internal.activeSlot).toBe('B');
    expect(internal.videoA.src).toBe('blob:shared');
    internal.currentTime = 1.1;
    internal.syncActiveClipForPlayback(false);
    expect(internal.videoA.src).toBe('blob:shared');
    internal.currentTime = 1.21;
    internal.syncActiveClipForPlayback(false);
    expect(internal.videoA.src).toBe('blob:c');
  });

  it('does not advance then freeze the timeline while play remains paused', () => {
    const { internal, controller } = setup();
    internal.currentTime = 0.2;
    internal.videoA.nativeTime(0.2);
    internal.videoA.paused = true;
    internal.videoA.play.mockImplementation(() => new Promise(() => {}));
    internal.tick(now += 16);
    internal.tick(now += 16);
    expect(controller.getTime()).toBe(0.2);
    expect(internal.videoA.play).toHaveBeenCalledOnce();
  });

  it('cancels a pending paused seek when Play starts at a newer scrub position', () => {
    const { internal, controller } = setup();
    internal.isPlaying = false;
    internal.videoA.readyState = 0;
    internal.videoA.paused = true;
    internal.currentTime = 0.3;
    internal.performSeekAndRender(0.3);
    controller.seek(0.5);
    controller.play();
    internal.videoA.metadata();
    expect(internal.videoA.seeks).toEqual([0.5]);
  });

  it('reloads the prepared slot when a source is relinked under the same media ID', () => {
    const { internal, controller, project, media, prepare } = setup();
    prepare();
    const loadCount = internal.videoB.load.mock.calls.length;
    controller.updateScene(project, { ...media, b: { ...media.b, objectUrl: 'blob:replacement', blob: new Blob(['new']) } });
    internal.preloadNextClip(0, 'a');
    expect(internal.videoB.load).toHaveBeenCalledTimes(loadCount + 1);
    expect(internal.preloadedTargetClipId).toBeNull();
    internal.videoB.metadata();
    internal.videoB.decoded();
    expect(internal.preloadedTargetClipId).toBe('b');
  });

  it('reapplies the current entry after relinking an active source with delayed metadata', () => {
    const { internal, controller, project, media } = setup();
    internal.currentTime = 0.3;
    internal.videoA.nativeTime(0.3);
    controller.updateScene(project, { ...media, a: { ...media.a, objectUrl: 'blob:new-active', blob: new Blob(['new']) } });
    internal.syncActiveClipForPlayback(false);
    expect(internal.pendingActiveSeek).toBe('a');
    internal.videoA.metadata();
    expect(internal.videoA.seeks).toEqual([0.3]);
    internal.videoA.decoded();
    internal.videoA.nativeTime(0.32);
    internal.tick(now += 20);
    expect(controller.getTime()).toBeCloseTo(0.32, 5);
  });
});

describe('cut clock and async play lifecycle', () => {
  it.each([24, 30, 60, 120])('settles phase at %i Hz without subtracting a whole frame of media progress', (hz) => {
    let offset = 0.16;
    let source = 10;
    for (let frame = 0; frame < hz; frame++) {
      const before = source + offset;
      const step = 0.25 / hz;
      source += step;
      offset = settleCutClockOffset(offset, step);
      expect(source + offset - before).toBeCloseTo(step * 0.75, 8);
    }
    expect(settleCutClockOffset(offset, 0)).toBe(offset);
  });

  it('treats a deleted 30ms source interval as a real cut', () => {
    expect(isContiguousVideoCut(clip('a', 'shared'), clip('b', 'shared', 1.03))).toBe(false);
  });

  it.each(['pause', 'reload'])('ignores a late play rejection after %s', async (action) => {
    const { internal, controller, prepare } = setup();
    prepare();
    internal.prerollingClipId = 'b';
    internal.videoB.muted = false;
    let reject!: (reason: Error) => void;
    internal.videoB.play.mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    internal.safePlayVideo('B', internal.videoB, true);
    if (action === 'pause') controller.pause();
    else internal.ensureSlotMedia('B', 'c');
    reject(new DOMException('not allowed', 'NotAllowedError'));
    await Promise.resolve(); await Promise.resolve();
    expect(internal.videoB.play).toHaveBeenCalledOnce();
    expect(internal.autoplayMutedFallback).toBe(false);
  });

  it('backs off refused standby playback without delaying the actual cut', async () => {
    const { internal, prepare } = setup();
    prepare();
    internal.prerollingClipId = 'b';
    internal.videoB.muted = true;
    internal.videoB.play.mockRejectedValueOnce(new DOMException('blocked pre-roll', 'NotAllowedError'));
    internal.safePlayVideo('B', internal.videoB, true);
    await Promise.resolve(); await Promise.resolve();
    for (let frame = 0; frame < 20; frame++) {
      now += 20;
      internal.safePlayVideo('B', internal.videoB, true);
    }
    expect(internal.videoB.play).toHaveBeenCalledOnce();
    internal.currentTime = 1;
    internal.videoB.nativeTime(45);
    internal.syncActiveClipForPlayback(false);
    expect(internal.activeSlot).toBe('B');
    expect(internal.videoB.play).toHaveBeenCalledTimes(2);
  });

  it('does not mute the active clip when only standby playback needs the muted fallback', async () => {
    const { internal, prepare } = setup();
    prepare();
    internal.prerollingClipId = 'b';
    internal.videoB.muted = false;
    internal.videoB.play.mockRejectedValueOnce(new DOMException('not allowed', 'NotAllowedError'));
    internal.safePlayVideo('B', internal.videoB, true);
    await Promise.resolve(); await Promise.resolve();
    expect(internal.videoB.muted).toBe(true);
    expect(internal.autoplayMutedFallback).toBe(false);
    expect(internal.videoA.muted).toBe(false);
  });
});

describe('music and transport recovery regressions', () => {
  it('continues beyond the last video while music still has time remaining', () => {
    const { internal, controller, project, media } = setup([clip('a')]);
    attachMusic(internal);
    controller.updateScene({ ...project, audioClips: [musicClip()] }, media);
    internal.currentTime = 0.99;
    internal.videoA.nativeTime(1);
    internal.videoA.ended = true;
    internal.tick(now += 20);
    internal.tick(now += 20);
    expect(controller.getTime()).toBeGreaterThan(1);
    for (let frame = 0; frame < 200; frame++) internal.tick(now += 20);
    expect(controller.getTime()).toBe(4);
    expect(controller.getIsPlaying()).toBe(false);
  });

  it('resumes when Play is pressed exactly at the end of video with longer music', () => {
    const { internal, controller, project, media } = setup([clip('a')]);
    attachMusic(internal);
    controller.updateScene({ ...project, audioClips: [musicClip()] }, media);
    internal.currentTime = 1;
    internal.videoA.nativeTime(1);
    internal.videoA.ended = true;
    controller.pause();
    controller.play();
    internal.tick(now += 20);
    expect(controller.getTime()).toBeGreaterThan(1);
  });

  it('retains the upcoming streaming music element unlocked by the Play gesture', () => {
    const { internal, controller, project, media } = setup();
    const { ctx } = attachMusic(internal, true);
    const asset = { ...media.a, id: 'music', kind: 'audio' as const, objectUrl: 'blob:music' };
    controller.updateScene({ ...project, audioClips: [musicClip(4, 1)] }, { ...media, music: asset });
    internal.unlockExternalAudioInUserGesture();
    const unlocked = internal.audioElements.get('music')!.el;
    internal.syncExternalAudioClips(false);
    expect(internal.audioElements.get('music')?.el).toBe(unlocked);
    internal.currentTime = 1.01;
    internal.syncExternalAudioClips(false);
    expect(internal.audioElements.get('music')?.el).toBe(unlocked);
    expect(ctx.createMediaElementSource).toHaveBeenCalledOnce();
  });

  it.each([false, true])('recovers interrupted Web Audio without allocating repeated voices (streaming=%s)', (streaming) => {
    const { internal, controller, project, media } = setup();
    const { ctx } = attachMusic(internal, streaming);
    ctx.state = 'interrupted';
    const asset = { ...media.a, id: 'music', kind: 'audio' as const, objectUrl: 'blob:music' };
    controller.updateScene({ ...project, audioClips: [musicClip()] }, { ...media, music: asset });
    for (let frame = 0; frame < 20; frame++) {
      internal.currentTime = frame * 0.02;
      now += 20;
      internal.syncExternalAudioClips(false);
    }
    expect(ctx.resume).toHaveBeenCalledOnce();
    expect(ctx.createBufferSource).not.toHaveBeenCalled();
  });

  it('does not restart the music every 160ms while the incoming video is buffering', () => {
    const { internal, controller, project, media } = setup();
    const { ctx } = attachMusic(internal);
    internal.currentTime = 0.99;
    ctx.currentTime = 0.99;
    controller.updateScene({ ...project, audioClips: [musicClip()] }, media);
    internal.preloadNextClip(0, 'a');
    internal.videoA.nativeTime(1);
    internal.tick(now += 20);
    for (let frame = 0; frame < 40; frame++) {
      ctx.currentTime += 0.02;
      internal.tick(now += 20);
    }
    expect(ctx.createBufferSource.mock.calls.length).toBeLessThanOrEqual(1);
    expect(internal.externalAudioVoices.size).toBe(0);
    internal.videoB.metadata();
    internal.videoB.decoded();
    internal.videoB.nativeTime(45.02);
    internal.tick(now += 20);
    expect(internal.externalAudioVoices.size).toBe(1);
  });

  it('applies mute and fade/volume edits to an existing music voice without restarting it', () => {
    const { internal, controller, project, media } = setup([clip('a', 'a', 0, 10)]);
    const { ctx } = attachMusic(internal);
    const music = musicClip(10);
    internal.currentTime = 0.5;
    controller.updateScene({ ...project, audioClips: [music] }, media);
    const gain = ctx.createGain.mock.results[0].value.gain;
    for (let change = 0; change < 20; change++) {
      controller.updateScene({ ...project, audioClips: [{ ...music, fadeIn: change / 10, volume: 0.5 }] }, media);
    }
    controller.updateScene({ ...project, audioClips: [{ ...music, volume: 0, muted: true }] }, media);
    expect(ctx.createBufferSource).toHaveBeenCalledOnce();
    expect(gain.setTargetAtTime).toHaveBeenLastCalledWith(0, ctx.currentTime, 0.015);
    expect(internal.decodedExternalAudioCache.get('music')).not.toBeNull();
  });

  it('does not seek or redraw paused video when only music controls change', () => {
    const { internal, controller, project, media } = setup();
    attachMusic(internal);
    controller.pause();
    vi.mocked(controller.renderAtTime).mockClear();
    internal.videoA.load.mockClear();
    for (let change = 0; change < 30; change++) {
      controller.updateScene({ ...project, audioClips: [{ ...musicClip(), volume: change / 30 }] }, media);
    }
    expect(controller.renderAtTime).not.toHaveBeenCalled();
    expect(internal.videoA.seeks).toEqual([]);
    expect(internal.videoA.load).not.toHaveBeenCalled();
  });

  it('does not scan a thousand primary clips for each music volume edit', () => {
    const { internal, controller, project, media } = setup(Array.from({ length: 1000 }, (_, i) => clip(`clip${i}`, 'shared', i)));
    attachMusic(internal);
    controller.pause();
    let primaryReads = 0;
    const clips = new Proxy(project.clips, { get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) primaryReads++;
      return Reflect.get(target, property, receiver);
    } });
    const withMusic = { ...project, clips, audioClips: [musicClip()] };
    controller.updateScene(withMusic, media);
    primaryReads = 0;
    for (let change = 0; change < 50; change++) {
      controller.updateScene({ ...withMusic, audioClips: [{ ...withMusic.audioClips[0], volume: change / 50 }] }, media);
    }
    expect(primaryReads).toBe(0);
  });

  it('resynchronizes a held streaming song immediately and ignores its old play rejection', async () => {
    const { internal, controller, project, media } = setup();
    const { ctx } = attachMusic(internal, true);
    const asset = { ...media.a, id: 'music', kind: 'audio' as const, objectUrl: 'blob:music' };
    controller.updateScene({ ...project, audioClips: [musicClip()] }, { ...media, music: asset });
    const song = internal.audioElements.get('music')!.el;
    song.readyState = 2;
    song.paused = true;
    let reject!: (error: Error) => void;
    song.play.mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    // Expire the first request; the next one simulates slow native startup.
    internal.videoA.nativeTime(0.02);
    ctx.currentTime = 0.02;
    internal.tick(now += 400);
    internal.videoA.readyState = 0;
    internal.syncExternalAudioClips(false);
    reject(new DOMException('old interrupted start', 'NotAllowedError'));
    await Promise.resolve(); await Promise.resolve();
    expect(controller.getIsPlaying()).toBe(true);
    internal.videoA.readyState = 2;
    internal.videoA.nativeTime(0.04);
    ctx.currentTime = 0.04;
    song.decoded();
    const before = song.play.mock.calls.length;
    internal.tick(now += 20);
    expect(song.play.mock.calls.length).toBe(before + 1);
    expect(song.paused).toBe(false);
  });

  it('restores streamed music gain after the silent unlock on Pause/Play', () => {
    const { internal, controller, project, media } = setup();
    const { ctx } = attachMusic(internal, true);
    const asset = { ...media.a, id: 'music', kind: 'audio' as const, objectUrl: 'blob:music' };
    controller.updateScene({ ...project, audioClips: [{ ...musicClip(), fadeIn: 0, fadeOut: 0 }] }, { ...media, music: asset });
    const gain = ctx.createGain.mock.results[0].value.gain;
    internal.audioElements.get('music')!.el.metadata();
    internal.audioElements.get('music')!.el.decoded();
    controller.pause();
    gain.setTargetAtTime.mockClear();
    controller.play();
    internal.videoA.nativeTime(0.02);
    ctx.currentTime = 0.02;
    internal.tick(now += 20);
    expect(gain.setValueAtTime).toHaveBeenCalledWith(0, 0);
    expect(gain.setTargetAtTime).toHaveBeenCalledWith(0.7, expect.any(Number), 0.015);
  });

  it('returns to a usable Play button after an exception during startup', () => {
    const { internal, controller } = setup();
    controller.pause();
    const sync = vi.spyOn(internal, 'syncExternalAudioClips').mockImplementationOnce(() => { throw new Error('audio failed'); });
    expect(() => controller.play()).not.toThrow();
    expect(controller.getIsPlaying()).toBe(false);
    expect(controller.getPlaybackStatus().phase).toBe('error');
    sync.mockRestore();
    controller.play();
    internal.videoA.nativeTime(0.02);
    internal.tick(now += 20);
    expect(controller.getIsPlaying()).toBe(true);
    expect(controller.getPlaybackStatus().phase).toBe('playing');
  });

  it('updates the paused preview and timecode when trimming music shortens the whole project', () => {
    const { internal, controller, project, media } = setup([clip('a')]);
    attachMusic(internal);
    controller.updateScene({ ...project, audioClips: [musicClip(10)] }, media);
    internal.currentTime = 5;
    controller.pause();
    const listener = vi.fn();
    controller.subscribe(listener);
    listener.mockClear();
    vi.mocked(controller.renderAtTime).mockClear();
    controller.updateScene({ ...project, audioClips: [musicClip(2)] }, media);
    expect(controller.getTime()).toBe(2);
    expect(listener).toHaveBeenCalledWith(2, false);
    expect(controller.renderAtTime).toHaveBeenCalledWith(2, true);
  });

  it('stops allocating music voices when a native audio source cannot start', () => {
    const { internal, controller, project, media } = setup();
    const { ctx } = attachMusic(internal);
    ctx.createBufferSource.mockImplementationOnce(() => { throw new Error('native audio failed'); });
    controller.updateScene({ ...project, audioClips: [musicClip()] }, media);
    expect(controller.getIsPlaying()).toBe(false);
    expect(controller.getPlaybackStatus().phase).toBe('error');
    for (let frame = 0; frame < 20; frame++) internal.tick(now += 20);
    expect(ctx.createBufferSource).toHaveBeenCalledOnce();
    expect(internal.externalAudioVoices.size).toBe(0);
  });

  it('cleans up a frame failure instead of leaving a playing flag with no animation loop', () => {
    const { internal, controller } = setup();
    vi.spyOn(internal, 'renderSceneAt').mockImplementationOnce(() => { throw new Error('GPU failed'); });
    internal.videoA.nativeTime(0.02);
    expect(() => internal.tick(now += 20)).not.toThrow();
    expect(controller.getIsPlaying()).toBe(false);
    expect(controller.getPlaybackStatus().phase).toBe('error');
    expect(internal.videoA.paused).toBe(true);
    expect(requestAnimationFrame).not.toHaveBeenCalled();
  });

  it('bounds a hung start, tries one reload, reports failure and can start again', () => {
    const { internal, controller } = setup();
    internal.videoA.readyState = 0;
    internal.videoA.load.mockClear();
    for (let frame = 0; frame < 320; frame++) internal.tick(now += 20);
    expect(internal.videoA.load).toHaveBeenCalledOnce();
    expect(controller.getIsPlaying()).toBe(false);
    expect(controller.getPlaybackStatus().phase).toBe('error');
    internal.videoA.metadata();
    internal.videoA.decoded();
    controller.play();
    internal.videoA.nativeTime(0.02);
    internal.tick(now += 20);
    expect(controller.getTime()).toBeGreaterThan(0);
    expect(controller.getPlaybackStatus().phase).toBe('playing');
  });

  it('reports a rejected audible Play rather than silently muting or retrying forever', async () => {
    const { internal, controller } = setup();
    controller.pause();
    internal.videoA.play.mockRejectedValueOnce(new DOMException('blocked', 'NotAllowedError'));
    controller.play();
    await Promise.resolve(); await Promise.resolve();
    expect(controller.getIsPlaying()).toBe(false);
    expect(controller.getPlaybackStatus().phase).toBe('error');
    expect(internal.autoplayMutedFallback).toBe(false);
  });

  it('recovers a running-but-frozen Safari audio clock without recreating voices every few frames', async () => {
    const { internal, controller, project, media } = setup([clip('a', 'a', 0, 10)]);
    const { ctx } = attachMusic(internal);
    controller.updateScene({ ...project, audioClips: [musicClip(10)] }, media);
    for (let frame = 1; frame <= 30; frame++) {
      internal.videoA.nativeTime(frame * 0.02);
      internal.tick(now += 20);
    }
    expect(ctx.createBufferSource).toHaveBeenCalledOnce();
    expect(ctx.suspend).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.resume).toHaveBeenCalledOnce();
    ctx.currentTime = 0.02;
    internal.videoA.nativeTime(0.62);
    internal.tick(now += 20);
    expect(internal.externalAudioVoices.size).toBe(1);
    expect(ctx.createBufferSource).toHaveBeenCalledTimes(2);
  });
});

describe('music clock coordination across repeated Play', () => {
  it('resumes interrupted audio even when video is waiting for that audio device', async () => {
    const { internal, controller, project, media } = setup([clip('a', 'a', 0, 10)]);
    const { ctx } = attachMusic(internal);
    ctx.state = 'interrupted';
    ctx.resume.mockImplementation(async () => { ctx.state = 'running'; });
    internal.videoA.readyState = 0;
    controller.updateScene({ ...project, audioClips: [musicClip(10)] }, media);
    expect(ctx.resume).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    internal.videoA.decoded();
    internal.videoA.nativeTime(0.02);
    ctx.currentTime = 0.02;
    internal.tick(now += 20);
    expect(controller.getTime()).toBeGreaterThan(0);
    expect(internal.externalAudioVoices.size).toBe(1);
  });

  it('does not carry an unresolved suspend operation into the next Play', async () => {
    const { internal, controller, project, media } = setup([clip('a', 'a', 0, 10)]);
    const { ctx } = attachMusic(internal);
    let finishSuspend!: () => void;
    ctx.suspend.mockImplementationOnce(() => new Promise<void>((resolve) => { finishSuspend = resolve; }));
    controller.updateScene({ ...project, audioClips: [musicClip(10)] }, media);
    internal.videoA.nativeTime(0.6);
    internal.tick(now += 600);
    expect(ctx.suspend).toHaveBeenCalledOnce();
    controller.pause();
    controller.play();
    internal.videoA.nativeTime(0.62);
    ctx.currentTime = 0.62;
    internal.tick(now += 20);
    expect(internal.externalAudioVoices.size).toBe(1);
    finishSuspend();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.resume).not.toHaveBeenCalled();
  });

  it('keeps one music voice when video time is reported in coarse 200ms steps', () => {
    const { internal, controller, project, media } = setup([clip('a', 'a', 0, 10)]);
    const { ctx, sources } = attachMusic(internal);
    controller.updateScene({ ...project, audioClips: [musicClip(10)] }, media);
    for (let frame = 1; frame <= 40; frame++) {
      ctx.currentTime = frame * 0.02;
      internal.videoA.nativeTime(Math.floor(frame / 10) * 0.2);
      internal.tick(now += 20);
    }
    expect(ctx.createBufferSource).toHaveBeenCalledOnce();
    expect(sources[0].stop).not.toHaveBeenCalled();
  });

  it('lets a slow initial audio clock start without a suspend or source restart storm', () => {
    const { internal, controller, project, media } = setup([clip('a', 'a', 0, 10)]);
    const { ctx } = attachMusic(internal);
    controller.updateScene({ ...project, audioClips: [musicClip(10)] }, media);
    for (let frame = 1; frame <= 15; frame++) {
      internal.videoA.nativeTime(frame * 0.02);
      internal.tick(now += 20);
    }
    expect(ctx.suspend).not.toHaveBeenCalled();
    expect(ctx.createBufferSource).toHaveBeenCalledOnce();
  });

  it('recovers a frozen audio clock while the video clock is also frozen', async () => {
    const { internal, controller, project, media } = setup([clip('a', 'a', 0, 10)]);
    const { ctx } = attachMusic(internal);
    controller.updateScene({ ...project, audioClips: [musicClip(10)] }, media);
    for (let frame = 0; frame < 35; frame++) internal.tick(now += 20);
    expect(ctx.suspend).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.resume).toHaveBeenCalledOnce();
    internal.videoA.nativeTime(0.02);
    ctx.currentTime = 0.02;
    internal.tick(now += 20);
    expect(controller.getTime()).toBeGreaterThan(0);
    expect(internal.externalAudioVoices.size).toBe(1);
  });

  it('does not interrupt added music for the intentional video seeks of a reversed clip', () => {
    const reversed = { ...clip('a', 'a', 0, 10), reversed: true };
    const { internal, controller, project, media } = setup([reversed]);
    attachMusic(internal);
    internal.videoA.paused = true;
    internal.videoA.seeking = true;
    controller.updateScene({ ...project, audioClips: [musicClip(10)] }, media);
    expect(internal.externalAudioVoices.size).toBe(1);
  });

  it('starts active streaming music once in the Play gesture without immediately aborting it', () => {
    const { internal, controller, project, media } = setup([clip('a', 'a', 0, 10)]);
    attachMusic(internal, true);
    const asset = { ...media.a, id: 'music', kind: 'audio' as const, objectUrl: 'blob:music' };
    controller.updateScene({ ...project, audioClips: [musicClip(10)] }, { ...media, music: asset });
    const song = internal.audioElements.get('music')!.el;
    song.metadata();
    song.decoded();
    controller.pause();
    song.play.mockClear();
    song.pause.mockClear();
    controller.play();
    expect(song.play).toHaveBeenCalledOnce();
    expect(song.pause).not.toHaveBeenCalled();
  });

  it('uses real audio clock progress even if the native resume promise has not settled', () => {
    const { internal, controller, project, media } = setup([clip('a', 'a', 0, 10)]);
    const { ctx } = attachMusic(internal);
    ctx.state = 'interrupted';
    ctx.resume.mockImplementation(() => new Promise(() => {}));
    controller.updateScene({ ...project, audioClips: [musicClip(10)] }, media);
    ctx.state = 'running';
    ctx.currentTime = 0.02;
    internal.videoA.nativeTime(0.02);
    internal.tick(now += 20);
    expect(internal.externalAudioVoices.size).toBe(1);
    expect(controller.getIsPlaying()).toBe(true);
  });

  it('waits for audio recovery before restarting a video paused by the shared device', () => {
    const { internal, controller, project, media } = setup([clip('a', 'a', 0, 10)]);
    const { ctx } = attachMusic(internal);
    ctx.state = 'interrupted';
    ctx.resume.mockImplementation(() => new Promise(() => {}));
    internal.videoA.paused = true;
    controller.updateScene({ ...project, audioClips: [musicClip(10)] }, media);
    internal.videoA.play.mockClear();
    for (let frame = 0; frame < 10; frame++) internal.tick(now += 20);
    expect(internal.videoA.play).not.toHaveBeenCalled();
    ctx.state = 'running';
    ctx.currentTime = 0.02;
    internal.tick(now += 20);
    internal.tick(now += 20);
    expect(internal.videoA.play).toHaveBeenCalledOnce();
    internal.videoA.nativeTime(0.02);
    ctx.currentTime = 0.04;
    internal.tick(now += 20);
    expect(controller.getTime()).toBeGreaterThan(0);
  });

  it('silences a streaming song during buffering and seeks it only once when video resumes', () => {
    const { internal, controller, project, media } = setup([clip('a', 'a', 0, 10)]);
    const { ctx } = attachMusic(internal, true);
    const asset = { ...media.a, id: 'music', kind: 'audio' as const, objectUrl: 'blob:music' };
    internal.currentTime = 0.5;
    internal.videoA.nativeTime(0.5);
    controller.updateScene({ ...project, audioClips: [musicClip(10)] }, { ...media, music: asset });
    const song = internal.audioElements.get('music')!.el;
    song.decoded();
    song.nativeTime(0.5);
    song.seeks = [];
    song.play.mockClear();
    song.pause.mockClear();
    internal.videoA.readyState = 0;
    const gain = ctx.createGain.mock.results[0].value.gain;
    gain.setTargetAtTime.mockClear();
    for (let frame = 1; frame <= 40; frame++) {
      ctx.currentTime = frame * 0.02;
      song.nativeTime(0.5 + ctx.currentTime);
      internal.tick(now += 20);
    }
    expect(song.pause).not.toHaveBeenCalled();
    expect(song.play).not.toHaveBeenCalled();
    expect(song.seeks).toEqual([]);
    internal.videoA.readyState = 2;
    internal.videoA.nativeTime(0.52);
    ctx.currentTime += 0.02;
    internal.tick(now += 20);
    expect(song.seeks).toEqual([0.52]);
    expect(song.play).not.toHaveBeenCalled();
    expect(gain.setTargetAtTime).not.toHaveBeenCalled();
    song.decoded();
    song.nativeTime(0.54);
    internal.videoA.nativeTime(0.54);
    ctx.currentTime += 0.02;
    internal.tick(now += 20);
    expect(gain.setTargetAtTime).toHaveBeenLastCalledWith(0.7, ctx.currentTime, 0.015);
  });

  it('recreates a failed audio device on the next Play without repeatedly reloading the video', () => {
    const { internal, controller, project, media } = setup([clip('a', 'a', 0, 10)]);
    const { ctx } = attachMusic(internal);
    ctx.state = 'interrupted';
    ctx.resume.mockImplementation(() => new Promise(() => {}));
    internal.videoA.readyState = 0;
    internal.videoA.load.mockClear();
    controller.updateScene({ ...project, audioClips: [musicClip(10)] }, media);
    for (let frame = 0; frame < 330; frame++) internal.tick(now += 20);
    expect(controller.getIsPlaying()).toBe(false);
    expect(controller.getPlaybackStatus().message).toContain('áudio');
    expect(internal.videoA.load).not.toHaveBeenCalled();
    const diagnostics = controller.getFailureDiagnostics()!;
    expect(diagnostics.reason).toBe('AudioTimeoutError');
    expect(diagnostics.audio.waitingMs).toBeGreaterThan(6000);
    expect(diagnostics.audio.requestPending).toBe(true);
    expect(diagnostics.video.readyState).toBe(0);
    expect(JSON.stringify(diagnostics)).not.toContain('blob:');
    diagnostics.audio.waitingMs = 0;
    expect(controller.getFailureDiagnostics()!.audio.waitingMs).toBeGreaterThan(6000);
    const healthy = { ...ctx, state: 'running', currentTime: 1,
      resume: vi.fn(async () => {}), close: vi.fn(async () => {}) };
    const createContext = vi.fn(function () { return healthy; });
    vi.stubGlobal('window', { setTimeout, clearTimeout, AudioContext: createContext });
    internal.videoA.decoded();
    controller.play();
    healthy.currentTime = 1.02;
    internal.videoA.nativeTime(0.02);
    internal.tick(now += 20);
    expect(createContext).toHaveBeenCalledOnce();
    expect(ctx.close).toHaveBeenCalledOnce();
    expect(internal.externalAudioCtx).toBe(healthy);
    expect(internal.externalAudioVoices.size).toBe(1);
    expect(controller.getPlaybackStatus().phase).toBe('playing');
    expect(controller.getFailureDiagnostics()).toBeNull();
  });
});

describe('iPhone Safari controller policy', () => {
  async function setupIPhone(clips?: TimelineClip[]) {
    vi.stubGlobal('navigator', { userAgent: 'iPhone', platform: 'iPhone', maxTouchPoints: 5 });
    vi.resetModules();
    const { PlaybackController: IPhoneController } = await import('../playback/PlaybackController');
    return setup(clips, IPhoneController);
  }

  it.each(['different files', 'trimmed same file'])('retries immediately if Safari pauses a pending preroll on unmute: %s', async (kind) => {
    const clips = kind === 'different files' ? undefined : [clip('a', 'shared'), clip('b', 'shared', 45), clip('c')];
    const { internal, controller, prepare } = await setupIPhone(clips);
    prepare();
    internal.videoB.pauseOnUnmute = true;
    internal.videoB.play.mockImplementationOnce(() => {
      internal.videoB.paused = false;
      return new Promise(() => {});
    });
    internal.currentTime = 0.98;
    internal.videoA.nativeTime(0.98);
    internal.syncActiveClipForPlayback(false);
    expect(internal.videoB.play).toHaveBeenCalledOnce();
    expect(internal.videoB.muted).toBe(true);
    expect(internal.videoA.muted).toBe(false);
    expect(internal.videoA.paused).toBe(false);

    internal.currentTime = 1.001;
    internal.syncActiveClipForPlayback(false);
    expect(internal.activeSlot).toBe('B');
    expect(internal.videoA.paused).toBe(true);
    expect(internal.videoA.muted).toBe(true);
    expect(internal.videoB.muted).toBe(false);
    expect(internal.videoB.play).toHaveBeenCalledTimes(2);
    expect(internal.videoB.paused).toBe(false);
    expect(internal.videoB.seeks).toEqual([45]);
    internal.videoB.nativeTime(45.017);
    internal.tick(now += 17);
    expect(controller.getTime()).toBeCloseTo(1.017, 3);
  });

  it('keeps the audible element playing across a contiguous same-file cut', async () => {
    const { internal, controller } = await setupIPhone([clip('a', 'shared'), clip('b', 'shared', 1)]);
    internal.videoA.pauseOnUnmute = true;
    internal.videoA.pause.mockClear();
    internal.currentTime = 0.99;
    internal.videoA.nativeTime(1.018);
    internal.tick(now += 18);
    expect(internal.activeSlot).toBe('A');
    expect(internal.videoA.pause).not.toHaveBeenCalled();
    expect(internal.videoA.play).not.toHaveBeenCalled();
    expect(internal.videoA.muted).toBe(false);
    expect(internal.videoA.seeks).toEqual([]);
    expect(controller.getTime()).toBeCloseTo(1.018, 5);
  });

  it('keeps an added Web Audio music voice running through a video slot change', async () => {
    const { internal, controller, project, media, prepare } = await setupIPhone();
    prepare();
    const source = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() };
    const gainNode = { connect: vi.fn(), disconnect: vi.fn(), gain: { setValueAtTime: vi.fn(), setTargetAtTime: vi.fn() } };
    const ctx = {
      state: 'running', currentTime: 0.99, destination: {}, close: vi.fn(async () => {}),
      createBufferSource: vi.fn(() => source), createGain: vi.fn(() => gainNode),
    };
    internal.externalAudioCtx = ctx as unknown as AudioContext;
    internal.decodedExternalAudioCache.set('music', { duration: 120, length: 48000, numberOfChannels: 2 } as AudioBuffer);
    const music: AudioTrackClip = {
      id: 'music', mediaId: 'music', name: 'music', sourceDuration: 120,
      trimStart: 0, trimEnd: 3, timelineStart: 0, volume: 0.7, muted: false,
      fadeIn: 0, fadeOut: 0, beats: [], ducking: createDefaultAudioDucking(), volumeKeyframes: [],
    };
    internal.currentTime = 0.99;
    controller.updateScene({ ...project, audioClips: [music] }, media);
    expect(source.start).toHaveBeenCalledOnce();
    internal.videoA.nativeTime(1.015);
    ctx.currentTime = 1.015;
    internal.tick(now += 25);
    expect(internal.activeSlot).toBe('B');
    internal.videoB.nativeTime(45.03);
    ctx.currentTime = 1.03;
    internal.tick(now += 15);
    expect(source.stop).not.toHaveBeenCalled();
    expect(source.start).toHaveBeenCalledOnce();
    expect(ctx.createBufferSource).toHaveBeenCalledOnce();
  });
});
