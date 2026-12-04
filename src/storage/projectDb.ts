import { normalizeProject } from '../engine/math/timelineOps';
import type { MediaAsset, Project } from '../types/editor';

const DB_NAME = 'CapCutCloneDB';
const DB_VERSION = 1;
const STORE_PROJECTS = 'projects';
const STORE_MEDIA = 'mediaAssets';

// For files larger than 80 MB, avoid duplicating into an ArrayBuffer in RAM on iPhone
const MAX_ARRAYBUFFER_BYTES = 80 * 1024 * 1024;

interface StoredMediaRecord {
  id: string;
  kind?: 'video' | 'audio';
  name: string;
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
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
        db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_MEDIA)) {
        db.createObjectStore(STORE_MEDIA, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Erro ao abrir IndexedDB'));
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

export async function dbSaveMediaAsset(asset: MediaAsset): Promise<void> {
  const mimeType = asset.blob.type || (asset.kind === 'audio' ? 'audio/mpeg' : 'video/mp4');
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

export async function dbLoadAllMediaAssets(): Promise<Record<string, MediaAsset>> {
  const db = await openDb();
  const tx = db.transaction(STORE_MEDIA, 'readonly');
  const store = tx.objectStore(STORE_MEDIA);
  const records = (await reqToPromise(store.getAll())) as StoredMediaRecord[];
  db.close();

  const map: Record<string, MediaAsset> = {};
  for (const r of records) {
    const blob = r.data
      ? new Blob([r.data], { type: r.mimeType || 'video/mp4' })
      : (r.blob as Blob);
    if (!blob) continue;
    map[r.id] = {
      id: r.id,
      kind: r.kind || 'video',
      name: r.name,
      blob,
      duration: r.duration,
      width: r.width,
      height: r.height,
      sizeBytes: r.sizeBytes,
      thumbnails: r.thumbnails || [],
      waveform: r.waveform,
      objectUrl: URL.createObjectURL(blob),
    };
  }
  return map;
}

export async function dbSaveProject(project: Project): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE_PROJECTS, 'readwrite');
  tx.objectStore(STORE_PROJECTS).put(project);
  await txComplete(tx);
  db.close();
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
    for (const a of p.audioClips || []) {
      usedMediaIds.add(a.mediaId);
    }
  }

  projectStore.delete(projectId);

  const allMedia = (await reqToPromise(mediaStore.getAll())) as StoredMediaRecord[];
  const deletedMediaIds: string[] = [];
  for (const m of allMedia) {
    if (!usedMediaIds.has(m.id)) {
      mediaStore.delete(m.id);
      deletedMediaIds.push(m.id);
    }
  }

  await txComplete(txRead);
  db.close();
  return deletedMediaIds;
}
