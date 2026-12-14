import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioTrackClip, MediaAsset, OverlayClip, Project, TimelineClip } from '../../types/editor';
import { createDefaultAdjustments } from '../../constants/adjustments';
import { createDefaultAudioDucking, createDefaultCanvasBackground, createDefaultCrop, createDefaultMask } from '../math/timelineOps';
import { createDefaultSpeedRamp } from '../math/speedRamp';
import { buildPassThroughAacTimeline, getPassThroughSpans, prepareExportAudio, renderMixedAudioBuffer } from '../export/audio/exportAudio';
import { normalizeAacPacket } from '../export/audio/aacPacket';

const parseTrack = vi.hoisted(() => vi.fn());
vi.mock('../audio/mp4AudioExtractor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../audio/mp4AudioExtractor')>()),
  parseMp4AudioTrackFromBlob: parseTrack,
}));

function clip(patch: Partial<TimelineClip> = {}): TimelineClip {
  return { id: 'video', mediaId: 'media', name: 'Video', sourceDuration: 1, trimStart: 0, trimEnd: 1,
    timelineStart: 0, speed: 1, speedRamp: createDefaultSpeedRamp(), reversed: false, isFreezeFrame: false,
    volume: 1, muted: false, mirrorH: false, mirrorV: false, rotation: 0, scaleMode: 'fit',
    crop: createDefaultCrop(), mask: createDefaultMask(), keyframes: [], adjustments: createDefaultAdjustments(),
    animation: { inType: 'none', inDuration: 0, outType: 'none', outDuration: 0 }, ...patch };
}
function project(patch: Partial<Project> = {}): Project {
  return { id: 'project', name: 'Test', createdAt: 0, updatedAt: 0, aspectRatio: '16:9', clips: [clip()],
    overlayClips: [], audioClips: [], adjustmentClips: [], textClips: [], canvasBackground: createDefaultCanvasBackground(),
    globalAdjustments: createDefaultAdjustments(), globalMask: createDefaultMask(), hasGlobalAdjustmentLayer: false,
    globalMuted: false, exportSettings: { resolution: '720p', fps: 30, bitratePreset: 'recommended', customBitrateMbps: 20 }, ...patch };
}
function overlay(patch: Partial<OverlayClip> = {}): OverlayClip {
  return { id: 'overlay', mediaId: 'media', kind: 'video', name: 'Overlay', sourceDuration: 1, trimStart: 0,
    trimEnd: 1, timelineStart: 0, x: 0.5, y: 0.5, scale: 1, rotationDeg: 0, opacity: 1, blendMode: 'normal',
    mask: createDefaultMask(), volume: 0.6, muted: false, ...patch };
}
function audio(patch: Partial<AudioTrackClip> = {}): AudioTrackClip {
  return { id: 'audio', mediaId: 'media', name: 'Music', sourceDuration: 1, trimStart: 0, trimEnd: 1,
    timelineStart: 0, volume: 1, muted: false, fadeIn: 0, fadeOut: 0, beats: [],
    ducking: createDefaultAudioDucking(), volumeKeyframes: [], ...patch };
}
const media: MediaAsset = { id: 'media', name: 'media.mp4', kind: 'video', duration: 1, width: 16, height: 9,
  blob: new Blob(['test']), objectUrl: 'blob:test', sizeBytes: 4, thumbnails: [] };

function buffer(channels = 2, length = 48000, sampleRate = 48000): AudioBuffer {
  const data = Array.from({ length: channels }, () => new Float32Array(length).fill(0.25));
  return { numberOfChannels: channels, length, sampleRate, duration: length / sampleRate,
    getChannelData: (channel: number) => data[channel] } as AudioBuffer;
}

type FakeSource = {
  buffer: AudioBuffer | null;
  playbackRate: { value: number };
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
};
type FakeGain = {
  gain: { setValueAtTime: ReturnType<typeof vi.fn>; linearRampToValueAtTime: ReturnType<typeof vi.fn> };
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
};
class FakeOfflineContext {
  static instances: FakeOfflineContext[] = [];
  static decode = vi.fn(async () => buffer());
  destination = {};
  sources: FakeSource[] = [];
  gains: FakeGain[] = [];
  result: AudioBuffer;
  constructor(channels: number, length: number, public sampleRate: number) {
    this.result = buffer(channels, length, sampleRate);
    FakeOfflineContext.instances.push(this);
  }
  decodeAudioData = FakeOfflineContext.decode;
  createBuffer(channels: number, length: number, sr: number) { return buffer(channels, length, sr); }
  createBufferSource(): FakeSource {
    const source = { buffer: null as AudioBuffer | null, playbackRate: { value: 1 }, connect: vi.fn(),
      disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() };
    this.sources.push(source);
    return source;
  }
  createGain(): FakeGain {
    const gain = { gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() }, connect: vi.fn(), disconnect: vi.fn() };
    this.gains.push(gain);
    return gain;
  }
  startRendering = vi.fn(async () => this.result);
}

beforeEach(() => {
  parseTrack.mockReset().mockResolvedValue(null);
  FakeOfflineContext.instances = [];
  FakeOfflineContext.decode.mockReset().mockImplementation(async () => buffer());
  vi.stubGlobal('window', { OfflineAudioContext: FakeOfflineContext });
  vi.stubGlobal('AudioEncoder', undefined);
  vi.stubGlobal('AudioData', undefined);
});
afterEach(() => vi.unstubAllGlobals());

describe('faithful export audio', () => {
  it.each(['empty', 'wrong channels', 'truncated ADTS'])('rejects %s AAC instead of muxing undecodable audio', (kind) => {
    const bytes = kind === 'empty' ? new Uint8Array() : kind === 'truncated ADTS'
      ? new Uint8Array([0xff, 0xf1, 0x4c]) : new Uint8Array([0x21, 0, 0, 0, 0, 0x1c]);
    const description = kind === 'wrong channels' ? new Uint8Array([0x11, 0x88]) : undefined;
    expect(() => normalizeAacPacket(bytes, 48000, 2, description)).toThrow();
  });

  it('falls back with the complete mix if the encoder silently outputs only its first packet', async () => {
    let emitted = false;
    const close = vi.fn();
    class PartialEncoder {
      static async isConfigSupported(config: AudioEncoderConfig) { return { supported: true, config }; }
      state = 'configured'; encodeQueueSize = 0;
      constructor(private callbacks: AudioEncoderInit) {}
      configure() {}
      encode() {
        if (emitted) return;
        emitted = true;
        this.callbacks.output({ byteLength: 6, type: 'key', timestamp: 0, duration: 21333,
          copyTo: (out: Uint8Array) => out.set([0x21, 0, 0, 0, 0, 0x1c]),
        } as unknown as EncodedAudioChunk, {});
      }
      async flush() {}
      close = close;
    }
    vi.stubGlobal('AudioEncoder', PartialEncoder);
    vi.stubGlobal('AudioData', class { close() {} });
    const plan = await prepareExportAudio(project({ clips: [clip({ muted: true })], audioClips: [audio()] }), { media }, 1);
    expect(plan.mode).toBe('record');
    if (plan.mode === 'record') expect(plan.audioBuffer.duration).toBe(1);
    expect(close).toHaveBeenCalledOnce();
    expect(FakeOfflineContext.decode).toHaveBeenCalledOnce();
  });

  it('does not export without an imported song when its media is missing', async () => {
    const p = project({ clips: [clip({ muted: true })], audioClips: [audio()] });
    await expect(prepareExportAudio(p, {}, 1)).rejects.toThrow('Music');
  });

  it('does not silently omit a music track when decoding provides none of its trimmed range', async () => {
    FakeOfflineContext.decode.mockResolvedValue(buffer(2, 4800));
    const p = project({ clips: [clip({ muted: true })], audioClips: [audio({ trimStart: 0.5 })] });
    await expect(prepareExportAudio(p, { media: { ...media, kind: 'audio' } }, 1)).rejects.toThrow('áudio');
  });

  it('writes a valid AAC config when the encoder supplies an empty description', async () => {
    class Encoder {
      static isConfigSupported = vi.fn(async (config: AudioEncoderConfig) => ({ supported: true, config }));
      state = 'configured'; encodeQueueSize = 0;
      constructor(private callbacks: AudioEncoderInit) {}
      configure() {}
      encode(data: { init: AudioDataInit }) {
        this.callbacks.output({ byteLength: 6, type: 'key', timestamp: data.init.timestamp,
          duration: data.init.numberOfFrames / data.init.sampleRate * 1e6,
          copyTo: (out: Uint8Array) => out.set([0x21, 0, 0, 0, 0, 0x1c]),
        } as unknown as EncodedAudioChunk, { decoderConfig: { codec: 'mp4a.40.2', sampleRate: 48000,
          numberOfChannels: 2, description: new Uint8Array() } });
      }
      flush = vi.fn(async () => {});
      close() { this.state = 'closed'; }
    }
    vi.stubGlobal('AudioEncoder', Encoder);
    vi.stubGlobal('AudioData', class { constructor(public init: AudioDataInit) {} close() {} });
    const plan = await prepareExportAudio(project({ clips: [clip({ muted: true })], audioClips: [audio()] }), { media }, 1);
    expect(plan.mode).toBe('encoded');
    if (plan.mode === 'encoded') expect(plan.track?.packets[0].description).toEqual(new Uint8Array([0x11, 0x90]));
  });

  it('mixes the only audible overlay even with all primary clips muted', async () => {
    const result = await renderMixedAudioBuffer(project({ clips: [clip({ muted: true })], overlayClips: [overlay()] }), { media }, 1);
    const ctx = FakeOfflineContext.instances[0];
    expect(result).toBe(ctx.result);
    expect(ctx.sources).toHaveLength(1);
    expect(ctx.sources[0].start).toHaveBeenCalledWith(0, 0, 1);
    expect(ctx.gains[0].gain.setValueAtTime).toHaveBeenCalledWith(0.6, 0);
    expect(ctx.sources[0].disconnect).toHaveBeenCalledOnce();
  });

  it.each([
    ['volume', { volume: 0.5 }], ['reverse', { reversed: true }], ['speed', { speed: 0.5 }],
    ['ramp', { speedRamp: { enabled: true, preset: 'custom', points: [{ t: 0, speed: 1 }, { t: 1, speed: 2 }] } }],
    ['fade', { animation: { inType: 'fade', inDuration: 0.2, outType: 'none', outDuration: 0 } }],
  ] as Array<[string, Partial<TimelineClip>]>)('does not replace edited %s with copied AAC or silence', async (_label, patch) => {
    const p = project({ clips: [clip(patch)] });
    expect(await buildPassThroughAacTimeline(p, { media }, 1)).toBeNull();
    const plan = await prepareExportAudio(p, { media }, 1);
    expect(plan.mode).toBe('record');
    if (plan.mode === 'record') expect(plan.audioBuffer).toBe(FakeOfflineContext.instances[0].result);
    expect(FakeOfflineContext.instances).toHaveLength(1);
  });

  it('rejects packet copy for overlapping music and for ducking, fades or volume keyframes', () => {
    expect(getPassThroughSpans(project({ audioClips: [audio()] }))).toBeNull();
    for (const patch of [{ fadeOut: 0.3 }, { ducking: { ...createDefaultAudioDucking(), enabled: true } },
      { volumeKeyframes: [{ id: 'volume', time: 0, volume: 0.5 }] }]) {
      expect(getPassThroughSpans(project({ clips: [clip({ muted: true })], audioClips: [audio(patch)] }))).toBeNull();
    }
  });

  it('keeps audio whose volume keyframe raises an initially zero base volume', async () => {
    const p = project({ clips: [clip({ muted: true })], audioClips: [audio({ volume: 0,
      volumeKeyframes: [{ id: 'raise', time: 0, volume: 0.5 }] })] });
    const plan = await prepareExportAudio(p, { media }, 1);
    expect(plan.mode).toBe('record');
    expect(FakeOfflineContext.instances[0].sources).toHaveLength(1);
    expect(FakeOfflineContext.instances[0].gains[0].gain.setValueAtTime).toHaveBeenCalledWith(0.5, 0);
  });

  it('keeps nonoverlapping unmodified audio layers eligible for packet copy', () => {
    const spans = getPassThroughSpans(project({ audioClips: [audio({ timelineStart: 1 })],
      overlayClips: [overlay({ timelineStart: 2, volume: 1 })] }));
    expect(spans?.map((span) => span.timelineStart)).toEqual([0, 1, 2]);
  });

  it('reuses the mixed PCM when the AAC encoder fails and closes that encoder', async () => {
    const close = vi.fn();
    class FailingEncoder {
      static isConfigSupported = vi.fn(async (config: AudioEncoderConfig) => ({ supported: true, config }));
      state = 'configured'; encodeQueueSize = 0;
      configure() { throw new Error('codec failure'); }
      close = close;
    }
    vi.stubGlobal('AudioEncoder', FailingEncoder);
    vi.stubGlobal('AudioData', class {});
    const plan = await prepareExportAudio(project({ clips: [clip({ volume: 0.5 })] }), { media }, 1);
    expect(plan.mode).toBe('record');
    if (plan.mode === 'record') expect(plan.audioBuffer).toBe(FakeOfflineContext.instances[0].result);
    expect(FakeOfflineContext.decode).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it('accepts a video without an audio track, but fails for an unreadable imported audio file', async () => {
    FakeOfflineContext.decode.mockRejectedValue(new Error('no decoded audio'));
    expect(await renderMixedAudioBuffer(project(), { media }, 1)).toBeNull();
    await expect(renderMixedAudioBuffer(project({ clips: [clip({ muted: true })], audioClips: [audio()] }),
      { media: { ...media, kind: 'audio' } }, 1)).rejects.toThrow('não pôde ser decodificado');
  });

  it('reports unreadable known AAC instead of silently dropping it from a video', async () => {
    FakeOfflineContext.decode.mockRejectedValue(new Error('broken AAC'));
    parseTrack.mockResolvedValue({ codec: 'mp4a', timescale: 48000, sampleRate: 48000, channelCount: 2,
      audioObjectType: 2, samplingFreqIndex: 3, channelConfig: 2, ascBytes: new Uint8Array([0x11, 0x90]),
      durationSec: 1, samples: [{ offset: 0, size: 4, startSec: 0, durationSec: 1 }] });
    await expect(renderMixedAudioBuffer(project(), { media }, 1)).rejects.toThrow('Não foi possível decodificar');
  });

  it('cancels a pending browser decode without waiting for it to resolve', async () => {
    FakeOfflineContext.decode.mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const pending = renderMixedAudioBuffer(project(), { media }, 1, controller.signal);
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await assertion;
    expect(FakeOfflineContext.instances[0].startRendering).not.toHaveBeenCalled();
  });
});
