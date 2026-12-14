import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AudioTrackClip, MediaAsset, Project, TimelineClip } from '../../types/editor';
import { AudioDecodeCache, AUDIO_DECODE_CACHE_BYTES, canDecodeAudioInMemory, sharedAudioDecodeCache } from '../audio/audioDecodeCache';
import { AudioTimelineIndex, speechAnalysisSignature } from '../audio/audioPlaybackScheduling';
import { AudioTaskQueue } from '../audio/audioTaskQueue';
import { buildVarispeedWavAsync } from '../audio/audioProcessing';
import { detectBeatsFromBlob, detectBeatsFromPcm, detectBeatsFromPcmCooperative } from '../audio/beatDetector';
import { encodePcmToWavBlob, encodePcmToWavBlobCooperative, resamplePcmVarispeed, resamplePcmVarispeedCooperative } from '../audio/varispeedResampler';
import { PlaybackController } from '../playback/PlaybackController';
import { evaluateCachedVolumeKeyframes } from '../audio/audioGainEvaluator';
import { evaluateVolumeKeyframes } from '../math/timelineOps';
import { analyzeProjectVideoSpeechEnvelope } from '../audio/audioDucking';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function fakeBuffer(bytes: number): AudioBuffer {
  return { length: bytes / 4, numberOfChannels: 1, sampleRate: 48000, duration: bytes / 4 / 48000 } as AudioBuffer;
}
function audio(id: string, start = 0, duration = 1): AudioTrackClip {
  return { id, mediaId: id, name: id, timelineStart: start, sourceDuration: duration, trimStart: 0, trimEnd: duration,
    volume: 1, muted: false, fadeIn: 0, fadeOut: 0, beats: [], volumeKeyframes: [],
    ducking: { enabled: false, reductionPct: 50, threshold: 0.1, attackSec: 0.1, releaseSec: 0.2 } };
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); sharedAudioDecodeCache.clear(); });

describe('bounded audio preparation', () => {
  it('shares a single decode across concurrent waveform/playback/analysis requests for one Blob', async () => {
    const cache = new AudioDecodeCache(100);
    const source = new Blob(['source']);
    const ready = deferred<AudioBuffer>();
    const decode = vi.fn(() => ready.promise);
    const one = cache.decode(source, decode);
    const two = cache.decode(source, decode);
    const three = cache.decode(source, decode);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(decode).toHaveBeenCalledOnce();
    ready.resolve(fakeBuffer(40));
    expect(await two).toBe(await one);
    expect(await three).toBe(await one);
    await cache.decode(source, decode);
    expect(decode).toHaveBeenCalledOnce();
  });

  it('serializes native decodes of different files and bounds retained PCM by bytes', async () => {
    const cache = new AudioDecodeCache(80);
    const first = deferred<AudioBuffer>();
    const decodeOne = vi.fn(() => first.promise);
    const decodeTwo = vi.fn(async () => fakeBuffer(60));
    const one = cache.decode(new Blob(['one']), decodeOne);
    const two = cache.decode(new Blob(['two']), decodeTwo);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(decodeTwo).not.toHaveBeenCalled();
    first.resolve(fakeBuffer(60));
    await Promise.all([one, two]);
    expect(cache.byteLength).toBe(60);
    expect(cache.size).toBe(1);
  });

  it('does not repopulate cleared caches when an old browser decode completes', async () => {
    const cache = new AudioDecodeCache(80);
    const ready = deferred<AudioBuffer>();
    const pending = cache.decode(new Blob(['source']), () => ready.promise);
    cache.clear();
    ready.resolve(fakeBuffer(40));
    await pending;
    expect(cache.byteLength).toBe(0);
    expect(cache.size).toBe(0);
  });

  it('does not start cancelled tasks queued behind a native decode', async () => {
    const queue = new AudioTaskQueue();
    const gate = deferred<void>();
    const running = queue.run(() => gate.promise);
    const controller = new AbortController();
    const work = vi.fn(async () => 2);
    const pending = queue.run(work, controller.signal);
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await rejected;
    gate.resolve();
    await running;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(work).not.toHaveBeenCalled();
  });

  it('checks decoded duration rather than accepting a small compressed thirty-minute song', async () => {
    expect(canDecodeAudioInMemory(1800, 10 * 1024 * 1024)).toBe(false);
    expect(canDecodeAudioInMemory(120, 10 * 1024 * 1024)).toBe(true);
    await expect(detectBeatsFromBlob(new Blob(['tiny compressed file']), 'medium', 1800)).rejects.toThrow('longo demais');
  });

  it('prepares ten overlapping long songs without decoding 690 MB of PCM for playback', async () => {
    type Harness = {
      prewarmExternalAudioBuffers: (project: Project) => void;
      decodedExternalAudioCache: Map<string, AudioBuffer | null>;
      audioElements: Map<string, unknown>;
      audioTimelineIndex: AudioTimelineIndex;
    };
    const controller = Object.create(PlaybackController.prototype) as Harness;
    const clips = Array.from({ length: 10 }, (_, i) => audio(`audio${i}`, 0, 180));
    const mediaMap: Record<string, MediaAsset> = {};
    for (const clip of clips) mediaMap[clip.mediaId] = { id: clip.mediaId, name: clip.name, kind: 'audio',
      duration: 180, width: 0, height: 0, blob: new Blob([clip.id]), objectUrl: `blob:${clip.id}`, sizeBytes: 20, thumbnails: [] };
    const decode = vi.fn();
    vi.stubGlobal('document', { createElement: () => ({ readyState: 0, paused: true,
      addEventListener: vi.fn(), load: vi.fn(), pause: vi.fn() }) });
    Object.assign(controller, { audioPreparationSuspended: false, currentTime: 0, lastExternalPrewarmPerf: 0,
      mediaMap, isPlaying: false, audioLifecycle: new AbortController(), externalAudioBlobs: new Map(),
      decodedExternalAudioCache: new Map(), decodingExternalAudioIds: new Set(), audioTimelineIndex: new AudioTimelineIndex(),
      audioElements: new Map(), domHost: { appendChild: vi.fn() },
      getDecodeAudioContext: () => ({ decodeAudioData: decode }) });
    controller.audioTimelineIndex.update(clips);
    const project = { audioClips: clips, globalMuted: false } as Project;
    controller.prewarmExternalAudioBuffers(project);
    controller.prewarmExternalAudioBuffers(project);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(decode).not.toHaveBeenCalled();
    expect(controller.audioElements.size).toBe(10);
    expect([...controller.decodedExternalAudioCache.values()].filter((value) => value === null)).toHaveLength(10);
    const retained = [...controller.decodedExternalAudioCache.values()].reduce((sum, value) => sum + (value ? value.length * 4 : 0), 0);
    expect(retained).toBe(0);
  });

  it('streams long audio through one gain node and releases it when its timeline range ends', async () => {
    const clip = { ...audio('long', 0, 1800), volume: 1.6 };
    const source = { connect: vi.fn(), disconnect: vi.fn() };
    const gain = { connect: vi.fn(), disconnect: vi.fn(), gain: { setTargetAtTime: vi.fn() } };
    const context = { currentTime: 0, state: 'running', destination: {}, createMediaElementSource: vi.fn(() => source), createGain: vi.fn(() => gain) };
    const element = { paused: true, readyState: 1, seeking: false, currentTime: 0, volume: 1, muted: false,
      addEventListener: vi.fn(),
      play: vi.fn(async () => {}), pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn(), remove: vi.fn() };
    vi.stubGlobal('document', { createElement: () => element });
    type Harness = { syncExternalAudioClips: (force: boolean) => void; currentTime: number; audioElements: Map<string, unknown> };
    const controller = Object.create(PlaybackController.prototype) as Harness;
    const index = new AudioTimelineIndex();
    index.update([clip]);
    Object.assign(controller, { project: { audioClips: [clip], globalMuted: false }, currentTime: 5,
      mediaMap: { long: { objectUrl: 'blob:long' } }, isPlaying: true, audioPreparationSuspended: false,
      audioTimelineIndex: index, lastExternalPrewarmPerf: Infinity, externalAudioVoices: new Map(),
      decodedExternalAudioCache: new Map([['long', null]]), duckingGainCache: new Map(), audioElements: new Map(),
      streamingAudioNodes: new Map(), externalAudioCtx: context, lastExternalDiagSig: '',
      externalContextWaitAt: null, lastExternalClock: -1, lastExternalClockAt: 0,
      domHost: { appendChild: vi.fn(), setAttribute: vi.fn() } });
    controller.syncExternalAudioClips(false);
    controller.syncExternalAudioClips(false);
    expect(context.createMediaElementSource).toHaveBeenCalledOnce();
    expect(gain.gain.setTargetAtTime).toHaveBeenCalledOnce();
    expect(gain.gain.setTargetAtTime).toHaveBeenCalledWith(1.6, 0, 0.015);
    expect(element.volume).toBe(1);
    controller.currentTime = 1801;
    controller.syncExternalAudioClips(false);
    expect(source.disconnect).toHaveBeenCalledOnce();
    expect(gain.disconnect).toHaveBeenCalledOnce();
    expect(element.remove).toHaveBeenCalledOnce();
    expect(controller.audioElements.size).toBe(0);
  });

  it('decodes each of seven alternating speech sources once across one hundred cuts', async () => {
    const decode = vi.fn(async (data: ArrayBuffer) => {
      const sourceId = new Uint8Array(data)[0];
      const channel = new Float32Array(48000).fill((sourceId + 1) * 0.05);
      return { numberOfChannels: 1, length: channel.length, sampleRate: 48000, duration: 1,
        getChannelData: () => channel } as unknown as AudioBuffer;
    });
    class AnalysisContext { decodeAudioData = decode; }
    vi.stubGlobal('window', { OfflineAudioContext: AnalysisContext });
    const mediaMap: Record<string, MediaAsset> = {};
    for (let source = 0; source < 7; source++) {
      const id = `source${source}`;
      mediaMap[id] = { id, name: id, kind: 'video', duration: 1, width: 16, height: 9,
        blob: new Blob([new Uint8Array([source])]), sizeBytes: 1, objectUrl: `blob:${id}`, thumbnails: [] };
    }
    const clips = Array.from({ length: 100 }, (_, index) => ({
      id: `clip${index}`, mediaId: `source${index % 7}`, timelineStart: index,
      trimStart: 0, trimEnd: 1, sourceDuration: 1, speed: 1,
      speedRamp: { enabled: false, preset: 'none', points: [] },
      muted: false, isFreezeFrame: false, reversed: false, volume: 1,
    } as unknown as TimelineClip));
    const result = await analyzeProjectVideoSpeechEnvelope({ clips, globalMuted: false } as Project, mediaMap);
    expect(decode).toHaveBeenCalledTimes(7);
    expect(sharedAudioDecodeCache.size).toBeLessThanOrEqual(6);
    expect(sharedAudioDecodeCache.byteLength).toBeLessThanOrEqual(AUDIO_DECODE_CACHE_BYTES);
    for (let index = 0; index < clips.length; index++) {
      // Inspect inside each cut, avoiding its shared boundary with the next source.
      expect(result!.rms[index * 20 + 10]).toBeCloseTo((index % 7 + 1) * 0.05, 6);
    }
  });

  it('waits for playback to yield before beginning a background speech decode', async () => {
    const ready = deferred<void>();
    const channel = new Float32Array(48000).fill(0.25);
    const decode = vi.spyOn(sharedAudioDecodeCache, 'decode').mockResolvedValue({ duration: 1,
      numberOfChannels: 1, length: channel.length, sampleRate: 48000, getChannelData: () => channel } as unknown as AudioBuffer);
    try {
      const clip = { id: 'clip', mediaId: 'source', trimStart: 0, trimEnd: 1, timelineStart: 0,
        speed: 1, muted: false, volume: 1, reversed: false, isFreezeFrame: false } as TimelineClip;
      const asset = { kind: 'video', duration: 1, sizeBytes: 10, blob: new Blob(['source']) } as MediaAsset;
      const pending = analyzeProjectVideoSpeechEnvelope({ clips: [clip], globalMuted: false } as Project,
        { source: asset }, undefined, () => ready.promise);
      await Promise.resolve();
      expect(decode).not.toHaveBeenCalled();
      ready.resolve();
      expect((await pending)!.rms[10]).toBeCloseTo(0.25);
      expect(decode).toHaveBeenCalledOnce();
    } finally { decode.mockRestore(); }
  });
});

describe('audio timeline indexing', () => {
  it('finds overlapping long tracks and preloads only nearby clips in a 10,000-clip project', () => {
    const index = new AudioTimelineIndex();
    index.update([audio('long', 0, 20_000), ...Array.from({ length: 10_000 }, (_, i) => audio(`cut${i}`, i * 2))]);
    expect(index.activeAt(10_000.5).map((clip) => clip.id)).toEqual(['long', 'cut5000']);
    expect(index.lastQueryVisits).toBeLessThan(100);
    expect(index.preloadAt(10_000.5).map((clip) => clip.id)).toEqual(['long', 'cut5000', 'cut5001', 'cut5002']);
  });

  it('updates gain edits without changing the timeline geometry and handles seeks/removal', () => {
    const index = new AudioTimelineIndex();
    const clip = audio('music', 0, 10);
    index.update([clip]);
    index.update([{ ...clip, volume: 0.3 }]);
    expect(index.activeAt(5)[0].volume).toBe(0.3);
    expect(index.activeAt(11)).toEqual([]);
    expect(index.activeAt(1)).toHaveLength(1);
    index.update([]);
    expect(index.activeAt(1)).toEqual([]);
  });

  it('reuses speech analysis for visual edits and invalidates it for source timing/reverse changes', () => {
    const clip = { id: 'video', mediaId: 'source', trimStart: 0, trimEnd: 2, timelineStart: 0, speed: 1,
      speedRamp: { enabled: false, preset: 'none', points: [] }, muted: false, volume: 1, reversed: false } as unknown as TimelineClip;
    const project = { id: 'project', clips: [clip], globalMuted: false } as Project;
    const source: Record<string, MediaAsset> = { source: { id: 'source', name: 'source', objectUrl: 'blob:original',
      kind: 'video', duration: 2, width: 16, height: 9, blob: new Blob(['source']), sizeBytes: 6, thumbnails: [] } };
    const signature = speechAnalysisSignature(project, source);
    expect(speechAnalysisSignature({ ...project, clips: [{ ...clip, rotation: 90 }] }, source)).toBe(signature);
    expect(speechAnalysisSignature({ ...project, clips: [{ ...clip, reversed: true }] }, source)).not.toBe(signature);
    expect(speechAnalysisSignature(project, { source: { ...source.source, objectUrl: 'blob:relinked' } })).not.toBe(signature);
  });

  it('evaluates unsorted volume automation identically without sorting every frame', () => {
    const keys = [{ id: 'end', time: 2, volume: 0.7 }, { id: 'start', time: 0, volume: 0.1 },
      { id: 'middle', time: 1, volume: 1.5 }, { id: 'duplicate', time: 1, volume: 1.8 }];
    for (let time = 0; time < 2.5; time += 0.02) {
      expect(evaluateCachedVolumeKeyframes(1, keys, time)).toBeCloseTo(evaluateVolumeKeyframes(1, keys, time), 12);
    }
    expect(keys[0].id).toBe('end');
    const changed = keys.map((key) => ({ ...key, volume: key.volume / 2 }));
    expect(evaluateCachedVolumeKeyframes(1, changed, 1.5)).toBeCloseTo(evaluateVolumeKeyframes(1, changed, 1.5));
  });
});

describe('PCM work outside long UI tasks', () => {
  it('cooperatively produces sample-identical ramp/reverse PCM and WAV bytes', async () => {
    const source = new Float32Array(48000);
    for (let i = 0; i < source.length; i++) source[i] = Math.sin(i * 0.04) * 0.5;
    const params = { srcChannels: [source], srcSampleRate: 48000, outSampleRate: 48000, trimStart: 0, trimEnd: 1,
      speed: 1, reversed: true, speedRamp: { enabled: true, preset: 'custom' as const,
        points: [{ t: 0, speed: 0.5 }, { t: 1, speed: 1.5 }] } };
    const sync = resamplePcmVarispeed(params);
    let inputRan = false;
    setTimeout(() => { inputRan = true; }, 0);
    const cooperative = await resamplePcmVarispeedCooperative(params);
    expect(inputRan).toBe(true);
    expect(cooperative.channels[0]).toEqual(sync.channels[0]);
    const wav = await encodePcmToWavBlobCooperative(cooperative.channels, cooperative.sampleRate);
    expect(new Uint8Array(await wav.arrayBuffer())).toEqual(new Uint8Array(await encodePcmToWavBlob(sync.channels, sync.sampleRate).arrayBuffer()));
  });

  it('preserves beat results while yielding during PCM analysis', async () => {
    const samples = new Float32Array(48000);
    for (let i = 0; i < samples.length; i++) samples[i] = i % 12000 < 1000 ? 0.7 * Math.sin(i * 0.02) : 0;
    expect(await detectBeatsFromPcmCooperative(samples, 48000)).toEqual(detectBeatsFromPcm(samples, 48000));
  });

  it('cancels cooperative processing before converting a whole clip', async () => {
    const controller = new AbortController();
    const pending = resamplePcmVarispeedCooperative({ srcChannels: [new Float32Array(48000)], srcSampleRate: 48000,
      outSampleRate: 48000, trimStart: 0, trimEnd: 1, speed: 0.2 }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('cleans worker timer/listener when postMessage fails and uses the cooperative fallback', async () => {
    vi.useFakeTimers();
    const terminate = vi.fn();
    class BrokenWorker { terminate = terminate; postMessage() { throw new Error('blocked worker'); } }
    vi.stubGlobal('Worker', BrokenWorker);
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const pending = buildVarispeedWavAsync({ srcChannels: [new Float32Array(100)], srcSampleRate: 48000,
      outSampleRate: 48000, trimStart: 0, trimEnd: 0.002, speed: 1 }, controller.signal);
    const result = await pending;
    expect(result.blob.size).toBeGreaterThan(44);
    expect(terminate).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('handles worker startup failure after yielding to copy a long audio source', async () => {
    const terminate = vi.fn();
    class FailedStartupWorker {
      onerror: (() => void) | null = null;
      terminate = terminate;
      constructor() { queueMicrotask(() => this.onerror?.()); }
      postMessage() {}
    }
    vi.stubGlobal('Worker', FailedStartupWorker);
    const source = new Float32Array(300_000).fill(0.25);
    let inputRan = false;
    setTimeout(() => { inputRan = true; }, 0);
    const result = await buildVarispeedWavAsync({ srcChannels: [source], srcSampleRate: 48000,
      outSampleRate: 48000, trimStart: 0, trimEnd: 0.002, speed: 1 });
    expect(inputRan).toBe(true);
    expect(result.blob.size).toBeGreaterThan(44);
    expect(terminate).toHaveBeenCalledOnce();
    expect(source.length).toBe(300_000);
    expect(source[299_999]).toBe(0.25);
  });
});
