import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultAdjustments } from '../../constants/adjustments';
import type { FrameInterpolationMode, MediaAsset, Project, TimelineClip } from '../../types/editor';
import { createDefaultAudioDucking, createDefaultCanvasBackground, createDefaultCrop, createDefaultMask } from '../math/timelineOps';
import { createDefaultSpeedRamp } from '../math/speedRamp';
import { parseMp4AudioTrackFromBlob, writeAdtsHeader, type Mp4AudioTrackInfo } from '../audio/mp4AudioExtractor';
import { parseMp4VideoTrackFromBlob, type Mp4VideoTrackInfo } from '../export/mp4VideoDemuxer';
import { exportProjectVideo } from '../export/VideoExporter';
import { verifyMp4AudioTrack } from '../export/audio/exportAudioValidation';

const draws = vi.hoisted(() => vi.fn());
vi.mock('../webgl/VideoRenderer', () => ({ VideoRenderer: class {
  renderFrame = draws; clearBlack = vi.fn(); dispose = vi.fn();
} }));
vi.mock('../export/mp4VideoDemuxer', async (original) => ({
  ...(await original<typeof import('../export/mp4VideoDemuxer')>()),
  Mp4HardwareVideoStepper: class {
    static async create() { return new this(); }
    track = { displayRotationDeg: 0 };
    async getFramePairAt(time: number, interpolate: boolean) {
      const frame = { codedWidth: 1920, codedHeight: 1080, displayWidth: 1920, displayHeight: 1080 };
      return { frameA: frame, frameB: interpolate ? frame : null, alpha: 0.5, sourcePtsUs: Math.round(time * 1e6) };
    }
    dispose() {}
  },
}));

let fixture: Uint8Array<ArrayBuffer>;
let video: Mp4VideoTrackInfo;
let audio: Mp4AudioTrackInfo;
let packetFormat: 'empty-config' | 'adts' = 'empty-config';
const configuredVideo = vi.fn();
const pcmSources: Array<{ start: ReturnType<typeof vi.fn>; buffer: AudioBuffer | null }> = [];
const inputPcmPeaks: number[] = [];

function pcmBuffer(length: number, sampleRate: number): AudioBuffer {
  const channels = [440, 880].map((frequency) => Float32Array.from({ length },
    (_, index) => 0.2 * Math.sin(2 * Math.PI * frequency * index / sampleRate)));
  return { length, sampleRate, numberOfChannels: 2, duration: length / sampleRate,
    getChannelData: (channel: number) => channels[channel] } as AudioBuffer;
}

class OfflineContext {
  destination = {};
  constructor(_channels: number, private length: number, private sampleRate: number) {}
  async decodeAudioData() { return pcmBuffer(24000, 48000); }
  createBufferSource() {
    const source = { start: vi.fn(), stop: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), buffer: null };
    pcmSources.push(source);
    return source;
  }
  createGain() {
    return { connect: vi.fn(), disconnect: vi.fn(), gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() } };
  }
  async startRendering() { return pcmBuffer(this.length, this.sampleRate); }
}

// Native encoding is replaced with genuine, pre-encoded tone/video packets.
// Mixing setup, PCM submission, AAC normalization, MP4 muxer and Blob sink run
// through production code. This does not execute Safari codecs or GPU shaders.
class AudioEncoderFixture {
  static async isConfigSupported(config: AudioEncoderConfig) { return { supported: true, config }; }
  state = 'unconfigured'; encodeQueueSize = 0;
  constructor(private callbacks: AudioEncoderInit) {}
  configure() { this.state = 'configured'; }
  encode(data: { init: AudioDataInit }) {
    const samples = data.init.data as Float32Array;
    inputPcmPeaks.push(samples.reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0));
  }
  async flush() {
    for (const sample of audio.samples) {
      let bytes = fixture.slice(sample.offset, sample.offset + sample.size);
      if (packetFormat === 'adts') {
        const packet = new Uint8Array(bytes.length + 7);
        writeAdtsHeader(packet, 0, bytes.length, 2, 3, 2);
        packet.set(bytes, 7);
        bytes = packet;
      }
      this.callbacks.output({ byteLength: bytes.length, type: 'key', timestamp: Math.round(sample.startSec * 1e6),
        duration: Math.round(sample.durationSec * 1e6), copyTo: (target: Uint8Array) => target.set(bytes),
      } as unknown as EncodedAudioChunk, { decoderConfig: {
        codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2,
        description: packetFormat === 'empty-config' ? new Uint8Array() : undefined,
      } });
    }
  }
  close() { this.state = 'closed'; }
}

class VideoEncoderFixture {
  static async isConfigSupported(config: VideoEncoderConfig) { return { supported: true, config }; }
  state = 'unconfigured'; encodeQueueSize = 0; index = 0;
  constructor(private callbacks: VideoEncoderInit) {}
  configure(config: VideoEncoderConfig) { this.state = 'configured'; configuredVideo(config); }
  encode(frame: { init: VideoFrameInit }) {
    const sample = video.samples[this.index++];
    const bytes = fixture.slice(sample.offset, sample.offset + sample.size);
    this.callbacks.output({ byteLength: bytes.length, type: sample.isKey ? 'key' : 'delta',
      timestamp: frame.init.timestamp, duration: frame.init.duration, copyTo: (target: Uint8Array) => target.set(bytes),
    } as unknown as EncodedVideoChunk, { decoderConfig: { codec: video.codec, description: video.description } });
  }
  async flush() {}
  close() { this.state = 'closed'; }
}

beforeAll(async () => {
  fixture = new Uint8Array(await readFile(new URL('./fixtures/tone-1080p60.mp4', import.meta.url)));
  const blob = new Blob([fixture]);
  video = (await parseMp4VideoTrackFromBlob(blob))!;
  audio = (await parseMp4AudioTrackFromBlob(blob))!;
  expect(video.samples).toHaveLength(30);
  expect(audio.samples.length).toBeGreaterThan(20);
});
beforeEach(() => {
  draws.mockClear(); configuredVideo.mockClear(); pcmSources.length = 0; inputPcmPeaks.length = 0;
  vi.stubGlobal('window', { OfflineAudioContext: OfflineContext });
  vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0 }) });
  vi.stubGlobal('AudioEncoder', AudioEncoderFixture);
  vi.stubGlobal('VideoEncoder', VideoEncoderFixture);
  vi.stubGlobal('AudioData', class { constructor(public init: AudioDataInit) {} close() {} });
  vi.stubGlobal('VideoFrame', class { constructor(_canvas: unknown, public init: VideoFrameInit) {} close() {} });
});
afterEach(() => vi.unstubAllGlobals());

function project(mode: FrameInterpolationMode): Project {
  const clip: TimelineClip = { id: 'video', mediaId: 'video', name: 'Video', sourceDuration: 0.5,
    trimStart: 0, trimEnd: 0.5, timelineStart: 0, speed: 1, speedRamp: createDefaultSpeedRamp(),
    reversed: false, isFreezeFrame: false, volume: 1, muted: true, rotation: 0, mirrorH: false, mirrorV: false,
    scaleMode: 'fit', crop: createDefaultCrop(), mask: createDefaultMask(), keyframes: [],
    adjustments: createDefaultAdjustments(), animation: { inType: 'none', inDuration: 0, outType: 'none', outDuration: 0 } };
  return { id: 'export', name: 'Export', createdAt: 0, updatedAt: 0, clips: [clip],
    overlayClips: [], textClips: [], adjustmentClips: [], aspectRatio: '16:9',
    canvasBackground: createDefaultCanvasBackground(), globalAdjustments: createDefaultAdjustments(),
    globalMask: createDefaultMask(), globalMuted: false, hasGlobalAdjustmentLayer: false,
    audioClips: [{ id: 'music', mediaId: 'music', name: 'Music', sourceDuration: 0.5, trimStart: 0,
      trimEnd: 0.5, timelineStart: 0, volume: 1, muted: false, fadeIn: 0, fadeOut: 0,
      beats: [], ducking: createDefaultAudioDucking(), volumeKeyframes: [] }],
    exportSettings: { resolution: '1080p', fps: 60, bitratePreset: 'custom', customBitrateMbps: 60, frameInterpolation: mode } };
}

describe('complete MP4 export with imported music at maximum settings', () => {
  for (const mode of ['none', 'blend', 'optical-flow'] as const) {
    it.each(['empty-config', 'adts'] as const)(`${mode} preserves decodable AAC with %s encoder output`, async (format) => {
      packetFormat = format;
      const blob = new Blob([fixture], { type: 'video/mp4' });
      const asset: MediaAsset = { id: 'video', name: 'Video', kind: 'video', duration: 0.5, width: 1920,
        height: 1080, sizeBytes: blob.size, blob, objectUrl: 'blob:video', thumbnails: [] };
      const result = await exportProjectVideo(project(mode), {
        video: asset, music: { ...asset, id: 'music', name: 'Music', kind: 'audio', objectUrl: 'blob:music' },
      }, vi.fn());
      expect(result.extension).toBe('mp4');
      expect(result.usedFallback).toBe(false);
      expect(configuredVideo).toHaveBeenCalledWith(expect.objectContaining({ width: 1920, height: 1080,
        framerate: 60, bitrate: 60_000_000 }));
      expect(pcmSources).toHaveLength(1);
      expect(pcmSources[0].start).toHaveBeenCalledWith(0, 0, 0.5);
      expect(inputPcmPeaks.every((peak) => peak > 0.19)).toBe(true);
      expect(draws).toHaveBeenCalledTimes(30);
      expect(draws.mock.calls.every(([params]) => params.interpolationMode === mode)).toBe(true);
      const written = (await parseMp4AudioTrackFromBlob(result.blob))!;
      expect(written.samples).toHaveLength(audio.samples.length);
      expect(written.sampleRate).toBe(48000);
      expect(written.channelCount).toBe(2);
      expect([...written.ascBytes.slice(0, 2)]).toEqual([0x11, 0x90]);
      for (let i = 0; i < written.samples.length; i++) {
        const sample = written.samples[i];
        const bytes = new Uint8Array(await result.blob.slice(sample.offset, sample.offset + sample.size).arrayBuffer());
        expect(bytes).toEqual(fixture.slice(audio.samples[i].offset, audio.samples[i].offset + audio.samples[i].size));
      }
      // Optional artifacts for ffprobe/ffmpeg; the normal test suite is self-contained.
      if (process.env.EXPORT_AUDIO_ARTIFACTS) {
        await mkdir(process.env.EXPORT_AUDIO_ARTIFACTS, { recursive: true });
        await writeFile(`${process.env.EXPORT_AUDIO_ARTIFACTS}/${mode}-${format}.mp4`, new Uint8Array(await result.blob.arrayBuffer()));
      }
    });
  }

  it('does not silently switch 60 fps to real-time recording when AAC encoding fails', async () => {
    vi.stubGlobal('AudioEncoder', undefined);
    const blob = new Blob([fixture], { type: 'video/mp4' });
    const asset: MediaAsset = { id: 'video', name: 'Video', kind: 'video', duration: 0.5, width: 1920,
      height: 1080, sizeBytes: blob.size, blob, objectUrl: 'blob:video', thumbnails: [] };
    // A volume change needs an actual mix, so copying source AAC is not eligible.
    const edited = project('none');
    edited.audioClips[0].volume = 0.5;
    await expect(exportProjectVideo(edited, { video: asset, music: { ...asset, id: 'music', kind: 'audio' } }, vi.fn()))
      .rejects.toThrow('60 fps');
    expect(draws).not.toHaveBeenCalled();
  });

  it('rejects a damaged output file instead of offering it as a successful audio export', async () => {
    await expect(verifyMp4AudioTrack(new Blob(['broken mp4']), {
      packets: 25, sampleRate: 48000, numberOfChannels: 2, duration: 0.5,
    })).rejects.toThrow('faixa de áudio completa');
  });
});
