import { StreamTarget } from 'mp4-muxer';

export interface Mp4ExportSink {
  target: StreamTarget;
  mode: 'opfs' | 'chunked-blob';
  waitForBackpressure: () => Promise<void>;
  finish: () => Promise<{ blob: Blob; cleanup?: () => void }>;
  abort: () => Promise<void>;
}

const STREAM_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB streaming flush chunks

/**
 * Pure, zero-giant-ArrayBuffer MP4 chunked Blob store.
 * Supports both sequential appends AND random-offset patches (such as mp4-muxer's 16-byte `mdat`
 * header patch at finalize) by maintaining sorted non-overlapping Blob segments — completely
 * eliminating `ArrayBufferTarget`'s 3x–4x contiguous power-of-2 RAM spike at 98%!
 */
export class ChunkedBlobMp4Sink implements Mp4ExportSink {
  public readonly mode = 'chunked-blob' as const;
  public readonly target: StreamTarget;
  private segments: { start: number; end: number; blob: Blob }[] = [];
  private totalSize = 0;

  constructor() {
    this.target = new StreamTarget({
      chunked: true,
      chunkSize: STREAM_CHUNK_BYTES,
      onData: (data: Uint8Array, position: number) => {
        this.writeAt(data, position);
      },
    });
  }

  public writeAt(data: Uint8Array, position: number) {
    const len = data.byteLength;
    if (len === 0) return;
    const wStart = position;
    const wEnd = position + len;
    const copy = new Uint8Array(new ArrayBuffer(len));
    copy.set(data);
    const newBlob = new Blob([copy]);

    if (this.segments.length === 0 || wStart >= this.segments[this.segments.length - 1].end) {
      // Fast-path: pure sequential append (99.9% of writes!)
      const prevEnd = this.segments.length > 0 ? this.segments[this.segments.length - 1].end : 0;
      if (wStart > prevEnd) {
        this.segments.push({
          start: prevEnd,
          end: wStart,
          blob: new Blob([new Uint8Array(wStart - prevEnd)]),
        });
      }
      this.segments.push({ start: wStart, end: wEnd, blob: newBlob });
      this.totalSize = Math.max(this.totalSize, wEnd);
      return;
    }

    // Random-offset patch (e.g. 16-byte mdat header patch at position ~28):
    // Slice ONLY the overlapped segment(s) cleanly without copying the rest of the video!
    const next: { start: number; end: number; blob: Blob }[] = [];
    let inserted = false;

    for (const seg of this.segments) {
      if (seg.end <= wStart) {
        next.push(seg);
        continue;
      }
      if (seg.start >= wEnd) {
        if (!inserted) {
          next.push({ start: wStart, end: wEnd, blob: newBlob });
          inserted = true;
        }
        next.push(seg);
        continue;
      }
      // Overlap: keep unaffected left prefix of `seg`
      if (seg.start < wStart) {
        next.push({
          start: seg.start,
          end: wStart,
          blob: seg.blob.slice(0, wStart - seg.start),
        });
      }
      if (!inserted) {
        next.push({ start: wStart, end: wEnd, blob: newBlob });
        inserted = true;
      }
      // Keep unaffected right suffix of `seg`
      if (seg.end > wEnd) {
        next.push({
          start: wEnd,
          end: seg.end,
          blob: seg.blob.slice(wEnd - seg.start),
        });
      }
    }

    if (!inserted) {
      const prevEnd = next.length > 0 ? next[next.length - 1].end : 0;
      if (wStart > prevEnd) {
        next.push({
          start: prevEnd,
          end: wStart,
          blob: new Blob([new Uint8Array(wStart - prevEnd)]),
        });
      }
      next.push({ start: wStart, end: wEnd, blob: newBlob });
    }

    this.segments = next;
    this.totalSize = Math.max(this.totalSize, wEnd);
  }

  public async waitForBackpressure(): Promise<void> {
    // Synchronous Blob slicing requires no worker backpressure
  }

  public async finish(): Promise<{ blob: Blob; cleanup?: () => void }> {
    const parts = this.segments.map((s) => s.blob);
    this.segments = [];
    const blob = new Blob(parts, { type: 'video/mp4' });
    return { blob };
  }

  public async abort(): Promise<void> {
    this.segments = [];
    this.totalSize = 0;
  }
}

const OPFS_WORKER_SOURCE = `
let syncHandle = null;
self.onmessage = async (ev) => {
  const msg = ev.data;
  try {
    if (msg.type === 'init') {
      const root = await navigator.storage.getDirectory();
      const fh = await root.getFileHandle(msg.fileName, { create: true });
      if (typeof fh.createSyncAccessHandle !== 'function') {
        throw new Error('NO_SYNC_ACCESS_HANDLE');
      }
      syncHandle = await fh.createSyncAccessHandle();
      syncHandle.truncate(0);
      self.postMessage({ type: 'ready', id: msg.id });
    } else if (msg.type === 'write') {
      const bytes = new Uint8Array(msg.buffer, 0, msg.byteLength);
      syncHandle.write(bytes, { at: msg.position });
      self.postMessage({ type: 'ack', id: msg.id });
    } else if (msg.type === 'finish') {
      if (syncHandle) {
        syncHandle.flush();
        syncHandle.close();
        syncHandle = null;
      }
      self.postMessage({ type: 'done', id: msg.id });
    } else if (msg.type === 'abort') {
      try {
        if (syncHandle) {
          syncHandle.close();
          syncHandle = null;
        }
      } catch {}
      self.postMessage({ type: 'aborted', id: msg.id });
    }
  } catch (err) {
    try {
      if (syncHandle) {
        syncHandle.close();
        syncHandle = null;
      }
    } catch {}
    self.postMessage({ type: 'error', id: msg.id, message: String((err && err.message) || err) });
  }
};
`;

async function removeOpfsFileSafe(fileName: string) {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.getDirectory) {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(fileName);
    }
  } catch {
    // ignore cleanup failures
  }
}

export async function deleteOpfsExportFile(fileName: string): Promise<void> {
  await removeOpfsFileSafe(fileName);
}

/**
 * Checks OPFS for a previously rendered MP4 that survived an unexpected iOS Safari tab reload/Jetsam kill,
 * so the user can download it directly from flash storage without re-rendering (or discard it to free space).
 */
export async function findRecoverableOpfsExport(): Promise<{
  fileName: string;
  file: File;
} | null> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null;
    const root = (await navigator.storage.getDirectory()) as FileSystemDirectoryHandle & {
      keys?: () => AsyncIterableIterator<string>;
    };
    if (typeof root.keys !== 'function') return null;

    const candidates: string[] = [];
    for await (const key of root.keys()) {
      if (key.startsWith('capcut_export_') && key.endsWith('.mp4')) {
        candidates.push(key);
      }
    }
    if (candidates.length === 0) return null;

    // Pick newest export file by embedded timestamp, clean up older stale ones
    candidates.sort().reverse();
    let newest: { fileName: string; file: File } | null = null;
    for (const name of candidates) {
      try {
        const fh = await root.getFileHandle(name);
        const f = await fh.getFile();
        if (!newest && f.size > 16 * 1024) {
          newest = { fileName: name, file: f };
          continue;
        }
      } catch {
        // ignore broken handle
      }
      await root.removeEntry(name).catch(() => {});
    }
    return newest;
  } catch {
    return null;
  }
}

/**
 * Cleans up any leftover temporary export files from previous interrupted sessions.
 */
async function purgeStaleOpfsExports() {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return;
    const root = (await navigator.storage.getDirectory()) as FileSystemDirectoryHandle & {
      keys?: () => AsyncIterableIterator<string>;
    };
    if (typeof root.keys !== 'function') return;
    const stale: string[] = [];
    for await (const key of root.keys()) {
      if (key.startsWith('capcut_export_') && key.endsWith('.mp4')) {
        stale.push(key);
      }
    }
    for (const name of stale) {
      await root.removeEntry(name).catch(() => {});
    }
  } catch {
    // ignore
  }
}

/**
 * Creates the lowest-memory MP4 export sink supported on this device:
 * 1. OPFS Dedicated Worker (`FileSystemSyncAccessHandle`): streams 2 MiB chunks directly onto iPhone
 *    flash storage via zero-copy Transferables, returning a real disk-backed `File` (0 MB JS heap!).
 * 2. Automatic fallback to `ChunkedBlobMp4Sink`: zero contiguous ArrayBuffer doubling on Private
 *    Browsing or environments without OPFS.
 */
export async function createMp4ExportSink(): Promise<Mp4ExportSink> {
  const canTryOpfs =
    typeof window !== 'undefined' &&
    typeof Worker !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function';

  if (!canTryOpfs) {
    return new ChunkedBlobMp4Sink();
  }

  void purgeStaleOpfsExports();

  const fileName = `capcut_export_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.mp4`;
  let workerUrl: string | null = null;
  let worker: Worker | null = null;

  try {
    workerUrl = URL.createObjectURL(
      new Blob([OPFS_WORKER_SOURCE], { type: 'application/javascript' }),
    );
    worker = new Worker(workerUrl);

    let nextMsgId = 1;
    let pendingWrites = 0;
    let workerError: Error | null = null;
    const waiters = new Map<number, { resolve: () => void; reject: (err: Error) => void }>();
    const bpWaiters: (() => void)[] = [];

    const notifyBackpressure = () => {
      if (pendingWrites <= 1 && bpWaiters.length > 0) {
        const list = bpWaiters.splice(0, bpWaiters.length);
        for (const fn of list) fn();
      }
    };

    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as { type: string; id?: number; message?: string };
      if (msg.type === 'ack') {
        pendingWrites = Math.max(0, pendingWrites - 1);
        notifyBackpressure();
        if (msg.id && waiters.has(msg.id)) {
          waiters.get(msg.id)!.resolve();
          waiters.delete(msg.id);
        }
      } else if (msg.type === 'ready' || msg.type === 'done' || msg.type === 'aborted') {
        if (msg.id && waiters.has(msg.id)) {
          waiters.get(msg.id)!.resolve();
          waiters.delete(msg.id);
        }
      } else if (msg.type === 'error') {
        const err = new Error(msg.message || 'OPFS write failed');
        workerError = err;
        pendingWrites = 0;
        notifyBackpressure();
        if (msg.id && waiters.has(msg.id)) {
          waiters.get(msg.id)!.reject(err);
          waiters.delete(msg.id);
        } else {
          for (const w of waiters.values()) w.reject(err);
          waiters.clear();
        }
      }
    };

    worker.onerror = (ev) => {
      const err = new Error(ev.message || 'OPFS worker error');
      workerError = err;
      pendingWrites = 0;
      notifyBackpressure();
      for (const w of waiters.values()) w.reject(err);
      waiters.clear();
    };

    // Handshake with 2.5s timeout so environments without createSyncAccessHandle fall back immediately
    const initId = nextMsgId++;
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        waiters.delete(initId);
        reject(new Error('OPFS_INIT_TIMEOUT'));
      }, 2500);
      waiters.set(initId, {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      worker!.postMessage({ type: 'init', id: initId, fileName });
    });

    const activeWorker = worker;
    const activeWorkerUrl = workerUrl;
    const writePromises: Promise<void>[] = [];
    let closed = false;

    const cleanupWorker = () => {
      if (closed) return;
      closed = true;
      try {
        activeWorker.terminate();
      } catch {
        // ignore
      }
      try {
        URL.revokeObjectURL(activeWorkerUrl);
      } catch {
        // ignore
      }
    };

    const target = new StreamTarget({
      chunked: true,
      chunkSize: STREAM_CHUNK_BYTES,
      onData: (data: Uint8Array, position: number) => {
        if (closed || workerError || data.byteLength === 0) return;
        const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
        copy.set(data);
        const buf = copy.buffer;
        const id = nextMsgId++;
        pendingWrites++;
        const p = new Promise<void>((resolve, reject) => {
          waiters.set(id, { resolve, reject });
        });
        p.catch(() => {});
        writePromises.push(p);
        activeWorker.postMessage(
          { type: 'write', id, buffer: buf, byteLength: copy.byteLength, position },
          [buf],
        );
      },
    });

    return {
      mode: 'opfs',
      target,
      waitForBackpressure: async () => {
        if (workerError) throw workerError;
        if (pendingWrites <= 2) return;
        await new Promise<void>((resolve) => {
          bpWaiters.push(resolve);
        });
        if (workerError) throw workerError;
      },
      finish: async () => {
        try {
          await Promise.all(writePromises);
          if (workerError) throw workerError;
          const finId = nextMsgId++;
          await new Promise<void>((resolve, reject) => {
            waiters.set(finId, { resolve, reject });
            activeWorker.postMessage({ type: 'finish', id: finId });
          });
          cleanupWorker();
          const root = await navigator.storage.getDirectory();
          const fh = await root.getFileHandle(fileName);
          const diskFile = await fh.getFile();
          // Preserve direct disk-backed APFS File reference (zero-copy slice if MIME is empty)
          const typedBlob =
            diskFile.type === 'video/mp4'
              ? diskFile
              : diskFile.slice(0, diskFile.size, 'video/mp4');
          return {
            blob: typedBlob,
            cleanup: () => {
              void removeOpfsFileSafe(fileName);
            },
          };
        } catch (err) {
          cleanupWorker();
          void removeOpfsFileSafe(fileName);
          throw err;
        }
      },
      abort: async () => {
        try {
          const abId = nextMsgId++;
          await Promise.race([
            new Promise<void>((resolve) => {
              waiters.set(abId, { resolve, reject: () => resolve() });
              activeWorker.postMessage({ type: 'abort', id: abId });
            }),
            new Promise<void>((resolve) => window.setTimeout(resolve, 400)),
          ]);
        } catch {
          // ignore
        }
        cleanupWorker();
        void removeOpfsFileSafe(fileName);
      },
    };
  } catch {
    try {
      worker?.terminate();
    } catch {
      // ignore
    }
    if (workerUrl) {
      try {
        URL.revokeObjectURL(workerUrl);
      } catch {
        // ignore
      }
    }
    void removeOpfsFileSafe(fileName);
    return new ChunkedBlobMp4Sink();
  }
}
