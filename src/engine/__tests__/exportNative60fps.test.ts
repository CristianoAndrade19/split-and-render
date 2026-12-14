import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultAdjustments } from '../../constants/adjustments';
import type { MediaAsset, Project, TimelineClip } from '../../types/editor';
import { createDefaultCanvasBackground, createDefaultCrop, createDefaultMask } from '../math/timelineOps';
import { createDefaultSpeedRamp } from '../math/speedRamp';
import { Mp4HardwareVideoStepper, parseMp4VideoTrackFromBlob, type Mp4VideoTrackInfo } from '../export/mp4VideoDemuxer';
import { exportProjectVideo } from '../export/VideoExporter';
import { verifyMp4VideoFrames } from '../export/exportFrameTiming';

const rendered = vi.hoisted(() => vi.fn());
vi.mock('../webgl/VideoRenderer', () => ({ VideoRenderer: class {
  constructor(private canvas: { sourceIndex: number }) {}
  renderFrame(params: { source: { sourceIndex: number }; interpolationMode: string; sourceNext: unknown }) {
    this.canvas.sourceIndex = params.source.sourceIndex;
    rendered(params);
  }
  clearBlack() {} dispose() {}
} }));

let fixture: Uint8Array<ArrayBuffer>;
let track: Mp4VideoTrackInfo;
let decoderDrop = -1;
let encoderDrop = -1;
let encoderDuplicate = -1;
let decodeTail = false;
let decodeAsync = false;
let encoderDelay = false;
const encodedIndices: number[] = [];
const liveFrames = new Set<object>();

class Decoder {
  static async isConfigSupported(config: VideoDecoderConfig) { return { supported: true, config }; }
  state = 'configured'; decodeQueueSize = 0;
  pending: Array<{ timestamp: number }> = [];
  deliveries: Promise<void>[] = [];
  constructor(private callbacks: VideoDecoderInit) {}
  configure() {}
  output(chunk: { timestamp: number }) {
    if (this.state === 'closed' || Math.round(chunk.timestamp * 60 / 1e6) === decoderDrop) return;
    const frame = { timestamp: chunk.timestamp, sourceIndex: Math.round(chunk.timestamp * 60 / 1e6),
      codedWidth: 160, codedHeight: 90, displayWidth: 160, displayHeight: 90,
      close: () => liveFrames.delete(frame) };
    liveFrames.add(frame);
    this.callbacks.output(frame as unknown as VideoFrame);
  }
  decode(chunk: { timestamp: number }) {
    if (decodeTail && chunk.timestamp > 950_000) this.pending.push(chunk);
    else if (decodeAsync) {
      this.decodeQueueSize++;
      this.deliveries.push(new Promise((resolve) => setTimeout(() => {
        this.decodeQueueSize--; this.output(chunk); resolve();
      }, 1)));
    } else this.output(chunk);
  }
  async flush() {
    await Promise.all(this.deliveries);
    for (const chunk of this.pending.splice(0)) this.output(chunk);
  }
  close() { this.state = 'closed'; }
}

class Encoder {
  static async isConfigSupported(config: VideoEncoderConfig) { return { supported: true, config }; }
  state = 'configured'; encodeQueueSize = 0; index = 0;
  pending: Promise<void>[] = [];
  constructor(private callbacks: VideoEncoderInit) {}
  configure() {}
  encode(frame: { sourceIndex: number; init: VideoFrameInit }) {
    const index = this.index++;
    encodedIndices.push(frame.sourceIndex);
    if (index === encoderDrop) return;
    const emit = () => {
      const sample = track.samples[frame.sourceIndex];
      const bytes = fixture.slice(sample.offset, sample.offset + sample.size);
      this.callbacks.output({ byteLength: bytes.length, type: 'key',
        timestamp: index === encoderDuplicate ? 0 : frame.init.timestamp, duration: frame.init.duration,
        copyTo: (target: Uint8Array) => target.set(bytes),
      } as unknown as EncodedVideoChunk, { decoderConfig: { codec: track.codec, description: track.description } });
    };
    if (encoderDelay) {
      this.encodeQueueSize++;
      this.pending.push(new Promise((resolve) => setTimeout(() => {
        emit(); this.encodeQueueSize--; resolve();
      }, 25)));
    } else emit();
  }
  async flush() { await Promise.all(this.pending); }
  close() { this.state = 'closed'; }
}

beforeAll(async () => {
  fixture = new Uint8Array(await readFile(new URL('./fixtures/motion-60fps.mp4', import.meta.url)));
  track = (await parseMp4VideoTrackFromBlob(new Blob([fixture])))!;
  expect(track.samples).toHaveLength(60);
});
beforeEach(() => {
  decoderDrop = encoderDrop = encoderDuplicate = -1;
  decodeTail = decodeAsync = encoderDelay = false;
  encodedIndices.length = 0; rendered.mockClear(); liveFrames.clear();
  vi.stubGlobal('window', { setTimeout });
  vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, sourceIndex: -1 }) });
  vi.stubGlobal('VideoDecoder', Decoder);
  vi.stubGlobal('EncodedVideoChunk', class { timestamp: number; constructor(init: EncodedVideoChunkInit) { this.timestamp = init.timestamp; } });
  vi.stubGlobal('VideoEncoder', Encoder);
  vi.stubGlobal('VideoFrame', class {
    sourceIndex: number;
    constructor(canvas: { sourceIndex: number }, public init: VideoFrameInit) { this.sourceIndex = canvas.sourceIndex; }
    close() {}
  });
});
afterEach(() => vi.unstubAllGlobals());

function setup(split = false) {
  const blob = new Blob([fixture], { type: 'video/mp4' });
  const asset: MediaAsset = { id: 'video', name: '60 fps', kind: 'video', duration: 1, width: 160,
    height: 90, sizeBytes: blob.size, blob, objectUrl: 'blob:video', thumbnails: [] };
  const clip: TimelineClip = { id: 'clip', mediaId: 'video', name: 'Video', sourceDuration: 1,
    trimStart: 0, trimEnd: 1, timelineStart: 0, speed: 1, speedRamp: createDefaultSpeedRamp(),
    reversed: false, isFreezeFrame: false, volume: 1, muted: true, rotation: 0, mirrorH: false, mirrorV: false,
    scaleMode: 'fit', crop: createDefaultCrop(), mask: createDefaultMask(), keyframes: [],
    adjustments: createDefaultAdjustments(), animation: { inType: 'none', inDuration: 0, outType: 'none', outDuration: 0 } };
  const project: Project = { id: 'export', name: 'Export', createdAt: 0, updatedAt: 0,
    clips: split ? [{ ...clip, trimEnd: 0.5 }, { ...clip, id: 'cut', mediaId: 'second', trimStart: 0.5, timelineStart: 0.5 }] : [clip],
    overlayClips: [], textClips: [], adjustmentClips: [], audioClips: [], aspectRatio: '16:9',
    canvasBackground: createDefaultCanvasBackground(), globalAdjustments: createDefaultAdjustments(),
    globalMask: createDefaultMask(), globalMuted: true, hasGlobalAdjustmentLayer: false,
    exportSettings: { resolution: '1080p', fps: 60, bitratePreset: 'custom', customBitrateMbps: 60, frameInterpolation: 'none' } };
  return { project, media: { video: asset, second: { ...asset, id: 'second' } } };
}

describe('native 60 fps without interpolation', () => {
  it('rejects a finished MP4 with an unexpected frame count or cadence', async () => {
    const blob = new Blob([fixture]);
    await expect(verifyMp4VideoFrames(blob, 59, 60)).rejects.toThrow('quadros');
    await expect(verifyMp4VideoFrames(blob, 60, 30)).rejects.toThrow('quadros');
  });
  it('preserves presentation order and the buffered tail of a real B-frame sample table', async () => {
    class ReorderingDecoder extends Decoder {
      decode(chunk: { timestamp: number }) {
        this.pending.push(chunk);
        this.pending.sort((a, b) => a.timestamp - b.timestamp);
        if (this.pending.length > 4) this.output(this.pending.shift()!);
      }
    }
    vi.stubGlobal('VideoDecoder', ReorderingDecoder);
    const bytes = new Uint8Array(await readFile(new URL('./fixtures/motion-60fps-bframes.mp4', import.meta.url)));
    const stepper = (await Mp4HardwareVideoStepper.create(new Blob([bytes])))!;
    expect(stepper.track.samples.some((sample, index, samples) => index > 0 && sample.ptsUs < samples[index - 1].ptsUs)).toBe(true);
    try {
      for (let index = 0; index < 60; index++) {
        expect((await stepper.getFrameAt(index / 60))?.timestamp).toBe(Math.round(index * 1e6 / 60));
      }
    } finally { stepper.dispose(); }
    expect(liveFrames.size).toBe(0);
  });

  it.each(['normal', 'cut', 'same source cut', 'reverse', 'asynchronous', 'slow encoder', 'tail on flush'])(
    'preserves every source frame and its cadence: %s', async (scenario) => {
      decodeAsync = scenario === 'asynchronous';
      encoderDelay = scenario === 'slow encoder';
      decodeTail = scenario === 'tail on flush';
      const { project, media } = setup(scenario === 'cut' || scenario === 'same source cut');
      if (scenario === 'same source cut') project.clips[1].mediaId = 'video';
      if (scenario === 'reverse') project.clips[0].reversed = true;
      const expectedIndices = Array.from({ length: 60 }, (_, index) => scenario === 'reverse' ? 59 - index : index);
      const result = await exportProjectVideo(project, media, vi.fn());
      expect(encodedIndices).toEqual(expectedIndices);
      expect(rendered.mock.calls.every(([params]) => params.interpolationMode === 'none' && !params.sourceNext)).toBe(true);
      const output = (await parseMp4VideoTrackFromBlob(result.blob))!;
      expect(output.samples).toHaveLength(60);
      expect(output.durationSec).toBeCloseTo(1, 5);
      for (let index = 0; index < 60; index++) {
        const sample = output.samples[index];
        expect(sample.ptsUs).toBe(Math.round(index * 1e6 / 60));
        const sourceSample = track.samples[expectedIndices[index]];
        expect(new Uint8Array(await result.blob.slice(sample.offset, sample.offset + sample.size).arrayBuffer()))
          .toEqual(fixture.slice(sourceSample.offset, sourceSample.offset + sourceSample.size));
      }
      expect(liveFrames.size).toBe(0);
      if (process.env.EXPORT_VIDEO_ARTIFACTS) {
        await mkdir(process.env.EXPORT_VIDEO_ARTIFACTS, { recursive: true });
        await writeFile(`${process.env.EXPORT_VIDEO_ARTIFACTS}/native60-${scenario.replaceAll(' ', '-')}.mp4`,
          new Uint8Array(await result.blob.arrayBuffer()));
      }
    });

  it('does not repeat the previous frame when the decoder omits the last source frame', async () => {
    decoderDrop = 59;
    const stepper = (await Mp4HardwareVideoStepper.create(new Blob([fixture])))!;
    try {
      for (let index = 0; index < 59; index++) expect((await stepper.getFrameAt(index / 60))?.timestamp).toBe(Math.round(index * 1e6 / 60));
      expect(await stepper.getFrameAt(59 / 60)).toBeNull();
    } finally { stepper.dispose(); }
    expect(liveFrames.size).toBe(0);
  });

  it.each(['encoder drops tail', 'encoder duplicates timestamp', 'decoder drops frame', 'no offline encoder', 'no offline decoder'])(
    'rejects incomplete 60 fps instead of returning a nominal 60 fps file: %s', async (scenario) => {
      if (scenario === 'encoder drops tail') encoderDrop = 59;
      if (scenario === 'encoder duplicates timestamp') encoderDuplicate = 4;
      if (scenario === 'decoder drops frame') decoderDrop = 4;
      if (scenario === 'no offline encoder') vi.stubGlobal('VideoEncoder', undefined);
      if (scenario === 'no offline decoder') vi.stubGlobal('VideoDecoder', undefined);
      const { project, media } = setup();
      await expect(exportProjectVideo(project, media, vi.fn())).rejects.toThrow(/quadros|60 fps/);
      expect(liveFrames.size).toBe(0);
    });
});
