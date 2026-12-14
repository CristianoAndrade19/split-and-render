import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordCanvasExport } from '../export/audio/mediaRecorderExport';

class FakeStream {
  tracks: Array<{ kind: string; stop: ReturnType<typeof vi.fn> }> = [];
  getTracks = () => this.tracks;
  getAudioTracks = () => this.tracks.filter((track) => track.kind === 'audio');
  addTrack = (track: { kind: string; stop: ReturnType<typeof vi.fn> }) => this.tracks.push(track);
}
class FakeAudioContext extends EventTarget {
  static instances: FakeAudioContext[] = [];
  static initialState = 'running';
  static frozenClock = false;
  static recoverOnResume = false;
  state = FakeAudioContext.initialState;
  get currentTime() { return FakeAudioContext.frozenClock ? 0 : performance.now() / 1000; }
  stream = new FakeStream();
  source = { buffer: null, connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() };
  destination = { stream: this.stream, disconnect: vi.fn() };
  constructor() {
    super();
    this.stream.tracks.push({ kind: 'audio', stop: vi.fn() });
    FakeAudioContext.instances.push(this);
  }
  createMediaStreamDestination = () => this.destination;
  createBufferSource = () => this.source;
  resume = vi.fn(async () => {
    this.state = 'running';
    if (FakeAudioContext.recoverOnResume && this.resume.mock.calls.length > 1) FakeAudioContext.frozenClock = false;
  });
  suspend = vi.fn(async () => { this.state = 'suspended'; });
  close = vi.fn(async () => { this.state = 'closed'; });
}
class FakeRecorder {
  static instances: FakeRecorder[] = [];
  static isTypeSupported = (mime: string) => mime.includes('webm');
  mimeType = 'video/webm;codecs=vp8,opus';
  state = 'inactive';
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  startedAt = 0;
  stoppedAt = 0;
  constructor(public stream: FakeStream) { FakeRecorder.instances.push(this); }
  start() { this.state = 'recording'; this.startedAt = performance.now(); }
  stop = vi.fn(() => {
    this.state = 'inactive';
    this.stoppedAt = performance.now();
    this.ondataavailable?.({ data: new Blob(['recorded media']) });
    this.onstop?.();
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  FakeAudioContext.instances = [];
  FakeAudioContext.initialState = 'running';
  FakeAudioContext.frozenClock = false;
  FakeAudioContext.recoverOnResume = false;
  FakeRecorder.instances = [];
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  vi.stubGlobal('window', { AudioContext: FakeAudioContext });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function options(patch: Partial<Parameters<typeof recordCanvasExport>[0]> = {}) {
  const stream = new FakeStream();
  stream.tracks.push({ kind: 'video', stop: vi.fn() });
  const canvas = { captureStream: vi.fn(() => stream) } as unknown as HTMLCanvasElement;
  return { stream, args: { canvas, audioBuffer: { sampleRate: 48000 } as AudioBuffer,
    duration: 0.3, fps: 60, bitrate: 4_000_000, renderFrame: vi.fn(async () => {}), onProgress: vi.fn(), ...patch } };
}

describe('compatibility recording with mixed audio', () => {
  it('recovers a frozen audio device before starting the recording, keeping the whole song', async () => {
    FakeAudioContext.frozenClock = true;
    FakeAudioContext.recoverOnResume = true;
    const { args } = options();
    const pending = recordCanvasExport(args);
    await vi.advanceTimersByTimeAsync(1500);
    await pending;
    const recorder = FakeRecorder.instances[0];
    expect(recorder.startedAt).toBeGreaterThanOrEqual(500);
    expect(recorder.stoppedAt - recorder.startedAt).toBeCloseTo(300);
    expect(FakeAudioContext.instances[0].suspend).toHaveBeenCalledOnce();
    expect(FakeAudioContext.instances[0].resume).toHaveBeenCalledTimes(2);
    expect(FakeAudioContext.instances[0].source.start).toHaveBeenCalledWith(recorder.startedAt / 1000, 0, 0.3);
  });

  it('detects a clock frozen during a slow frame even when its state still reports running', async () => {
    const { args } = options({ renderFrame: vi.fn((time: number) => time === 0 ? Promise.resolve() : new Promise<void>(() => {})) });
    const pending = recordCanvasExport(args);
    const rejected = expect(pending).rejects.toThrow('áudio parou');
    await vi.advanceTimersByTimeAsync(100);
    vi.spyOn(FakeAudioContext.instances[0], 'currentTime', 'get').mockReturnValue(0.1);
    await vi.advanceTimersByTimeAsync(1500);
    await rejected;
    expect(FakeRecorder.instances[0].stop).toHaveBeenCalledOnce();
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalledOnce();
  });

  it('does not finish successfully with silent audio when a running context has a frozen clock', async () => {
    FakeAudioContext.frozenClock = true;
    const { args } = options();
    const pending = recordCanvasExport(args);
    const rejected = expect(pending).rejects.toThrow('áudio');
    await vi.advanceTimersByTimeAsync(7000);
    await rejected;
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalledOnce();
  });

  it('records audio and video, returns the actual MIME and releases every media resource', async () => {
    const { args, stream } = options();
    const pending = recordCanvasExport(args);
    await vi.advanceTimersByTimeAsync(1000);
    const result = await pending;
    expect(FakeRecorder.instances[0].stream.getTracks().map((track) => track.kind)).toEqual(['video', 'audio']);
    expect(result.mimeType).toBe('video/webm;codecs=vp8,opus');
    expect(result.blob.type).toBe(result.mimeType);
    expect(result.blob.size).toBeGreaterThan(0);
    expect(FakeAudioContext.instances[0].source.start)
      .toHaveBeenCalledWith(FakeRecorder.instances[0].startedAt / 1000, 0, 0.3);
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalledOnce();
    for (const track of stream.getTracks()) expect(track.stop).toHaveBeenCalledOnce();
  });

  it('does not add frame render cost to the audio timeline', async () => {
    const renderFrame = vi.fn(async () => { await new Promise((resolve) => setTimeout(resolve, 35)); });
    const { args } = options({ renderFrame });
    const pending = recordCanvasExport(args);
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    const recorder = FakeRecorder.instances[0];
    expect(recorder.stoppedAt - recorder.startedAt).toBeGreaterThanOrEqual(300);
    expect(recorder.stoppedAt - recorder.startedAt).toBeLessThan(350);
    const targets = renderFrame.mock.calls.map((call) => (call as unknown as [number])[0]);
    expect(targets.length).toBeLessThan(18);
    expect(targets[targets.length - 1]).toBeLessThan(0.3);
  });

  it('ends the recorder at the deadline even when the last frame is still decoding', async () => {
    const draw = vi.fn();
    const renderFrame = vi.fn(async (time: number, signal: AbortSignal) => {
      if (time > 0) await new Promise((resolve) => setTimeout(resolve, 1000));
      if (!signal.aborted) draw();
    });
    const { args } = options({ renderFrame });
    const pending = recordCanvasExport(args);
    await vi.advanceTimersByTimeAsync(400);
    await pending;
    const recorder = FakeRecorder.instances[0];
    expect(recorder.stoppedAt - recorder.startedAt).toBe(300);
    expect(draw).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(draw).toHaveBeenCalledOnce();
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalledOnce();
  });

  it('cancels recording promptly and stops audio, video and recorder', async () => {
    const controller = new AbortController();
    const { args, stream } = options({ duration: 10, signal: controller.signal });
    const pending = recordCanvasExport(args);
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(40);
    controller.abort();
    await rejected;
    expect(FakeRecorder.instances[0].stop).toHaveBeenCalledOnce();
    expect(FakeAudioContext.instances[0].source.stop).toHaveBeenCalledOnce();
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalledOnce();
    for (const track of stream.getTracks()) expect(track.stop).toHaveBeenCalledOnce();
    const count = vi.mocked(args.renderFrame).mock.calls.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(args.renderFrame).toHaveBeenCalledTimes(count);
  });

  it('stops the render loop and frees streams on a recorder error', async () => {
    const { args, stream } = options({ duration: 10 });
    const pending = recordCanvasExport(args);
    const rejected = expect(pending).rejects.toThrow('interrompeu');
    await vi.advanceTimersByTimeAsync(40);
    FakeRecorder.instances[0].onerror?.();
    await rejected;
    const count = vi.mocked(args.renderFrame).mock.calls.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(args.renderFrame).toHaveBeenCalledTimes(count);
    for (const track of stream.getTracks()) expect(track.stop).toHaveBeenCalledOnce();
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalledOnce();
  });

  it('records intentionally silent projects without creating an audio context', async () => {
    const { args } = options({ audioBuffer: null });
    const pending = recordCanvasExport(args);
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    expect(FakeAudioContext.instances).toHaveLength(0);
    expect(FakeRecorder.instances[0].stream.getAudioTracks()).toHaveLength(0);
  });

  it('waits for a user gesture to activate a suspended mobile audio context', async () => {
    FakeAudioContext.initialState = 'suspended';
    let continueFromGesture: (() => Promise<void>) | undefined;
    const onAudioActivationRequired = vi.fn((activate: () => Promise<void>) => new Promise<void>((resolve, reject) => {
      continueFromGesture = () => activate().then(resolve, reject);
    }));
    const { args } = options({ onAudioActivationRequired });
    const pending = recordCanvasExport(args);
    await vi.advanceTimersByTimeAsync(0);
    expect(onAudioActivationRequired).toHaveBeenCalledOnce();
    expect(FakeRecorder.instances).toHaveLength(0);
    expect(FakeAudioContext.instances[0].resume).not.toHaveBeenCalled();
    await continueFromGesture!();
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    expect(FakeAudioContext.instances[0].resume).toHaveBeenCalledOnce();
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalledOnce();
  });

  it('cleans up when cancelled while waiting for audio activation', async () => {
    FakeAudioContext.initialState = 'suspended';
    const controller = new AbortController();
    const { args, stream } = options({ signal: controller.signal,
      onAudioActivationRequired: () => new Promise(() => {}) });
    const pending = recordCanvasExport(args);
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await rejected;
    expect(FakeRecorder.instances).toHaveLength(0);
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalledOnce();
    for (const track of stream.getTracks()) expect(track.stop).toHaveBeenCalledOnce();
  });

  it('fails instead of producing a silent tail when the browser suspends audio mid-recording', async () => {
    const { args, stream } = options({ duration: 10 });
    const pending = recordCanvasExport(args);
    const rejected = expect(pending).rejects.toThrow('interrompeu o áudio');
    await vi.advanceTimersByTimeAsync(40);
    const context = FakeAudioContext.instances[0];
    context.state = 'suspended';
    context.dispatchEvent(new Event('statechange'));
    await rejected;
    expect(FakeRecorder.instances[0].stop).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
    for (const track of stream.getTracks()) expect(track.stop).toHaveBeenCalledOnce();
  });
});
