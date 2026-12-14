import { AudioTaskQueue } from './audioTaskQueue';

export const AUDIO_DECODE_CACHE_BYTES = 96 * 1024 * 1024;
export const audioBufferBytes = (buffer: AudioBuffer): number => buffer.length * buffer.numberOfChannels * 4;
export function canDecodeAudioInMemory(durationSec: number, compressedBytes: number, compressedLimit = 80 * 1024 * 1024): boolean {
  return compressedBytes <= compressedLimit && Math.max(0, durationSec) * 48000 * 2 * 4 <= AUDIO_DECODE_CACHE_BYTES;
}

/** Blob identity also invalidates entries when a missing asset is relinked. */
export class AudioDecodeCache {
  private entries = new Map<Blob, AudioBuffer>();
  private pending = new Map<Blob, Promise<AudioBuffer>>();
  private queue = new AudioTaskQueue();
  private bytes = 0;
  private generation = 0;
  constructor(private maxBytes = AUDIO_DECODE_CACHE_BYTES, private maxEntries = 6) {}

  get byteLength() { return this.bytes; }
  get size() { return this.entries.size; }
  peek(blob: Blob): AudioBuffer | undefined { return this.entries.get(blob); }

  decode(blob: Blob, decode: (data: ArrayBuffer) => Promise<AudioBuffer>): Promise<AudioBuffer> {
    const cached = this.entries.get(blob);
    if (cached) {
      this.entries.delete(blob);
      this.entries.set(blob, cached);
      return Promise.resolve(cached);
    }
    const pending = this.pending.get(blob);
    if (pending) return pending;
    const generation = this.generation;
    const task = this.queue.run(async () => {
      // decodeAudioData consumes this buffer; do not create the former full-file slice(0) copy.
      const buffer = await decode(await blob.arrayBuffer());
      const size = audioBufferBytes(buffer);
      if (generation === this.generation && size <= this.maxBytes) {
        while (this.entries.size && (this.bytes + size > this.maxBytes || this.entries.size >= this.maxEntries)) {
          const oldest = this.entries.keys().next().value!;
          this.bytes -= audioBufferBytes(this.entries.get(oldest)!);
          this.entries.delete(oldest);
        }
        this.entries.set(blob, buffer);
        this.bytes += size;
      }
      return buffer;
    }).finally(() => this.pending.delete(blob));
    this.pending.set(blob, task);
    return task;
  }

  clear() { this.entries.clear(); this.bytes = 0; this.generation++; }
}

export const sharedAudioDecodeCache = new AudioDecodeCache();
let analysisContext: OfflineAudioContext | null = null;

/** One 48 kHz decode is shared by waveform, beat detection, ducking and live playback. */
export function decodeAudioBlobCached(
  blob: Blob,
  decode?: (data: ArrayBuffer) => Promise<AudioBuffer>,
): Promise<AudioBuffer> {
  return sharedAudioDecodeCache.decode(blob, decode || (async (data) => {
    const OfflineCtx = typeof window !== 'undefined'
      ? window.OfflineAudioContext || (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext
      : undefined;
    if (!OfflineCtx) throw new Error('Web Audio não está disponível neste navegador.');
    analysisContext ||= new OfflineCtx(2, 1, 48000);
    return await analysisContext.decodeAudioData(data);
  }));
}
