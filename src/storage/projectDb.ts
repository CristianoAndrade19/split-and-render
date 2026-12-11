import { normalizeProject } from '../engine/math/timelineOps';
import type { MediaAsset, Project } from '../types/editor';

const DB_NAME = 'CapCutCloneDB';
const DB_VERSION = 1;
const STORE_PROJECTS = 'projects';
const STORE_MEDIA = 'mediaAssets';

// For files <= 64 MB, read ArrayBuffer before IDB tx (iOS Safari File serialization fix).
// For files > 120 MB (e.g. long 4K60 videos), stream directly from OS File without copying GBs into IndexedDB!
const MAX_ARRAYBUFFER_BYTES = 64 * 1024 * 1024;
export const MAX_PERSIST_MEDIA_BYTES = 120 * 1024 * 1024;

interface StoredMediaRecord {
  id: string;
  kind?: 'video' | 'audio' | 'image';
  name: string;
  fileName?: string;
  lastModified?: number;
  data?: ArrayBuffer;
  mimeType?: string;
  blob?: Blob;
  duration: number;
  width: number;
  height: number;
  sizeBytes: number;
  thumbnails: string[];
  waveform?: number[];
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      reject(new Error('O armazenamento local demorou para responder. Tente novamente.'));
    }, 12000);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
        db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_MEDIA)) {
        db.createObjectStore(STORE_MEDIA, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      if (expired) req.result.close();
      else resolve(req.result);
    };
    req.onerror = () => {
      clearTimeout(timer);
      reject(req.error || new Error('Erro ao abrir IndexedDB'));
    };
    req.onblocked = () => {
      clearTimeout(timer);
      expired = true;
      reject(new Error('Feche outras abas do editor e tente novamente.'));
    };
  });
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txComplete(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function dbSaveMediaAsset(asset: MediaAsset): Promise<boolean> {
  if (asset.sizeBytes > MAX_PERSIST_MEDIA_BYTES) {
    // Skip copying multi-hundred-MB / multi-GB 4K videos into IndexedDB to avoid saturating iPhone storage & RAM
    return false;
  }

  const fallbackMime =
    asset.kind === 'audio'
      ? 'audio/mpeg'
      : asset.kind === 'image'
        ? 'image/jpeg'
        : 'video/mp4';
  const mimeType = asset.blob.type || fallbackMime;
  let data: ArrayBuffer | undefined;
  let blobField: Blob | undefined;

  if (asset.sizeBytes <= MAX_ARRAYBUFFER_BYTES) {
    // Read ArrayBuffer BEFORE opening the IDB transaction (prevents iOS Safari File/IDB tx abort)
    data = await asset.blob.arrayBuffer();
  } else {
    blobField = asset.blob;
  }

  const db = await openDb();
  try {
    const tx = db.transaction(STORE_MEDIA, 'readwrite');
    const store = tx.objectStore(STORE_MEDIA);
    const record: StoredMediaRecord = {
      id: asset.id,
      kind: asset.kind || 'video',
      name: asset.name,
      fileName: asset.fileName,
      lastModified: asset.lastModified,
      ...(data ? { data } : { blob: blobField }),
      mimeType,
      duration: asset.duration,
      width: asset.width,
      height: asset.height,
      sizeBytes: asset.sizeBytes,
      thumbnails: asset.thumbnails,
      waveform: asset.waveform,
    };
    store.put(record);
    await txComplete(tx);
    return true;
  } finally {
    db.close();
  }
}

export async function dbUpdateMediaThumbnails(mediaId: string, thumbnails: string[]): Promise<void> {
  try {
    const db = await openDb();
    try {
      const tx = db.transaction(STORE_MEDIA, 'readwrite');
      const store = tx.objectStore(STORE_MEDIA);
      const existing = (await reqToPromise(store.get(mediaId))) as StoredMediaRecord | undefined;
      if (existing) {
        existing.thumbnails = thumbnails;
        store.put(existing);
      }
      await txComplete(tx);
    } finally {
      db.close();
    }
  } catch {
    // Non-fatal background cache update
  }
}

const MAX_BOOT_MEDIA_RAM_BYTES = 100 * 1024 * 1024;

export async function dbLoadAllMediaAssets(): Promise<Record<string, MediaAsset>> {
  const db = await openDb();
  const map: Record<string, MediaAsset> = {};
  let loadedBytes = 0;

  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_MEDIA, 'readonly');
      const store = tx.objectStore(STORE_MEDIA);
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve();
          return;
        }
        try {
          const r = cursor.value as StoredMediaRecord;
          const recordBytes = r.sizeBytes || r.data?.byteLength || r.blob?.size || 0;
          // Avoid blowing iOS Safari boot RAM if multiple large media blobs exist in IndexedDB
          if (loadedBytes + recordBytes <= MAX_BOOT_MEDIA_RAM_BYTES || recordBytes <= 8 * 1024 * 1024) {
            const fallbackMime =
              r.kind === 'audio'
                ? 'audio/mpeg'
                : r.kind === 'image'
                  ? 'image/jpeg'
                  : 'video/mp4';
            const blob = r.data
              ? new Blob([r.data], { type: r.mimeType || fallbackMime })
              : (r.blob as Blob);
            if (blob) {
              loadedBytes += recordBytes;
              map[r.id] = {
                id: r.id,
                kind: r.kind || 'video',
                name: r.name,
                fileName: r.fileName,
                lastModified: r.lastModified,
                blob,
                duration: r.duration,
                width: r.width,
                height: r.height,
                sizeBytes: r.sizeBytes || blob.size,
                thumbnails: r.thumbnails || [],
                waveform: r.waveform,
                objectUrl: URL.createObjectURL(blob),
              };
            }
          }
        } catch {
          // Skip any corrupted record instead of failing app boot
        }
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
  return map;
}

export async function dbSaveProject(project: Project): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction(STORE_PROJECTS, 'readwrite');
    tx.objectStore(STORE_PROJECTS).put(project);
    await txComplete(tx);
  } finally {
    db.close();
  }
}

export async function dbLoadAllProjects(): Promise<Project[]> {
  const db = await openDb();
  const tx = db.transaction(STORE_PROJECTS, 'readonly');
  const list = (await reqToPromise(tx.objectStore(STORE_PROJECTS).getAll())) as Project[];
  db.close();
  return list.map(normalizeProject).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function dbDeleteProjectAndOrphanMedia(projectId: string): Promise<string[]> {
  const db = await openDb();
  const txRead = db.transaction([STORE_PROJECTS, STORE_MEDIA], 'readwrite');
  const projectStore = txRead.objectStore(STORE_PROJECTS);
  const mediaStore = txRead.objectStore(STORE_MEDIA);

  const allProjects = (await reqToPromise(projectStore.getAll())) as Project[];
  const remainingProjects = allProjects.filter((p) => p.id !== projectId);
  const usedMediaIds = new Set<string>();
  for (const p of remainingProjects) {
    for (const c of p.clips || []) {
      usedMediaIds.add(c.mediaId);
    }
    for (const ov of p.overlayClips || []) {
      usedMediaIds.add(ov.mediaId);
    }
    for (const a of p.audioClips || []) {
      usedMediaIds.add(a.mediaId);
    }
    if (p.canvasBackground?.imageMediaId) {
      usedMediaIds.add(p.canvasBackground.imageMediaId);
    }
  }

  projectStore.delete(projectId);

  // Keys avoid materializing every source video/ArrayBuffer just to remove orphans.
  const allMediaIds = await reqToPromise(mediaStore.getAllKeys());
  const deletedMediaIds: string[] = [];
  for (const mediaId of allMediaIds) {
    if (typeof mediaId === 'string' && !usedMediaIds.has(mediaId)) {
      mediaStore.delete(mediaId);
      deletedMediaIds.push(mediaId);
    }
  }

  await txComplete(txRead);
  db.close();
  return deletedMediaIds;
}
