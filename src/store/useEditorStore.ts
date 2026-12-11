import { create } from 'zustand';
import { createProjectSaveQueue } from './projectSaveQueue';
import {
  EFFECT_PRESET_LABELS,
  cloneAdjustments,
  createDefaultAdjustments,
} from '../constants/adjustments';
import { detectBeatsFromBlob, type BeatSensitivity } from '../engine/audio/beatDetector';
import {
  extractAudioMetadataAndWaveform,
  extractThumbnailsProgressive,
  extractVideoMetadataFast,
} from '../engine/media/thumbnailExtractor';
import { createDefaultSpeedRamp } from '../engine/math/speedRamp';
import {
  MAX_KEYFRAME_ZOOM,
  bakeAdjustmentLayerIntoClips,
  clampTimelinePxPerSec,
  computeFreeLayerBlockBounds,
  createDefaultAudioDucking,
  createDefaultCanvasBackground,
  createDefaultCrop,
  createDefaultMask,
  deleteClipWithJunction,
  findClipAtTime,
  findClipsAffectedByAdjustmentLayer,
  getAudioClipDuration,
  getClipDuration,
  getMissingMediaRefs,
  getOverlayClipDuration,
  getTotalProjectDuration,
  isClipWithBakedEffects,
  matchFilesToMissingMedia,
  normalizeClip,
  normalizeProject,
  pasteClipboardItemIntoProject,
  recomputeTimelineStarts,
  reorderVideoClipBlock,
  reorderVideoClips,
  shiftFreeLayersByDelta,
  shiftVideoClipBlockByStep,
  splitAudioClipAtTime,
  splitClipAtPlayhead,
  splitOverlayClipAtTime,
  trimAudioClipFromSnapshot,
  trimClipEdge,
  trimClipFromSnapshot,
  trimOverlayClipFromSnapshot,
  trimOverlaySpan,
} from '../engine/math/timelineOps';
import {
  MAX_PERSIST_MEDIA_BYTES,
  dbDeleteProjectAndOrphanMedia,
  dbLoadAllMediaAssets,
  dbLoadAllProjects,
  dbSaveMediaAsset,
  dbSaveProject,
  dbUpdateMediaThumbnails,
} from '../storage/projectDb';
import type {
  ActiveDrawer,
  AdjustToolKey,
  AdjustmentLayerClip,
  AspectRatioOption,
  AudioDuckingConfig,
  AudioTrackClip,
  CanvasBackground,
  ClipAdjustments,
  ClipAnimation,
  ClipCrop,
  ClipTransition,
  ClipboardLayerItem,
  EffectPresetId,
  ExportSettings,
  FrameInterpolationMode,
  KeyframePoseClipboard,
  MaskConfig,
  MediaAsset,
  MediaReferenceMeta,
  OverlayClip,
  Project,
  SelectedLayer,
  SelectedLayerItem,
  SpeedRampConfig,
  TextOverlayClip,
  TimelineClip,
  TransformKeyframe,
  VolumeKeyframe,
} from '../types/editor';

function makeId(prefix = 'id'): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function createEmptyProject(name: string): Project {
  const now = Date.now();
  return {
    id: makeId('proj'),
    name,
    createdAt: now,
    updatedAt: now,
    aspectRatio: 'original',
    canvasBackground: createDefaultCanvasBackground(),
    clips: [],
    overlayClips: [],
    adjustmentClips: [],
    audioClips: [],
    textClips: [],
    globalAdjustments: createDefaultAdjustments(),
    globalMask: createDefaultMask('adjustment'),
    hasGlobalAdjustmentLayer: false,
    globalMuted: false,
    exportSettings: {
      resolution: '1080p',
      fps: 60,
      bitratePreset: 'high',
      customBitrateMbps: 32,
      frameInterpolation: 'none',
    },
    mediaCatalog: {},
  };
}

function buildMediaCatalogEntry(asset: MediaAsset): MediaReferenceMeta {
  return {
    id: asset.id,
    kind: asset.kind || 'video',
    name: asset.name,
    fileName: asset.fileName || asset.name,
    duration: asset.duration,
    sizeBytes: asset.sizeBytes,
    lastModified: asset.lastModified || Date.now(),
    width: asset.width,
    height: asset.height,
    persistedInDb: asset.sizeBytes <= MAX_PERSIST_MEDIA_BYTES,
    thumbnail: asset.thumbnails?.[0],
  };
}

function mergeMediaCatalog(
  existing: Record<string, MediaReferenceMeta> | undefined,
  assets: MediaAsset[],
): Record<string, MediaReferenceMeta> {
  const next: Record<string, MediaReferenceMeta> = { ...(existing || {}) };
  for (const a of assets) {
    const prev = next[a.id];
    const entry = buildMediaCatalogEntry(a);
    next[a.id] = {
      ...entry,
      thumbnail: entry.thumbnail || prev?.thumbnail,
    };
  }
  return next;
}

export type SaveStatus = 'saved' | 'saving' | 'unsaved';

interface EditorState {
  initialized: boolean;
  initializationError: string | null;
  projects: Project[];
  mediaMap: Record<string, MediaAsset>;
  activeProjectId: string | null;
  selectedClipId: string | null;
  selectedLayer: SelectedLayer;
  multiSelectMode: boolean;
  multiSelectedLayers: SelectedLayerItem[];
  clipboardLayer: ClipboardLayerItem | null;
  copiedKeyframePose: KeyframePoseClipboard | null;
  activeDrawer: ActiveDrawer;
  activeAdjustTool: AdjustToolKey;
  adjustTarget: 'clip' | 'global' | 'layer' | 'overlay';
  maskTarget: 'clip' | 'layer' | 'global' | 'overlay';
  showMaskOverlay: boolean;
  keyframeViewMode: 'frame' | 'preview';
  activeTransitionClipId: string | null;
  isDetectingBeats: boolean;
  pxPerSec: number;
  saveStatus: SaveStatus;
  undoStack: Project[];
  redoStack: Project[];
  showMediaPicker: boolean;
  showExportModal: boolean;
  showRelinkModal: boolean;
  isFullscreenPreview: boolean;
  toastMessage: string | null;

  initStore: () => Promise<void>;
  showToast: (msg: string) => void;
  setShowMediaPicker: (open: boolean) => void;
  setShowExportModal: (open: boolean) => void;
  setShowRelinkModal: (open: boolean) => void;
  setIsFullscreenPreview: (fs: boolean) => void;
  relinkMediaFile: (mediaId: string, file: File) => Promise<boolean>;
  relinkMultipleFiles: (files: File[]) => Promise<number>;
  exportProjectBackupJson: (projectId?: string) => void;
  importProjectBackupJson: (file: File) => Promise<void>;

  // Project lifecycle
  createProjectWithFiles: (files: File[], projectName?: string) => Promise<void>;
  createProjectWithSampleClips: () => Promise<void>;
  addMediaFilesToActiveProject: (files: File[]) => Promise<void>;
  addSampleUrlsToActiveProject: (samples: { name: string; url: string }[]) => Promise<void>;
  addAudioFilesToActiveProject: (files: File[], startTimeSec: number) => Promise<void>;
  openProject: (projectId: string) => void;
  closeProject: (thumbnailDataUrl?: string) => Promise<void>;
  renameProject: (projectId: string, name: string) => Promise<void>;
  duplicateProject: (projectId: string) => Promise<void>;
  deleteProject: (projectId: string) => Promise<void>;
  saveProjectNow: (thumbnailDataUrl?: string) => Promise<boolean>;

  // Selection & UI
  selectClip: (clipId: string | null) => void;
  selectLayer: (layer: SelectedLayer) => void;
  setMultiSelectMode: (enabled: boolean) => void;
  toggleMultiSelectItem: (item: SelectedLayerItem) => void;
  clearMultiSelection: () => void;
  selectAllTimelineClips: () => void;
  reorderSelectedClipBlock: (targetSlotIndex: number) => void;
  shiftSelectedClipBlock: (direction: -1 | 1) => void;
  moveFreeLayerBlockAbsolute: (
    items: SelectedLayerItem[],
    initStarts: Record<string, number>,
    rawDeltaSec: number,
    commit?: boolean,
  ) => void;
  nudgeSelectedFreeBlock: (deltaSec: number) => void;
  alignSelectedFreeBlockToTime: (timeSec: number) => void;
  deleteMultiSelectedLayers: () => { updatedProject: Project; junctionTime: number } | null;
  setActiveDrawer: (drawer: ActiveDrawer, target?: 'clip' | 'global' | 'layer' | 'overlay') => void;
  setActiveAdjustTool: (tool: AdjustToolKey) => void;
  setAdjustTarget: (target: 'clip' | 'global' | 'layer' | 'overlay') => void;
  setMaskTarget: (target: 'clip' | 'layer' | 'global' | 'overlay') => void;
  setShowMaskOverlay: (show: boolean) => void;
  setKeyframeViewMode: (mode: 'frame' | 'preview') => void;
  setCopiedKeyframePose: (pose: KeyframePoseClipboard | null) => void;
  setPxPerSec: (pxPerSec: number) => void;

  // Video Timeline editing
  splitAtTime: (playheadSec: number) => { split: boolean; newClipId?: string };
  trimClip: (clipId: string, edge: 'start' | 'end', deltaSec: number, commitHistory?: boolean) => void;
  trimClipAbsolute: (
    clipId: string,
    edge: 'start' | 'end',
    initialTrimStart: number,
    initialTrimEnd: number,
    totalDeltaSec: number,
  ) => void;
  commitHistorySnapshot: (beforeProject?: Project) => void;
  deleteSelectedClip: () => { updatedProject: Project; junctionTime: number } | null;
  duplicateSelectedClip: () => void;
  copySelectedLayer: () => boolean;
  pasteClipboardAt: (timeSec: number) => SelectedLayer;
  toggleClipMirror: (clipId: string) => void;
  toggleClipMirrorV: (clipId: string) => void;
  rotateClip: (clipId: string) => void;
  toggleClipScaleMode: (clipId: string) => void;
  updateClipCrop: (clipId: string, patch: Partial<ClipCrop>, commit?: boolean) => void;
  upsertClipKeyframe: (
    clipId: string,
    kf: Omit<TransformKeyframe, 'id'> & { id?: string },
    commit?: boolean,
  ) => void;
  deleteClipKeyframe: (clipId: string, kfId: string) => void;
  setClipSpeed: (clipId: string, speed: number, commit?: boolean) => void;
  updateClipSpeedRamp: (clipId: string, patch: Partial<SpeedRampConfig>, commit?: boolean) => void;
  setClipFrameInterpolation: (clipId: string, mode: FrameInterpolationMode) => void;
  applyFrameInterpolationToAllClips: (mode: FrameInterpolationMode) => void;
  toggleClipReversed: (clipId: string) => void;
  insertFreezeFrameAt: (
    playheadSec: number,
    captured: { blob: Blob; width: number; height: number },
  ) => Promise<{ freezeClipId: string } | null>;
  reorderClips: (fromIndex: number, toIndex: number) => void;
  openTransitionForClip: (clipId: string) => void;
  setClipTransition: (
    clipId: string,
    transition: ClipTransition | undefined,
    commit?: boolean,
  ) => void;
  applyTransitionToAllCuts: (transition: ClipTransition | undefined) => void;
  updateActiveMask: (patch: Partial<MaskConfig>, commit?: boolean) => void;
  resetActiveMask: () => void;
  updateCanvasBackground: (patch: Partial<CanvasBackground>, commit?: boolean) => void;
  uploadCanvasBackgroundImage: (file: File) => Promise<void>;
  setClipVolume: (clipId: string, volume: number, commit?: boolean) => void;
  toggleGlobalMuted: () => void;
  setAspectRatio: (ratio: AspectRatioOption) => void;
  setExportSettings: (patch: Partial<ExportSettings>) => void;

  // Overlay / Picture-in-Picture & Multi-Layer Video clips
  addOverlayFilesToActiveProject: (files: File[], startTimeSec: number) => Promise<void>;
  addProjectMediaAsOverlay: (mediaId: string, startTimeSec: number, fullScreen?: boolean) => void;
  moveClipToOverlayLayer: (clipId: string) => void;
  promoteOverlayToMainTrack: (overlayId: string) => void;
  splitSelectedOverlayAtTime: (playheadSec: number) => void;
  updateOverlayClip: (id: string, patch: Partial<Omit<OverlayClip, 'id'>>, commit?: boolean) => void;
  trimOverlayClipAbsolute: (
    id: string,
    edge: 'start' | 'end',
    initialStart: number,
    initialTrimStart: number,
    initialTrimEnd: number,
    totalDeltaSec: number,
  ) => void;
  moveOverlayClipAbsolute: (id: string, initialStart: number, totalDeltaSec: number) => void;
  deleteOverlayClip: (id: string) => void;

  // Adjustment / Effect Layer clips
  addAdjustmentLayerAt: (timeSec: number, effectPreset?: EffectPresetId, openAdjust?: boolean) => void;
  updateAdjustmentClip: (
    id: string,
    patch: Partial<Omit<AdjustmentLayerClip, 'id'>>,
    commit?: boolean,
  ) => void;
  trimAdjustmentClipAbsolute: (
    id: string,
    edge: 'start' | 'end',
    initialStart: number,
    initialDuration: number,
    totalDeltaSec: number,
  ) => void;
  moveAdjustmentClipAbsolute: (id: string, initialStart: number, totalDeltaSec: number) => void;
  setAdjustmentClipSpan: (
    id: string,
    timelineStart: number,
    duration: number,
    commit?: boolean,
  ) => void;
  deleteAdjustmentClip: (id: string) => void;
  bakeAdjustmentLayerToClips: (
    layerId: string,
  ) => { affectedCount: number; firstClipId: string | null };
  removeClipEffectPreset: (clipId: string, preset: EffectPresetId) => void;
  toggleAdjustmentLayerIgnoreBaked: (layerId: string) => void;
  toggleClipBakedEffectsFlag: (clipId: string) => void;

  // Audio Layer clips
  updateAudioClip: (id: string, patch: Partial<Omit<AudioTrackClip, 'id'>>, commit?: boolean) => void;
  trimAudioClipAbsolute: (
    id: string,
    edge: 'start' | 'end',
    initialStart: number,
    initialTrimStart: number,
    initialTrimEnd: number,
    totalDeltaSec: number,
  ) => void;
  moveAudioClipAbsolute: (id: string, initialStart: number, totalDeltaSec: number) => void;
  splitSelectedAudioAtTime: (playheadSec: number) => void;
  deleteAudioClip: (id: string) => void;
  detectBeatsForAudioClip: (audioClipId: string, sensitivity: BeatSensitivity) => Promise<void>;
  toggleManualBeatAt: (audioClipId: string, playheadSec: number) => void;
  clearAudioBeats: (audioClipId: string) => void;
  splitVideoOnAudioBeats: (audioClipId: string) => number;
  updateAudioDucking: (
    audioClipId: string,
    patch: Partial<AudioDuckingConfig>,
    commit?: boolean,
  ) => void;
  upsertAudioVolumeKeyframe: (audioClipId: string, timeLocal: number, volume: number, commit?: boolean) => void;
  deleteAudioVolumeKeyframe: (audioClipId: string, kfId: string) => void;

  // Text / Subtitles Layer clips
  addTextClipAt: (timeSec: number, initialText?: string) => void;
  updateTextClip: (id: string, patch: Partial<Omit<TextOverlayClip, 'id'>>, commit?: boolean) => void;
  trimTextClipAbsolute: (
    id: string,
    edge: 'start' | 'end',
    initialStart: number,
    initialDuration: number,
    totalDeltaSec: number,
  ) => void;
  moveTextClipAbsolute: (id: string, initialStart: number, totalDeltaSec: number) => void;
  setTextClipSpan: (
    id: string,
    timelineStart: number,
    duration: number,
    commit?: boolean,
  ) => void;
  alignLayerToClipAtTime: (kind: 'adjustment' | 'text' | 'overlay', id: string, refTimeSec: number) => void;
  snapLayerEdgeToTime: (kind: 'adjustment' | 'text' | 'overlay', id: string, timeSec: number) => void;
  deleteTextClip: (id: string) => void;

  // Adjustments & Color Match & Animations
  updateAdjustments: (
    updater: (prev: ClipAdjustments) => ClipAdjustments,
    commit?: boolean,
  ) => void;
  applyClipAdjustmentsToAll: () => void;
  applyAdjustmentsToSameMedia: (mediaId: string, adjustments: ClipAdjustments) => void;
  resetActiveAdjustments: () => void;
  updateClipAnimation: (
    clipId: string,
    patch: Partial<ClipAnimation>,
    commit?: boolean,
  ) => void;

  // Undo / Redo
  undo: () => void;
  redo: () => void;

  // Hierarchical Back Navigation (for left-edge swipe & iOS Safari native swipe-back)
  stepBack: () => boolean;
}

export type BackActionTarget =
  | 'exit-fullscreen'
  | 'close-media-picker'
  | 'close-export'
  | 'close-relink'
  | 'close-drawer'
  | 'deselect-layer'
  | 'close-project'
  | null;

export function resolveBackAction(state: {
  isFullscreenPreview: boolean;
  showMediaPicker: boolean;
  showExportModal: boolean;
  showRelinkModal: boolean;
  activeDrawer: ActiveDrawer;
  selectedClipId: string | null;
  selectedLayer: SelectedLayer;
  multiSelectMode?: boolean;
  multiSelectedLayers?: SelectedLayerItem[];
  activeProjectId: string | null;
}): BackActionTarget {
  if (state.isFullscreenPreview) return 'exit-fullscreen';
  if (state.showMediaPicker) return 'close-media-picker';
  if (state.showExportModal) return 'close-export';
  if (state.showRelinkModal) return 'close-relink';
  if (state.activeDrawer !== null) return 'close-drawer';
  if (
    state.multiSelectMode ||
    (state.multiSelectedLayers?.length ?? 0) > 0 ||
    state.selectedClipId !== null ||
    state.selectedLayer !== null
  ) {
    return 'deselect-layer';
  }
  if (state.activeProjectId !== null) return 'close-project';
  return null;
}

let toastTimer: number | null = null;

const projectSaves = createProjectSaveQueue<Project>({
  write: dbSaveProject,
  onStatus: (projectId, saveStatus) => {
    const state = useEditorStore.getState();
    if (state.activeProjectId === projectId && state.saveStatus !== saveStatus) {
      useEditorStore.setState({ saveStatus });
    }
  },
});

export function flushPendingProjectSaves(): Promise<boolean[]> {
  return projectSaves.flushAll();
}

function scheduleAutoSave(project: Project, _set: (partial: Partial<EditorState>) => void) {
  // Callers often pass the object from before replaceActiveProject stamped it.
  // Persist the current immutable snapshot, including catalog/thumbnail updates.
  const current = useEditorStore.getState().projects.find((item) => item.id === project.id);
  if (current) projectSaves.schedule(current);
}

function getActiveProject(state: EditorState): Project | null {
  if (!state.activeProjectId) return null;
  return state.projects.find((p) => p.id === state.activeProjectId) ?? null;
}

function backfillProjectMediaCatalog(
  project: Project,
  mediaMap: Record<string, MediaAsset>,
): Project {
  const neededIds = new Set<string>();
  for (const c of project.clips || []) neededIds.add(c.mediaId);
  for (const ov of project.overlayClips || []) neededIds.add(ov.mediaId);
  for (const a of project.audioClips || []) neededIds.add(a.mediaId);
  if (project.canvasBackground?.mode === 'image' && project.canvasBackground.imageMediaId) {
    neededIds.add(project.canvasBackground.imageMediaId);
  }

  const missingAssets: MediaAsset[] = [];
  for (const id of neededIds) {
    const existing = project.mediaCatalog?.[id];
    const live = mediaMap[id];
    if (live && (!existing || !existing.sizeBytes || (!existing.thumbnail && live.thumbnails[0]))) {
      missingAssets.push(live);
    }
  }
  if (missingAssets.length === 0) return project;
  return {
    ...project,
    mediaCatalog: mergeMediaCatalog(project.mediaCatalog, missingAssets),
  };
}

function replaceActiveProject(
  state: EditorState,
  updated: Project,
  pushUndoSnapshot?: Project,
): Partial<EditorState> {
  const enriched = backfillProjectMediaCatalog(updated, state.mediaMap);
  const stamped: Project = { ...enriched, updatedAt: Date.now() };
  const nextProjects = state.projects.map((p) => (p.id === stamped.id ? stamped : p));
  return {
    projects: nextProjects,
    ...(pushUndoSnapshot
      ? {
          undoStack: [...state.undoStack.slice(-39), structuredClone(pushUndoSnapshot)],
          redoStack: [],
        }
      : {}),
  };
}

/**
 * Instant video import (< 250ms even for large/long files):
 * 1) Reads only metadata immediately so editor opens right away.
 * 2) Extracts lightweight thumbnails & persists to IndexedDB asynchronously in background.
 */
interface ImportMetaOpts {
  fileName?: string;
  lastModified?: number;
  fixedId?: string;
}

async function importVideoFast(
  name: string,
  blob: Blob,
  onBackgroundThumbs: (mediaId: string, thumbnails: string[]) => void,
  onHeavyFileNotice?: (sizeBytes: number) => void,
  metaOpts?: ImportMetaOpts,
): Promise<MediaAsset> {
  const id = metaOpts?.fixedId || makeId('media');
  const objectUrl = URL.createObjectURL(blob);
  const meta = await extractVideoMetadataFast(objectUrl);

  const asset: MediaAsset = {
    id,
    kind: 'video',
    name,
    fileName: metaOpts?.fileName || name,
    lastModified: metaOpts?.lastModified || Date.now(),
    blob,
    objectUrl,
    duration: meta.duration,
    width: meta.width,
    height: meta.height,
    sizeBytes: blob.size,
    thumbnails: [],
  };

  const isHeavy = blob.size > MAX_PERSIST_MEDIA_BYTES || meta.duration > 120;
  if (blob.size > MAX_PERSIST_MEDIA_BYTES) {
    onHeavyFileNotice?.(blob.size);
  } else {
    void dbSaveMediaAsset(asset).catch(() => {});
  }

  // For heavy 4K/long videos, delay background thumbnail extraction and extract only 3 lightweight frames so hardware decoder stays free for playback
  const frameCount = isHeavy ? 3 : 6;
  const delayMs = isHeavy ? 750 : 120;
  void extractThumbnailsProgressive(
    objectUrl,
    meta.duration,
    meta.width,
    meta.height,
    (thumbs) => {
      onBackgroundThumbs(id, thumbs);
    },
    frameCount,
    delayMs,
  ).then((finalThumbs) => {
    if (finalThumbs.length > 0) {
      onBackgroundThumbs(id, finalThumbs);
      if (blob.size <= MAX_PERSIST_MEDIA_BYTES) {
        void dbUpdateMediaThumbnails(id, finalThumbs);
      }
    }
  });

  return asset;
}

async function importAudioFast(
  name: string,
  blob: Blob,
  metaOpts?: ImportMetaOpts,
): Promise<MediaAsset> {
  const id = metaOpts?.fixedId || makeId('audio');
  const objectUrl = URL.createObjectURL(blob);
  const info = await extractAudioMetadataAndWaveform(blob, objectUrl);
  const asset: MediaAsset = {
    id,
    kind: 'audio',
    name,
    fileName: metaOpts?.fileName || name,
    lastModified: metaOpts?.lastModified || Date.now(),
    blob,
    objectUrl,
    duration: info.duration,
    width: 0,
    height: 0,
    sizeBytes: blob.size,
    thumbnails: [],
    waveform: info.waveform,
  };
  void dbSaveMediaAsset(asset).catch(() => {});
  return asset;
}

async function importImageFast(
  name: string,
  blob: Blob,
  dims?: { width: number; height: number },
  metaOpts?: ImportMetaOpts,
): Promise<MediaAsset> {
  const id = metaOpts?.fixedId || makeId('img');
  const objectUrl = URL.createObjectURL(blob);

  let width = dims?.width || 0;
  let height = dims?.height || 0;
  let thumbUrl = '';

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Falha ao ler imagem'));
      el.src = objectUrl;
    });
    if (!width || !height) {
      width = img.naturalWidth || 1080;
      height = img.naturalHeight || 1920;
    }
    const maxW = 160;
    const scale = Math.min(1, maxW / Math.max(1, width));
    const tw = Math.max(16, Math.round(width * scale));
    const th = Math.max(16, Math.round(height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(img, 0, 0, tw, th);
      thumbUrl = canvas.toDataURL('image/jpeg', 0.72);
    }
  } catch {
    width = width || 1080;
    height = height || 1920;
  }

  const asset: MediaAsset = {
    id,
    kind: 'image',
    name,
    fileName: metaOpts?.fileName || name,
    lastModified: metaOpts?.lastModified || Date.now(),
    blob,
    objectUrl,
    duration: 3.0,
    width,
    height,
    sizeBytes: blob.size,
    thumbnails: thumbUrl ? [thumbUrl] : [],
  };
  void dbSaveMediaAsset(asset).catch(() => {});
  return asset;
}

function buildClipFromAsset(asset: MediaAsset): TimelineClip {
  return {
    id: makeId('clip'),
    mediaId: asset.id,
    name: asset.name,
    sourceDuration: asset.duration,
    trimStart: 0,
    trimEnd: asset.duration,
    timelineStart: 0,
    speed: 1,
    speedRamp: createDefaultSpeedRamp(),
    frameInterpolation: 'none',
    reversed: false,
    isFreezeFrame: asset.kind === 'image',
    volume: 1,
    muted: asset.kind === 'image',
    mirrorH: false,
    mirrorV: false,
    rotation: 0,
    scaleMode: 'fit',
    crop: createDefaultCrop(),
    mask: createDefaultMask('adjustment'),
    keyframes: [],
    adjustments: createDefaultAdjustments(),
    animation: {
      inType: 'none',
      inDuration: 0.5,
      outType: 'none',
      outDuration: 0.5,
    },
  };
}

export const useEditorStore = create<EditorState>((set, get) => {
  let initializationTask: Promise<void> | null = null;
  const handleBackgroundThumbs = (mediaId: string, thumbnails: string[]) => {
    const projectsToPersist: Project[] = [];
    set((state) => {
      const existing = state.mediaMap[mediaId];
      if (!existing) return state;
      const updatedAsset: MediaAsset = { ...existing, thumbnails };
      const nextMediaMap = { ...state.mediaMap, [mediaId]: updatedAsset };
      // Also backfill project thumbnail AND mediaCatalog thumbnail (critical so >180MB streaming videos stay visually identifiable after reload!)
      const firstThumb = thumbnails[0];
      const nextProjects = firstThumb
        ? state.projects.map((p) => {
            const usesMedia =
              p.clips.some((c) => c.mediaId === mediaId) ||
              (p.overlayClips || []).some((o) => o.mediaId === mediaId);
            if (!usesMedia) return p;
            const prevCat = p.mediaCatalog?.[mediaId];
            const needsCatalogThumb = !prevCat?.thumbnail;
            const needsProjThumb = !p.thumbnailDataUrl;
            if (!needsCatalogThumb && !needsProjThumb) return p;
            const updatedP: Project = {
              ...p,
              ...(needsProjThumb ? { thumbnailDataUrl: firstThumb } : {}),
              mediaCatalog: {
                ...(p.mediaCatalog || {}),
                [mediaId]: {
                  ...(prevCat || buildMediaCatalogEntry(updatedAsset)),
                  thumbnail: firstThumb,
                },
              },
            };
            projectsToPersist.push(updatedP);
            return updatedP;
          })
        : state.projects;
      return { mediaMap: nextMediaMap, projects: nextProjects };
    });
    for (const p of projectsToPersist) {
      scheduleAutoSave(p, set);
    }
  };

  return {
    initialized: false,
    initializationError: null,
    projects: [],
    mediaMap: {},
    activeProjectId: null,
    selectedClipId: null,
    selectedLayer: null,
    multiSelectMode: false,
    multiSelectedLayers: [],
    clipboardLayer: null,
    copiedKeyframePose: null,
    activeDrawer: null,
    activeAdjustTool: 'brightness',
    adjustTarget: 'clip',
    maskTarget: 'clip',
    showMaskOverlay: false,
    keyframeViewMode: 'frame',
    activeTransitionClipId: null,
    isDetectingBeats: false,
    pxPerSec: 64,
    saveStatus: 'saved',
    undoStack: [],
    redoStack: [],
    showMediaPicker: false,
    showExportModal: false,
    showRelinkModal: false,
    isFullscreenPreview: false,
    toastMessage: null,

    initStore: async () => {
      if (get().initialized) return;
      if (initializationTask) return initializationTask;
      set({ initializationError: null });
      initializationTask = (async () => {
        const [projects, media] = await Promise.allSettled([
          dbLoadAllProjects(), dbLoadAllMediaAssets(),
        ]);
        if (projects.status === 'fulfilled' && media.status === 'fulfilled') {
          set({ projects: projects.value, mediaMap: media.value, initialized: true });
        } else {
          if (media.status === 'fulfilled') {
            for (const asset of Object.values(media.value)) URL.revokeObjectURL(asset.objectUrl);
          }
          // Failure is recoverable; an unread database must never look empty.
          set({ initializationError: 'Não foi possível carregar seus projetos. Tente novamente para abrir o armazenamento local.' });
        }
      })().finally(() => { initializationTask = null; });
      return initializationTask;
    },

    showToast: (msg: string) => {
      if (toastTimer !== null) clearTimeout(toastTimer);
      set({ toastMessage: msg });
      toastTimer = window.setTimeout(() => {
        set({ toastMessage: null });
      }, 2400);
    },

    setShowMediaPicker: (open) => set({ showMediaPicker: open }),
    setShowExportModal: (open) => set({ showExportModal: open }),
    setShowRelinkModal: (open) => set({ showRelinkModal: open }),
    setIsFullscreenPreview: (fs) => set({ isFullscreenPreview: fs }),

    relinkMediaFile: async (mediaId, file) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return false;

      const missingList = getMissingMediaRefs(project, state.mediaMap);
      const targetMeta =
        missingList.find((m) => m.meta.id === mediaId)?.meta || project.mediaCatalog?.[mediaId];
      const expectedKind =
        targetMeta?.kind ||
        (file.type.startsWith('audio/')
          ? 'audio'
          : file.type.startsWith('image/')
            ? 'image'
            : 'video');
      const baseName = file.name.replace(/\.[^.]+$/, '');
      const opts: ImportMetaOpts = {
        fileName: file.name,
        lastModified: file.lastModified,
        fixedId: mediaId,
      };

      let asset: MediaAsset;
      if (expectedKind === 'audio') {
        asset = await importAudioFast(baseName, file, opts);
      } else if (expectedKind === 'image') {
        asset = await importImageFast(baseName, file, undefined, opts);
      } else {
        asset = await importVideoFast(baseName, file, handleBackgroundThumbs, undefined, opts);
      }

      const freshState = get();
      const freshProject = getActiveProject(freshState);
      if (!freshProject) return false;

      const prevAsset = freshState.mediaMap[mediaId];
      if (prevAsset?.objectUrl) {
        try {
          URL.revokeObjectURL(prevAsset.objectUrl);
        } catch {
          // ignore
        }
      }

      const nextMediaMap = { ...freshState.mediaMap, [mediaId]: asset };
      const updatedProject: Project = {
        ...freshProject,
        mediaCatalog: mergeMediaCatalog(freshProject.mediaCatalog, [asset]),
      };

      const remainingMissing = getMissingMediaRefs(updatedProject, nextMediaMap);
      set({
        ...replaceActiveProject(freshState, updatedProject),
        mediaMap: nextMediaMap,
        showRelinkModal: remainingMissing.length > 0 ? freshState.showRelinkModal : false,
      });
      scheduleAutoSave(updatedProject, set);

      if (
        targetMeta &&
        targetMeta.duration > 0 &&
        expectedKind !== 'image' &&
        Math.abs(asset.duration - targetMeta.duration) > Math.max(2, targetMeta.duration * 0.08)
      ) {
        get().showToast(
          `Reconectado! Aviso: duração (${asset.duration.toFixed(1)}s) difere da original (${targetMeta.duration.toFixed(1)}s)`,
        );
      } else {
        get().showToast(`"${asset.name}" reconectado com todos os cortes!`);
      }
      return true;
    },

    relinkMultipleFiles: async (files) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || files.length === 0) return 0;
      const missing = getMissingMediaRefs(project, state.mediaMap);
      const matches = matchFilesToMissingMedia(files, missing);
      let linked = 0;
      for (const m of matches) {
        const ok = await get().relinkMediaFile(m.mediaId, files[m.fileIndex]);
        if (ok) linked++;
      }
      if (linked === 0) {
        get().showToast('Nenhum arquivo correspondeu automaticamente — selecione direto no cartão');
      }
      return linked;
    },

    exportProjectBackupJson: (projectId) => {
      const state = get();
      const target = projectId
        ? state.projects.find((p) => p.id === projectId) ?? null
        : getActiveProject(state);
      if (!target) return;

      const referencedAssets: MediaAsset[] = [];
      for (const c of target.clips || []) {
        if (state.mediaMap[c.mediaId]) referencedAssets.push(state.mediaMap[c.mediaId]);
      }
      for (const ov of target.overlayClips || []) {
        if (state.mediaMap[ov.mediaId]) referencedAssets.push(state.mediaMap[ov.mediaId]);
      }
      for (const a of target.audioClips || []) {
        if (state.mediaMap[a.mediaId]) referencedAssets.push(state.mediaMap[a.mediaId]);
      }
      if (target.canvasBackground?.imageMediaId && state.mediaMap[target.canvasBackground.imageMediaId]) {
        referencedAssets.push(state.mediaMap[target.canvasBackground.imageMediaId]);
      }

      const enriched: Project = {
        ...target,
        mediaCatalog: mergeMediaCatalog(target.mediaCatalog, referencedAssets),
      };

      const payload = {
        format: 'capcut-mobile-project-backup',
        version: 1,
        exportedAt: Date.now(),
        project: enriched,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const safeName = (target.name || 'projeto').replace(/[^a-z0-9\-_]+/gi, '_');
      a.href = url;
      a.download = `${safeName}.capcut-backup.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      state.showToast('Backup do projeto (.json) salvo!');
    },

    importProjectBackupJson: async (file) => {
      try {
        const text = await file.text();
        const parsed = JSON.parse(text) as { project?: Project } & Partial<Project>;
        const rawProject =
          parsed?.project && Array.isArray(parsed.project.clips)
            ? parsed.project
            : (parsed as Project);
        if (!rawProject || !Array.isArray(rawProject.clips)) {
          get().showToast('Arquivo de backup inválido');
          return;
        }
        const normalized = normalizeProject(rawProject);
        const state = get();
        const idExists = state.projects.some((p) => p.id === normalized.id);
        const restored: Project = {
          ...normalized,
          id: idExists ? makeId('proj') : normalized.id,
          name: idExists ? `${normalized.name} (restaurado)` : normalized.name,
          updatedAt: Date.now(),
        };
        await dbSaveProject(restored);
        const missing = getMissingMediaRefs(restored, state.mediaMap);
        set((s) => ({
          projects: [restored, ...s.projects],
          activeProjectId: restored.id,
          selectedClipId: null,
          selectedLayer: null,
          activeDrawer: null,
          showMaskOverlay: false,
          activeTransitionClipId: null,
          showRelinkModal: missing.length > 0,
          undoStack: [],
          redoStack: [],
          saveStatus: 'saved',
          isFullscreenPreview: false,
        }));
        get().showToast(
          missing.length > 0
            ? `Backup restaurado! Reconecte ${missing.length} arquivo(s) de mídia.`
            : `Projeto "${restored.name}" restaurado!`,
        );
      } catch {
        get().showToast('Não foi possível ler este arquivo de backup');
      }
    },

    createProjectWithFiles: async (files, projectName) => {
      if (files.length === 0) return;
      const assets = await Promise.all(
        files.map((file) =>
          importVideoFast(
            file.name.replace(/\.[^.]+$/, ''),
            file,
            handleBackgroundThumbs,
            (bytes) => {
              const mb = Math.round(bytes / (1024 * 1024));
              get().showToast(`Vídeo grande (${mb} MB) em modo streaming · metadados salvos`);
            },
            { fileName: file.name, lastModified: file.lastModified },
          ),
        ),
      );
      const newMediaMap = { ...get().mediaMap };
      for (const a of assets) newMediaMap[a.id] = a;

      const projNumber = get().projects.length + 1;
      const proj = createEmptyProject(
        projectName || `Projeto ${projNumber.toString().padStart(2, '0')}`,
      );
      proj.clips = recomputeTimelineStarts(assets.map(buildClipFromAsset));
      proj.mediaCatalog = mergeMediaCatalog(proj.mediaCatalog, assets);

      const firstClipId = proj.clips[0]?.id ?? null;
      set((state) => ({
        mediaMap: newMediaMap,
        projects: [proj, ...state.projects],
        activeProjectId: proj.id,
        selectedClipId: firstClipId,
        selectedLayer: firstClipId ? { kind: 'video', id: firstClipId } : null,
        activeDrawer: null,
        showMaskOverlay: false,
        activeTransitionClipId: null,
        undoStack: [],
        redoStack: [],
        saveStatus: 'saved',
        showMediaPicker: false,
      }));
      scheduleAutoSave(proj, set);
      void projectSaves.flush(proj.id);
    },

    createProjectWithSampleClips: async () => {
      const base = import.meta.env.BASE_URL;
      const samples = [
        { name: 'Cena Urbana 1080p60', url: `${base}samples/cena-urbana-1080p60.mp4` },
        { name: 'Cores Retrato 1080p60', url: `${base}samples/cores-retrato-1080p60.mp4` },
      ];
      const assets: MediaAsset[] = [];
      for (const s of samples) {
        const resp = await fetch(s.url);
        if (!resp.ok) {
          throw new Error(`Falha ao carregar vídeo de exemplo (${resp.status}).`);
        }
        const blob = await resp.blob();
        assets.push(await importVideoFast(s.name, blob, handleBackgroundThumbs));
      }
      const newMediaMap = { ...get().mediaMap };
      for (const a of assets) newMediaMap[a.id] = a;

      const projNumber = get().projects.length + 1;
      const proj = createEmptyProject(`Projeto Demo ${projNumber.toString().padStart(2, '0')}`);
      proj.clips = recomputeTimelineStarts(assets.map(buildClipFromAsset));
      proj.mediaCatalog = mergeMediaCatalog(proj.mediaCatalog, assets);

      const firstClipId = proj.clips[0]?.id ?? null;
      set((state) => ({
        mediaMap: newMediaMap,
        projects: [proj, ...state.projects],
        activeProjectId: proj.id,
        selectedClipId: firstClipId,
        selectedLayer: firstClipId ? { kind: 'video', id: firstClipId } : null,
        activeDrawer: null,
        showMaskOverlay: false,
        activeTransitionClipId: null,
        undoStack: [],
        redoStack: [],
        saveStatus: 'saved',
        showMediaPicker: false,
      }));
      scheduleAutoSave(proj, set);
      void projectSaves.flush(proj.id);
    },

    addMediaFilesToActiveProject: async (files) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || files.length === 0) return;

      const assets = await Promise.all(
        files.map((f) =>
          importVideoFast(
            f.name.replace(/\.[^.]+$/, ''),
            f,
            handleBackgroundThumbs,
            (bytes) => {
              const mb = Math.round(bytes / (1024 * 1024));
              get().showToast(`Vídeo grande (${mb} MB) em modo streaming · metadados salvos`);
            },
            { fileName: f.name, lastModified: f.lastModified },
          ),
        ),
      );
      const newMediaMap = { ...get().mediaMap };
      for (const a of assets) newMediaMap[a.id] = a;

      const newClips = assets.map(buildClipFromAsset);
      const updated: Project = {
        ...project,
        clips: recomputeTimelineStarts([...project.clips, ...newClips]),
        mediaCatalog: mergeMediaCatalog(project.mediaCatalog, assets),
      };

      const patch = replaceActiveProject(get(), updated, project);
      const firstId = newClips[0]?.id ?? get().selectedClipId;
      set({
        ...patch,
        mediaMap: newMediaMap,
        selectedClipId: firstId,
        selectedLayer: firstId ? { kind: 'video', id: firstId } : get().selectedLayer,
        showMediaPicker: false,
      });
      scheduleAutoSave(updated, set);
    },

    addSampleUrlsToActiveProject: async (samples) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || samples.length === 0) return;

      const assets: MediaAsset[] = [];
      for (const s of samples) {
        const resp = await fetch(s.url);
        if (!resp.ok) {
          throw new Error(`Falha ao carregar vídeo de exemplo (${resp.status}).`);
        }
        const blob = await resp.blob();
        assets.push(await importVideoFast(s.name, blob, handleBackgroundThumbs));
      }
      const newMediaMap = { ...get().mediaMap };
      for (const a of assets) newMediaMap[a.id] = a;

      const newClips = assets.map(buildClipFromAsset);
      const updated: Project = {
        ...project,
        clips: recomputeTimelineStarts([...project.clips, ...newClips]),
        mediaCatalog: mergeMediaCatalog(project.mediaCatalog, assets),
      };

      const patch = replaceActiveProject(get(), updated, project);
      const firstId = newClips[0]?.id ?? get().selectedClipId;
      set({
        ...patch,
        mediaMap: newMediaMap,
        selectedClipId: firstId,
        selectedLayer: firstId ? { kind: 'video', id: firstId } : get().selectedLayer,
        showMediaPicker: false,
      });
      scheduleAutoSave(updated, set);
    },

    addAudioFilesToActiveProject: async (files, startTimeSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || files.length === 0) return;

      const assets = await Promise.all(
        files.map((f) =>
          importAudioFast(f.name.replace(/\.[^.]+$/, ''), f, {
            fileName: f.name,
            lastModified: f.lastModified,
          }),
        ),
      );
      const newMediaMap = { ...get().mediaMap };
      for (const a of assets) newMediaMap[a.id] = a;

      let cursor = Math.max(0, startTimeSec);
      const videoEnd = getTotalProjectDuration(project);
      const newAudioClips: AudioTrackClip[] = assets.map((asset) => {
        const maxDefaultEnd = videoEnd > 0 ? Math.min(asset.duration, Math.max(1, videoEnd - cursor)) : asset.duration;
        const trimEnd = maxDefaultEnd >= 0.5 ? maxDefaultEnd : asset.duration;
        const clip: AudioTrackClip = {
          id: makeId('aud'),
          mediaId: asset.id,
          name: asset.name,
          sourceDuration: asset.duration,
          trimStart: 0,
          trimEnd,
          timelineStart: Number(cursor.toFixed(3)),
          volume: 1,
          muted: false,
          fadeIn: 0,
          fadeOut: 0,
          beats: [],
          ducking: createDefaultAudioDucking(),
          volumeKeyframes: [],
        };
        cursor += trimEnd;
        return clip;
      });

      const updated: Project = {
        ...project,
        audioClips: [...(project.audioClips || []), ...newAudioClips],
        mediaCatalog: mergeMediaCatalog(project.mediaCatalog, assets),
      };
      const patch = replaceActiveProject(get(), updated, project);
      const firstAudio = newAudioClips[0];
      set({
        ...patch,
        mediaMap: newMediaMap,
        selectedClipId: null,
        selectedLayer: firstAudio ? { kind: 'audio', id: firstAudio.id } : null,
        activeDrawer: 'audio',
      });
      scheduleAutoSave(updated, set);
      get().showToast(`Áudio "${firstAudio.name}" adicionado`);
    },

    openProject: (projectId) => {
      const proj = get().projects.find((p) => p.id === projectId);
      if (!proj) return;
      const missing = getMissingMediaRefs(proj, get().mediaMap);
      set({
        activeProjectId: proj.id,
        selectedClipId: null,
        selectedLayer: null,
        multiSelectMode: false,
        multiSelectedLayers: [],
        activeDrawer: null,
        showMaskOverlay: false,
        activeTransitionClipId: null,
        showExportModal: false,
        showMediaPicker: false,
        showRelinkModal: missing.length > 0,
        undoStack: [],
        redoStack: [],
        saveStatus: projectSaves.getStatus(proj.id),
        isFullscreenPreview: false,
      });
    },

    closeProject: async (thumbnailDataUrl) => {
      const closingId = get().activeProjectId;
      const saved = await get().saveProjectNow(thumbnailDataUrl);
      if (get().activeProjectId !== closingId) return;
      if (!saved) {
        get().showToast('Não foi possível salvar. Seu projeto continua aberto para tentar novamente.');
        return;
      }
      set({
        activeProjectId: null,
        selectedClipId: null,
        selectedLayer: null,
        multiSelectMode: false,
        multiSelectedLayers: [],
        activeDrawer: null,
        showExportModal: false,
        showRelinkModal: false,
        isFullscreenPreview: false,
        undoStack: [],
        redoStack: [],
      });
    },

    stepBack: () => {
      const state = get();
      const action = resolveBackAction(state);
      if (!action) return false;
      switch (action) {
        case 'exit-fullscreen':
          set({ isFullscreenPreview: false });
          return true;
        case 'close-media-picker':
          set({ showMediaPicker: false });
          return true;
        case 'close-export':
          set({ showExportModal: false });
          return true;
        case 'close-relink':
          set({ showRelinkModal: false });
          return true;
        case 'close-drawer':
          set({ activeDrawer: null, showMaskOverlay: false, activeTransitionClipId: null });
          return true;
        case 'deselect-layer':
          set({
            selectedClipId: null,
            selectedLayer: null,
            multiSelectMode: false,
            multiSelectedLayers: [],
            adjustTarget: 'global',
            maskTarget: 'global',
          });
          return true;
        case 'close-project':
          // Capture & persist current project asynchronously, then return to Home synchronously (instant back-swipe!)
          void state.saveProjectNow();
          set({
            activeProjectId: null,
            selectedClipId: null,
            selectedLayer: null,
            multiSelectMode: false,
            multiSelectedLayers: [],
            activeDrawer: null,
            showExportModal: false,
            showRelinkModal: false,
            isFullscreenPreview: false,
            undoStack: [],
            redoStack: [],
          });
          return true;
      }
    },

    renameProject: async (projectId, name) => {
      const clean = name.trim();
      if (!clean) return;
      const target = get().projects.find((p) => p.id === projectId);
      if (!target) return;
      const updated = { ...target, name: clean, updatedAt: Date.now() };
      set((s) => ({
        projects: s.projects.map((p) => (p.id === projectId ? updated : p)),
      }));
      scheduleAutoSave(updated, set);
      await projectSaves.flush(projectId);
    },

    duplicateProject: async (projectId) => {
      const target = get().projects.find((p) => p.id === projectId);
      if (!target) return;
      const now = Date.now();
      const copy: Project = {
        ...structuredClone(target),
        id: makeId('proj'),
        name: `${target.name} (cópia)`,
        createdAt: now,
        updatedAt: now,
      };
      await dbSaveProject(copy);
      set((s) => ({ projects: [copy, ...s.projects] }));
      get().showToast('Projeto duplicado');
    },

    deleteProject: async (projectId) => {
      await projectSaves.cancel(projectId);
      let deletedMediaIds: string[];
      try {
        deletedMediaIds = await dbDeleteProjectAndOrphanMedia(projectId);
      } catch (error) {
        projectSaves.forget(projectId);
        const current = get().projects.find((p) => p.id === projectId);
        if (current) scheduleAutoSave(current, set);
        throw error;
      }
      set((s) => {
        const nextMedia = { ...s.mediaMap };
        for (const mId of deletedMediaIds) {
          if (nextMedia[mId]) {
            URL.revokeObjectURL(nextMedia[mId].objectUrl);
            delete nextMedia[mId];
          }
        }
        return {
          projects: s.projects.filter((p) => p.id !== projectId),
          mediaMap: nextMedia,
          activeProjectId: s.activeProjectId === projectId ? null : s.activeProjectId,
        };
      });
      projectSaves.forget(projectId);
    },

    saveProjectNow: async (thumbnailDataUrl) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return false;
      const enriched = backfillProjectMediaCatalog(project, state.mediaMap);
      const stamped: Project = {
        ...enriched,
        updatedAt: Date.now(),
        ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
      };
      // Apply metadata before awaiting I/O. A completed save never replaces edits
      // performed while IndexedDB was writing an earlier revision.
      set((s) => ({ projects: s.projects.map((p) => p.id === stamped.id ? stamped : p) }));
      projectSaves.schedule(stamped);
      return await projectSaves.flush(stamped.id);
    },

    selectClip: (clipId) =>
      set((state) => ({
        selectedClipId: clipId,
        selectedLayer: clipId ? { kind: 'video', id: clipId } : null,
        multiSelectMode: clipId ? state.multiSelectMode : false,
        multiSelectedLayers: clipId ? state.multiSelectedLayers : [],
        adjustTarget: clipId ? 'clip' : 'global',
        maskTarget: clipId ? 'clip' : 'global',
        activeDrawer:
          clipId === null &&
          (state.activeDrawer === 'animation' ||
            state.activeDrawer === 'keyframes' ||
            state.activeDrawer === 'crop' ||
            state.activeDrawer === 'speed' ||
            state.activeDrawer === 'color-match' ||
            state.activeDrawer === 'volume')
            ? null
            : state.activeDrawer,
      })),

    selectLayer: (layer) =>
      set((state) => ({
        selectedLayer: layer,
        selectedClipId: layer?.kind === 'video' ? layer.id : null,
        multiSelectMode: layer === null ? false : state.multiSelectMode,
        multiSelectedLayers: layer === null ? [] : state.multiSelectedLayers,
        adjustTarget:
          layer?.kind === 'adjustment'
            ? 'layer'
            : layer?.kind === 'overlay'
              ? 'overlay'
              : layer?.kind === 'video'
                ? 'clip'
                : 'global',
        maskTarget:
          layer?.kind === 'overlay'
            ? 'overlay'
            : layer?.kind === 'adjustment'
              ? 'layer'
              : layer?.kind === 'video'
                ? 'clip'
                : 'global',
        activeDrawer:
          layer === null
            ? null
            : layer.kind === 'audio' && state.activeDrawer !== 'audio'
              ? null
              : layer.kind === 'text' && state.activeDrawer !== 'text'
                ? null
                : layer.kind === 'overlay' &&
                    state.activeDrawer !== 'overlay' &&
                    state.activeDrawer !== 'mask' &&
                    state.activeDrawer !== 'adjust' &&
                    state.activeDrawer !== 'color-match'
                  ? 'overlay'
                  : state.activeDrawer,
      })),

    setMultiSelectMode: (enabled) =>
      set((state) => {
        if (!enabled) {
          return {
            multiSelectMode: false,
            multiSelectedLayers: [],
          };
        }
        return {
          multiSelectMode: true,
          multiSelectedLayers: state.multiSelectedLayers,
          activeDrawer: null,
          showMaskOverlay: false,
        };
      }),

    toggleMultiSelectItem: (item) =>
      set((state) => {
        let base = [...state.multiSelectedLayers];
        if (
          !state.multiSelectMode &&
          base.length === 0 &&
          state.selectedLayer &&
          (state.selectedLayer.kind !== item.kind || state.selectedLayer.id !== item.id)
        ) {
          base.push(state.selectedLayer);
        }
        const existsIdx = base.findIndex((x) => x.kind === item.kind && x.id === item.id);
        if (existsIdx !== -1) {
          base.splice(existsIdx, 1);
        } else {
          base.push(item);
        }
        const last = base[base.length - 1] ?? null;
        return {
          multiSelectMode: true,
          multiSelectedLayers: base,
          selectedLayer: last,
          selectedClipId: last?.kind === 'video' ? last.id : null,
          activeDrawer: null,
          showMaskOverlay: false,
        };
      }),

    clearMultiSelection: () =>
      set({
        multiSelectMode: false,
        multiSelectedLayers: [],
        selectedClipId: null,
        selectedLayer: null,
        adjustTarget: 'global',
        maskTarget: 'global',
      }),

    selectAllTimelineClips: () =>
      set((state) => {
        const project = getActiveProject(state);
        if (!project) return {};
        const freeInProj: SelectedLayerItem[] = [
          ...(project.overlayClips || []).map((o) => ({ kind: 'overlay' as const, id: o.id })),
          ...(project.adjustmentClips || []).map((a) => ({ kind: 'adjustment' as const, id: a.id })),
          ...(project.audioClips || []).map((a) => ({ kind: 'audio' as const, id: a.id })),
          ...(project.textClips || []).map((t) => ({ kind: 'text' as const, id: t.id })),
        ];
        const hasVideoSel = state.multiSelectedLayers.some((x) => x.kind === 'video');
        const hasFreeSel = state.multiSelectedLayers.some((x) => x.kind !== 'video');

        if (!hasVideoSel && hasFreeSel && freeInProj.length > 0) {
          const next =
            state.multiSelectedLayers.length >= freeInProj.length ? [] : freeInProj;
          const last = next[next.length - 1] ?? null;
          return {
            multiSelectMode: true,
            multiSelectedLayers: next,
            selectedLayer: last,
            selectedClipId: null,
          };
        }

        const allVideos: SelectedLayerItem[] = project.clips.map((c) => ({
          kind: 'video' as const,
          id: c.id,
        }));
        const allSelectedNow =
          allVideos.length > 0 &&
          allVideos.every((v) =>
            state.multiSelectedLayers.some((s) => s.kind === 'video' && s.id === v.id),
          );
        const next = allSelectedNow ? [] : allVideos;
        const last = next[next.length - 1] ?? null;
        return {
          multiSelectMode: true,
          multiSelectedLayers: next,
          selectedLayer: last,
          selectedClipId: last?.kind === 'video' ? last.id : null,
        };
      }),

    reorderSelectedClipBlock: (targetSlotIndex) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const videoIds = state.multiSelectedLayers
        .filter((x) => x.kind === 'video')
        .map((x) => x.id);
      if (videoIds.length === 0) return;

      const res = reorderVideoClipBlock(project.clips, videoIds, targetSlotIndex);
      if (!res.moved) return;

      let updated: Project = { ...project, clips: res.clips };
      const freeItems = state.multiSelectedLayers.filter((x) => x.kind !== 'video');
      if (freeItems.length > 0 && Math.abs(res.deltaStartSec) > 0.001) {
        const bounds = computeFreeLayerBlockBounds(project, freeItems);
        if (bounds) {
          updated = shiftFreeLayersByDelta(
            updated,
            bounds.freeItems,
            bounds.initStarts,
            res.deltaStartSec,
          ).project;
        }
      }

      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast(
        videoIds.length > 1 ? `Bloco de ${videoIds.length} clipes movido` : 'Ordem dos clipes atualizada',
      );
    },

    shiftSelectedClipBlock: (direction) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const videoIds = state.multiSelectedLayers
        .filter((x) => x.kind === 'video')
        .map((x) => x.id);
      if (videoIds.length === 0) return;

      const res = shiftVideoClipBlockByStep(project.clips, videoIds, direction);
      if (!res.moved) {
        state.showToast(direction < 0 ? 'Bloco já está no início' : 'Bloco já está no final');
        return;
      }

      let updated: Project = { ...project, clips: res.clips };
      const freeItems = state.multiSelectedLayers.filter((x) => x.kind !== 'video');
      if (freeItems.length > 0 && Math.abs(res.deltaStartSec) > 0.001) {
        const bounds = computeFreeLayerBlockBounds(project, freeItems);
        if (bounds) {
          updated = shiftFreeLayersByDelta(
            updated,
            bounds.freeItems,
            bounds.initStarts,
            res.deltaStartSec,
          ).project;
        }
      }

      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast(`Bloco de ${videoIds.length} clipes movido`);
    },

    moveFreeLayerBlockAbsolute: (items, initStarts, rawDeltaSec, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || items.length === 0) return;
      const { project: updated } = shiftFreeLayersByDelta(project, items, initStarts, rawDeltaSec);
      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    nudgeSelectedFreeBlock: (deltaSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const bounds = computeFreeLayerBlockBounds(project, state.multiSelectedLayers);
      if (!bounds) return;
      const { project: updated } = shiftFreeLayersByDelta(
        project,
        bounds.freeItems,
        bounds.initStarts,
        deltaSec,
      );
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
    },

    alignSelectedFreeBlockToTime: (timeSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const bounds = computeFreeLayerBlockBounds(project, state.multiSelectedLayers);
      if (!bounds) return;
      const delta = Math.max(0, timeSec) - bounds.minStart;
      const { project: updated } = shiftFreeLayersByDelta(
        project,
        bounds.freeItems,
        bounds.initStarts,
        delta,
      );
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast(`Bloco alinhado em ${Math.max(0, timeSec).toFixed(2)}s`);
    },

    deleteMultiSelectedLayers: () => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || state.multiSelectedLayers.length === 0) return null;

      const videoIds = new Set(
        state.multiSelectedLayers.filter((x) => x.kind === 'video').map((x) => x.id),
      );
      const ovIds = new Set(
        state.multiSelectedLayers.filter((x) => x.kind === 'overlay').map((x) => x.id),
      );
      const adjIds = new Set(
        state.multiSelectedLayers.filter((x) => x.kind === 'adjustment').map((x) => x.id),
      );
      const audIds = new Set(
        state.multiSelectedLayers.filter((x) => x.kind === 'audio').map((x) => x.id),
      );
      const txtIds = new Set(
        state.multiSelectedLayers.filter((x) => x.kind === 'text').map((x) => x.id),
      );

      let junctionTime = 0;
      let nextClips = project.clips;
      if (videoIds.size > 0) {
        const firstDeleted = project.clips.find((c) => videoIds.has(c.id));
        const deletedStart = firstDeleted ? firstDeleted.timelineStart : 0;
        nextClips = recomputeTimelineStarts(project.clips.filter((c) => !videoIds.has(c.id))).map(
          (c, i, arr) =>
            i === arr.length - 1 && c.transitionOut ? { ...c, transitionOut: undefined } : c,
        );
        const total = nextClips.reduce((acc, c) => acc + getClipDuration(c), 0);
        junctionTime = Math.max(0, Math.min(total, deletedStart));
      }

      const updated: Project = {
        ...project,
        clips: nextClips,
        overlayClips: (project.overlayClips || []).filter((o) => !ovIds.has(o.id)),
        adjustmentClips: (project.adjustmentClips || []).filter((a) => !adjIds.has(a.id)),
        audioClips: (project.audioClips || []).filter((a) => !audIds.has(a.id)),
        textClips: (project.textClips || []).filter((t) => !txtIds.has(t.id)),
      };

      const count = state.multiSelectedLayers.length;
      set({
        ...replaceActiveProject(state, updated, project),
        selectedClipId: null,
        selectedLayer: null,
        multiSelectMode: false,
        multiSelectedLayers: [],
        activeDrawer: null,
        adjustTarget: 'global',
        maskTarget: 'global',
      });
      scheduleAutoSave(updated, set);
      state.showToast(`${count} item(ns) removidos`);
      return { updatedProject: updated, junctionTime };
    },

    setActiveDrawer: (drawer, target) =>
      set((state) => {
        const inferredTarget: 'clip' | 'global' | 'layer' | 'overlay' =
          target ??
          (state.selectedLayer?.kind === 'overlay'
            ? 'overlay'
            : state.selectedLayer?.kind === 'adjustment'
              ? 'layer'
              : state.selectedClipId
                ? 'clip'
                : 'global');
        const inferredMaskTarget: 'clip' | 'layer' | 'global' | 'overlay' =
          target ??
          (state.selectedLayer?.kind === 'overlay'
            ? 'overlay'
            : state.selectedLayer?.kind === 'adjustment'
              ? 'layer'
              : state.selectedClipId
                ? 'clip'
                : 'global');
        return {
          activeDrawer: drawer,
          adjustTarget: inferredTarget,
          maskTarget: drawer === 'mask' ? inferredMaskTarget : state.maskTarget,
          showMaskOverlay: drawer === 'mask' ? state.showMaskOverlay : false,
          keyframeViewMode: drawer === 'keyframes' ? 'frame' : state.keyframeViewMode,
        };
      }),

    setActiveAdjustTool: (tool) => set({ activeAdjustTool: tool }),
    setAdjustTarget: (target) => set({ adjustTarget: target }),
    setMaskTarget: (target) => set({ maskTarget: target }),
    setShowMaskOverlay: (show) => set({ showMaskOverlay: show }),
    setKeyframeViewMode: (mode) => set({ keyframeViewMode: mode }),
    setCopiedKeyframePose: (pose) => set({ copiedKeyframePose: pose }),
    setPxPerSec: (pxPerSec) => set({ pxPerSec: clampTimelinePxPerSec(pxPerSec) }),

    splitAtTime: (playheadSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return { split: false };

      let targetId = state.selectedClipId;
      if (!targetId) {
        const under = project.clips.find(
          (c) =>
            playheadSec >= c.timelineStart &&
            playheadSec <= c.timelineStart + getClipDuration(c),
        );
        targetId = under?.id ?? null;
      }
      if (!targetId) return { split: false };

      const res = splitClipAtPlayhead(project.clips, targetId, playheadSec, () => makeId('clip'));
      if (!res) {
        state.showToast('Posicione a agulha longe das extremidades do clipe');
        return { split: false };
      }

      const updated: Project = { ...project, clips: res.clips };
      const patch = replaceActiveProject(state, updated, project);
      set({
        ...patch,
        selectedClipId: res.rightClipId,
        selectedLayer: { kind: 'video', id: res.rightClipId },
      });
      scheduleAutoSave(updated, set);
      return { split: true, newClipId: res.rightClipId };
    },

    trimClip: (clipId, edge, deltaSec, commitHistory = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const nextClips = trimClipEdge(project.clips, clipId, edge, deltaSec);
      const updated: Project = { ...project, clips: nextClips };
      const patch = replaceActiveProject(state, updated, commitHistory ? project : undefined);
      set(patch);
      scheduleAutoSave(updated, set);
    },

    trimClipAbsolute: (clipId, edge, initialTrimStart, initialTrimEnd, totalDeltaSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const nextClips = trimClipFromSnapshot(
        project.clips,
        clipId,
        edge,
        initialTrimStart,
        initialTrimEnd,
        totalDeltaSec,
      );
      const updated: Project = { ...project, clips: nextClips };
      set(replaceActiveProject(state, updated));
      scheduleAutoSave(updated, set);
    },

    commitHistorySnapshot: (beforeProject) => {
      const state = get();
      const current = getActiveProject(state);
      const snap = beforeProject ?? current;
      if (!snap) return;
      set({
        undoStack: [...state.undoStack.slice(-39), structuredClone(snap)],
        redoStack: [],
      });
    },

    deleteSelectedClip: () => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || !state.selectedClipId) return null;
      const res = deleteClipWithJunction(project.clips, state.selectedClipId);
      if (!res) return null;
      const updated: Project = { ...project, clips: res.clips };
      const patch = replaceActiveProject(state, updated, project);
      set({
        ...patch,
        selectedClipId: null,
        selectedLayer: null,
        activeDrawer: null,
      });
      scheduleAutoSave(updated, set);
      return { updatedProject: updated, junctionTime: res.junctionTime };
    },

    duplicateSelectedClip: () => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || !state.selectedClipId) return;
      const idx = project.clips.findIndex((c) => c.id === state.selectedClipId);
      if (idx === -1) return;
      const orig = project.clips[idx];
      const copy: TimelineClip = {
        ...structuredClone(orig),
        id: makeId('clip'),
      };
      const next = [...project.clips];
      next.splice(idx + 1, 0, copy);
      const updated: Project = { ...project, clips: recomputeTimelineStarts(next) };
      const patch = replaceActiveProject(state, updated, project);
      set({
        ...patch,
        selectedClipId: copy.id,
        selectedLayer: { kind: 'video', id: copy.id },
      });
      scheduleAutoSave(updated, set);
      state.showToast('Clipe duplicado');
    },

    copySelectedLayer: () => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return false;

      const sel = state.selectedLayer;
      let item: ClipboardLayerItem | null = null;
      let toastLabel = '';

      if (sel?.kind === 'adjustment') {
        const found = (project.adjustmentClips || []).find((a) => a.id === sel.id);
        if (found) {
          item = { kind: 'adjustment', clip: structuredClone(found) };
          toastLabel = 'Efeito/Ajuste copiado';
        }
      } else if (sel?.kind === 'text') {
        const found = (project.textClips || []).find((t) => t.id === sel.id);
        if (found) {
          item = { kind: 'text', clip: structuredClone(found) };
          toastLabel = 'Legenda copiada';
        }
      } else if (sel?.kind === 'overlay') {
        const found = (project.overlayClips || []).find((o) => o.id === sel.id);
        if (found) {
          item = { kind: 'overlay', clip: structuredClone(found) };
          toastLabel = 'Sobreposição copiada';
        }
      } else if (sel?.kind === 'audio') {
        const found = (project.audioClips || []).find((a) => a.id === sel.id);
        if (found) {
          item = { kind: 'audio', clip: structuredClone(found) };
          toastLabel = 'Áudio copiado';
        }
      } else if (sel?.kind === 'video' || state.selectedClipId) {
        const vidId = sel?.kind === 'video' ? sel.id : state.selectedClipId;
        const found = project.clips.find((c) => c.id === vidId);
        if (found) {
          item = { kind: 'video', clip: structuredClone(found) };
          toastLabel = 'Clipe copiado';
        }
      }

      if (!item) return false;
      set({ clipboardLayer: item });
      state.showToast(toastLabel);
      return true;
    },

    pasteClipboardAt: (timeSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || !state.clipboardLayer) return null;

      const item = state.clipboardLayer;
      const prefixMap: Record<ClipboardLayerItem['kind'], string> = {
        video: 'clip',
        adjustment: 'adj',
        text: 'txt',
        overlay: 'ov',
        audio: 'aud',
      };
      const { updatedProject, pastedLayer } = pasteClipboardItemIntoProject(
        project,
        item,
        timeSec,
        makeId(prefixMap[item.kind]),
      );

      set({
        ...replaceActiveProject(state, updatedProject, project),
        selectedLayer: pastedLayer,
        selectedClipId: pastedLayer?.kind === 'video' ? pastedLayer.id : null,
      });
      scheduleAutoSave(updatedProject, set);

      const pastedLabelMap: Record<ClipboardLayerItem['kind'], string> = {
        video: 'Clipe colado',
        adjustment: 'Efeito/Ajuste colado na linha',
        text: 'Legenda colada na linha',
        overlay: 'Sobreposição colada na linha',
        audio: 'Áudio colado na linha',
      };
      state.showToast(pastedLabelMap[item.kind]);
      return pastedLayer;
    },

    toggleClipMirror: (clipId) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        clips: project.clips.map((c) =>
          c.id === clipId ? { ...c, mirrorH: !c.mirrorH } : c,
        ),
      };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
    },

    toggleClipMirrorV: (clipId) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        clips: project.clips.map((c) =>
          c.id === clipId ? { ...c, mirrorV: !c.mirrorV } : c,
        ),
      };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
    },

    rotateClip: (clipId) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        clips: project.clips.map((c) =>
          c.id === clipId
            ? { ...c, rotation: (((c.rotation + 90) % 360) as 0 | 90 | 180 | 270) }
            : c,
        ),
      };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
    },

    toggleClipScaleMode: (clipId) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        clips: project.clips.map((c) =>
          c.id === clipId
            ? { ...c, scaleMode: c.scaleMode === 'fit' ? 'fill' : 'fit' }
            : c,
        ),
      };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
    },

    updateClipCrop: (clipId, cropPatch, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        clips: project.clips.map((c) => {
          if (c.id !== clipId) return c;
          const prev = c.crop || createDefaultCrop();
          const next: ClipCrop = {
            ...prev,
            ...cropPatch,
          };
          // Prevent overlapping opposite crop edges
          next.left = Math.max(0, Math.min(0.45, next.left));
          next.right = Math.max(0, Math.min(0.45, next.right));
          next.top = Math.max(0, Math.min(0.45, next.top));
          next.bottom = Math.max(0, Math.min(0.45, next.bottom));
          next.fineRotationDeg = Math.max(-45, Math.min(45, next.fineRotationDeg));
          return { ...c, crop: next };
        }),
      };
      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    upsertClipKeyframe: (clipId, kf, commit = true) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        clips: project.clips.map((c) => {
          if (c.id !== clipId) return c;
          const dur = getClipDuration(c);
          const clampedTime = Math.max(0, Math.min(dur, Number(kf.time.toFixed(2))));
          const list = [...(c.keyframes || [])];
          const existingIdx = kf.id
            ? list.findIndex((x) => x.id === kf.id)
            : list.findIndex((x) => Math.abs(x.time - clampedTime) < 0.06);

          const z = Math.max(1, Math.min(MAX_KEYFRAME_ZOOM, Number(kf.zoom.toFixed(3))));
          const nextItem: TransformKeyframe = {
            id: existingIdx !== -1 ? list[existingIdx].id : kf.id || makeId('kf'),
            time: clampedTime,
            zoom: z,
            panX: Math.max(-MAX_KEYFRAME_ZOOM, Math.min(MAX_KEYFRAME_ZOOM, Number(kf.panX.toFixed(4)))),
            panY: Math.max(-MAX_KEYFRAME_ZOOM, Math.min(MAX_KEYFRAME_ZOOM, Number(kf.panY.toFixed(4)))),
            rotationDeg: Math.max(-180, Math.min(180, Math.round(kf.rotationDeg || 0))),
            easing: kf.easing || 'ease-in-out',
          };

          if (existingIdx !== -1) {
            list[existingIdx] = nextItem;
          } else {
            list.push(nextItem);
          }
          list.sort((a, b) => a.time - b.time);
          return { ...c, keyframes: list };
        }),
      };
      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    deleteClipKeyframe: (clipId, kfId) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        clips: project.clips.map((c) =>
          c.id === clipId
            ? { ...c, keyframes: (c.keyframes || []).filter((k) => k.id !== kfId) }
            : c,
        ),
      };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
    },

    setClipSpeed: (clipId, speed, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const clamped = Math.max(0.25, Math.min(4, Number(speed.toFixed(2))));
      const nextClips = recomputeTimelineStarts(
        project.clips.map((c) =>
          c.id === clipId
            ? {
                ...c,
                speed: clamped,
                speedRamp: { ...(c.speedRamp || createDefaultSpeedRamp()), enabled: false },
              }
            : c,
        ),
      );
      const updated: Project = { ...project, clips: nextClips };
      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    updateClipSpeedRamp: (clipId, rampPatch, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const nextClips = recomputeTimelineStarts(
        project.clips.map((c) =>
          c.id === clipId
            ? {
                ...c,
                speedRamp: { ...(c.speedRamp || createDefaultSpeedRamp()), ...rampPatch },
              }
            : c,
        ),
      );
      const updated: Project = { ...project, clips: nextClips };
      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    setClipFrameInterpolation: (clipId, mode) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        clips: project.clips.map((c) =>
          c.id === clipId ? { ...c, frameInterpolation: mode } : c,
        ),
      };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast(
        mode === 'optical-flow'
          ? 'Fluxo óptico ativado no clipe'
          : mode === 'blend'
            ? 'Mesclar quadros ativado no clipe'
            : 'Fluidez desativada no clipe',
      );
    },

    applyFrameInterpolationToAllClips: (mode) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || project.clips.length === 0) return;
      const updated: Project = {
        ...project,
        clips: project.clips.map((c) => ({ ...c, frameInterpolation: mode })),
      };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast(
        mode === 'optical-flow'
          ? 'Fluxo óptico aplicado a todos os clipes'
          : mode === 'blend'
            ? 'Mesclagem aplicada a todos os clipes'
            : 'Fluidez desativada em todos os clipes',
      );
    },

    toggleClipReversed: (clipId) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      let nextState = false;
      const updated: Project = {
        ...project,
        clips: project.clips.map((c) => {
          if (c.id !== clipId) return c;
          nextState = !c.reversed;
          return { ...c, reversed: nextState };
        }),
      };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast(nextState ? 'Vídeo revertido (trás para frente)' : 'Direção normal restaurada');
    },

    insertFreezeFrameAt: async (playheadSec, captured) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return null;

      const asset = await importImageFast('Quadro Congelado', captured.blob, {
        width: captured.width,
        height: captured.height,
      });

      const freshState = get();
      const freshProject = getActiveProject(freshState);
      if (!freshProject) return null;

      const freezeClip: TimelineClip = {
        ...buildClipFromAsset(asset),
        name: 'Congelar',
        sourceDuration: 30,
        trimStart: 0,
        trimEnd: 3.0,
        isFreezeFrame: true,
        muted: true,
      };

      const found = findClipAtTime(freshProject.clips, playheadSec);
      let nextClips: TimelineClip[];
      if (found) {
        const dur = getClipDuration(found.clip);
        // Copy color/crop/mask look of the clip under playhead
        freezeClip.scaleMode = found.clip.scaleMode;
        freezeClip.crop = { ...(found.clip.crop || createDefaultCrop()) };
        freezeClip.adjustments = cloneAdjustments(found.clip.adjustments);
        freezeClip.mask = { ...(found.clip.mask || createDefaultMask('adjustment')) };

        if (found.localTime >= 0.15 && dur - found.localTime >= 0.15) {
          const splitRes = splitClipAtPlayhead(
            freshProject.clips,
            found.clip.id,
            playheadSec,
            () => makeId('clip'),
          );
          if (splitRes) {
            const leftIdx = splitRes.clips.findIndex((c) => c.id === found.clip.id);
            const arr = [...splitRes.clips];
            arr.splice(leftIdx + 1, 0, freezeClip);
            nextClips = recomputeTimelineStarts(arr);
          } else {
            const arr = [...freshProject.clips];
            arr.splice(found.index + 1, 0, freezeClip);
            nextClips = recomputeTimelineStarts(arr);
          }
        } else if (found.localTime < 0.15) {
          const arr = [...freshProject.clips];
          arr.splice(found.index, 0, freezeClip);
          nextClips = recomputeTimelineStarts(arr);
        } else {
          const arr = [...freshProject.clips];
          arr.splice(found.index + 1, 0, freezeClip);
          nextClips = recomputeTimelineStarts(arr);
        }
      } else {
        nextClips = recomputeTimelineStarts([...freshProject.clips, freezeClip]);
      }

      const updated: Project = {
        ...freshProject,
        clips: nextClips,
        mediaCatalog: mergeMediaCatalog(freshProject.mediaCatalog, [asset]),
      };
      set({
        ...replaceActiveProject(freshState, updated, freshProject),
        mediaMap: { ...freshState.mediaMap, [asset.id]: asset },
        selectedClipId: freezeClip.id,
        selectedLayer: { kind: 'video', id: freezeClip.id },
      });
      scheduleAutoSave(updated, set);
      get().showToast('Quadro congelado inserido (3,0s)');
      return { freezeClipId: freezeClip.id };
    },

    reorderClips: (fromIndex, toIndex) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || fromIndex === toIndex) return;
      const nextClips = reorderVideoClips(project.clips, fromIndex, toIndex);
      if (nextClips === project.clips) return;
      const updated: Project = { ...project, clips: nextClips };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast('Ordem dos clipes atualizada');
    },

    openTransitionForClip: (clipId) =>
      set({
        activeTransitionClipId: clipId,
        activeDrawer: 'transition',
        showMaskOverlay: false,
      }),

    setClipTransition: (clipId, transition, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const clean = !transition || transition.type === 'none' ? undefined : transition;
      const updated: Project = {
        ...project,
        clips: project.clips.map((c) => (c.id === clipId ? { ...c, transitionOut: clean } : c)),
      };
      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    applyTransitionToAllCuts: (transition) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || project.clips.length < 2) return;
      const clean = !transition || transition.type === 'none' ? undefined : transition;
      const updated: Project = {
        ...project,
        clips: project.clips.map((c, idx) =>
          idx < project.clips.length - 1 ? { ...c, transitionOut: clean ? { ...clean } : undefined } : c,
        ),
      };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast(clean ? 'Transição aplicada a todos os cortes' : 'Transições removidas');
    },

    updateActiveMask: (maskPatch, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;

      const clampMask = (prev: MaskConfig): MaskConfig => {
        const next: MaskConfig = { ...prev, ...maskPatch };
        next.x = Math.max(0, Math.min(1, next.x));
        next.y = Math.max(0, Math.min(1, next.y));
        next.width = Math.max(0.05, Math.min(1, next.width));
        next.height = Math.max(0.05, Math.min(1, next.height));
        next.angleDeg = Math.max(-180, Math.min(180, next.angleDeg));
        next.feather = Math.max(0, Math.min(100, next.feather));
        return next;
      };

      let updated: Project;
      if (state.maskTarget === 'overlay' && state.selectedLayer?.kind === 'overlay') {
        const ovId = state.selectedLayer.id;
        updated = {
          ...project,
          overlayClips: (project.overlayClips || []).map((ov) =>
            ov.id === ovId
              ? { ...ov, mask: clampMask(ov.mask || createDefaultMask('cutout')) }
              : ov,
          ),
        };
      } else if (state.maskTarget === 'layer' && state.selectedLayer?.kind === 'adjustment') {
        const lId = state.selectedLayer.id;
        updated = {
          ...project,
          adjustmentClips: (project.adjustmentClips || []).map((l) =>
            l.id === lId
              ? { ...l, mask: clampMask(l.mask || createDefaultMask('adjustment')) }
              : l,
          ),
        };
      } else if (state.maskTarget === 'clip' && state.selectedClipId) {
        const cId = state.selectedClipId;
        updated = {
          ...project,
          clips: project.clips.map((c) =>
            c.id === cId
              ? { ...c, mask: clampMask(c.mask || createDefaultMask('adjustment')) }
              : c,
          ),
        };
      } else {
        updated = {
          ...project,
          globalMask: clampMask(project.globalMask || createDefaultMask('adjustment')),
        };
      }

      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    resetActiveMask: () => {
      const state = get();
      const defMode = state.maskTarget === 'overlay' ? 'cutout' : 'adjustment';
      get().updateActiveMask(createDefaultMask(defMode), true);
      state.showToast('Máscara redefinida');
    },

    updateCanvasBackground: (bgPatch, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        canvasBackground: {
          ...(project.canvasBackground || createDefaultCanvasBackground()),
          ...bgPatch,
        },
      };
      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    uploadCanvasBackgroundImage: async (file) => {
      const asset = await importImageFast(file.name.replace(/\.[^.]+$/, ''), file, undefined, {
        fileName: file.name,
        lastModified: file.lastModified,
      });
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        canvasBackground: {
          ...(project.canvasBackground || createDefaultCanvasBackground()),
          mode: 'image',
          imageMediaId: asset.id,
        },
        mediaCatalog: mergeMediaCatalog(project.mediaCatalog, [asset]),
      };
      set({
        ...replaceActiveProject(state, updated, project),
        mediaMap: { ...state.mediaMap, [asset.id]: asset },
      });
      scheduleAutoSave(updated, set);
      get().showToast('Imagem de fundo aplicada');
    },

    // ---- Overlay / Picture-in-Picture Layer Clips ----
    addOverlayFilesToActiveProject: async (files, startTimeSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || files.length === 0) return;

      const assets: MediaAsset[] = [];
      for (const f of files) {
        const baseName = f.name.replace(/\.[^.]+$/, '');
        const opts: ImportMetaOpts = { fileName: f.name, lastModified: f.lastModified };
        if (f.type.startsWith('image/')) {
          assets.push(await importImageFast(baseName, f, undefined, opts));
        } else {
          assets.push(await importVideoFast(baseName, f, handleBackgroundThumbs, undefined, opts));
        }
      }

      const freshState = get();
      const freshProject = getActiveProject(freshState);
      if (!freshProject) return;

      const newMediaMap = { ...freshState.mediaMap };
      for (const a of assets) newMediaMap[a.id] = a;

      let cursor = Math.max(0, startTimeSec);
      const newOverlays: OverlayClip[] = assets.map((asset) => {
        const isImg = asset.kind === 'image';
        const dur = isImg ? 3.5 : Math.max(0.5, asset.duration);
        const ov: OverlayClip = {
          id: makeId('ov'),
          mediaId: asset.id,
          kind: isImg ? 'image' : 'video',
          name: asset.name,
          sourceDuration: isImg ? 30 : asset.duration,
          trimStart: 0,
          trimEnd: dur,
          timelineStart: Number(cursor.toFixed(3)),
          x: 0.5,
          y: 0.5,
          scale: 0.48,
          rotationDeg: 0,
          opacity: 1,
          blendMode: 'normal',
          mask: createDefaultMask('cutout'),
          volume: 0.8,
          muted: isImg,
        };
        cursor += Math.min(dur, 1.5);
        return ov;
      });

      const updated: Project = {
        ...freshProject,
        overlayClips: [...(freshProject.overlayClips || []), ...newOverlays],
        mediaCatalog: mergeMediaCatalog(freshProject.mediaCatalog, assets),
      };
      const first = newOverlays[0];
      set({
        ...replaceActiveProject(freshState, updated, freshProject),
        mediaMap: newMediaMap,
        selectedClipId: null,
        selectedLayer: first ? { kind: 'overlay', id: first.id } : null,
        maskTarget: 'overlay',
        activeDrawer: 'overlay',
      });
      scheduleAutoSave(updated, set);
      get().showToast(`Sobreposição "${first.name}" adicionada`);
    },

    addProjectMediaAsOverlay: (mediaId, startTimeSec, fullScreen = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const asset = state.mediaMap[mediaId];
      if (!asset || asset.kind === 'audio') return;

      const isImg = asset.kind === 'image';
      const dur = isImg ? 3.5 : Math.max(0.5, asset.duration);
      const ov: OverlayClip = {
        id: makeId('ov'),
        mediaId: asset.id,
        kind: isImg ? 'image' : 'video',
        name: asset.name,
        sourceDuration: isImg ? 30 : asset.duration,
        trimStart: 0,
        trimEnd: dur,
        timelineStart: Math.max(0, Number(startTimeSec.toFixed(3))),
        x: 0.5,
        y: 0.5,
        scale: fullScreen ? 1.0 : 0.48,
        rotationDeg: 0,
        opacity: 1,
        blendMode: 'normal',
        mask: createDefaultMask('cutout'),
        volume: 0.8,
        muted: isImg,
      };
      const updated: Project = {
        ...project,
        overlayClips: [...(project.overlayClips || []), ov],
      };
      set({
        ...replaceActiveProject(state, updated, project),
        selectedClipId: null,
        selectedLayer: { kind: 'overlay', id: ov.id },
        adjustTarget: 'overlay',
        maskTarget: 'overlay',
        activeDrawer: 'overlay',
      });
      scheduleAutoSave(updated, set);
      state.showToast(`Camada de vídeo "${ov.name}" adicionada`);
    },

    moveClipToOverlayLayer: (clipId) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const clip = project.clips.find((c) => c.id === clipId);
      if (!clip || clip.isFreezeFrame) return;

      const ov: OverlayClip = {
        id: makeId('ov'),
        mediaId: clip.mediaId,
        kind: 'video',
        name: clip.name,
        sourceDuration: clip.sourceDuration,
        trimStart: clip.trimStart,
        trimEnd: clip.trimEnd,
        timelineStart: Number(clip.timelineStart.toFixed(3)),
        x: 0.5,
        y: 0.5,
        scale: 1.0,
        rotationDeg: 0,
        opacity: 1,
        blendMode: 'normal',
        mask: createDefaultMask('cutout'),
        adjustments: cloneAdjustments(clip.adjustments),
        volume: clip.volume,
        muted: clip.muted,
      };

      const canRemoveFromMain = project.clips.length > 1;
      const nextClips = canRemoveFromMain
        ? recomputeTimelineStarts(project.clips.filter((c) => c.id !== clipId)).map((c, i, arr) =>
            i === arr.length - 1 && c.transitionOut ? { ...c, transitionOut: undefined } : c,
          )
        : project.clips;

      const updated: Project = {
        ...project,
        clips: nextClips,
        overlayClips: [...(project.overlayClips || []), ov],
      };
      set({
        ...replaceActiveProject(state, updated, project),
        selectedClipId: null,
        selectedLayer: { kind: 'overlay', id: ov.id },
        adjustTarget: 'overlay',
        maskTarget: 'overlay',
        activeDrawer: 'overlay',
      });
      scheduleAutoSave(updated, set);
      state.showToast(
        canRemoveFromMain
          ? `"${clip.name}" movido para Camada 2`
          : `"${clip.name}" adicionado na Camada 2`,
      );
    },

    promoteOverlayToMainTrack: (overlayId) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const ov = (project.overlayClips || []).find((o) => o.id === overlayId);
      if (!ov || ov.kind !== 'video') return;

      const lastClip = project.clips[project.clips.length - 1];
      const nextStart = lastClip ? lastClip.timelineStart + getClipDuration(lastClip) : 0;
      const newMainClip = normalizeClip({
        id: makeId('clip'),
        mediaId: ov.mediaId,
        name: ov.name,
        sourceDuration: ov.sourceDuration,
        trimStart: ov.trimStart,
        trimEnd: ov.trimEnd,
        timelineStart: nextStart,
        volume: ov.volume,
        muted: ov.muted,
        adjustments: ov.adjustments
          ? cloneAdjustments(ov.adjustments)
          : createDefaultAdjustments(),
      });

      const updated: Project = {
        ...project,
        clips: recomputeTimelineStarts([...project.clips, newMainClip]),
        overlayClips: (project.overlayClips || []).filter((o) => o.id !== overlayId),
      };
      set({
        ...replaceActiveProject(state, updated, project),
        selectedClipId: newMainClip.id,
        selectedLayer: { kind: 'video', id: newMainClip.id },
        adjustTarget: 'clip',
        maskTarget: 'clip',
        activeDrawer: null,
      });
      scheduleAutoSave(updated, set);
      state.showToast(`"${ov.name}" movido para a faixa principal`);
    },

    splitSelectedOverlayAtTime: (playheadSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || state.selectedLayer?.kind !== 'overlay') return;
      const res = splitOverlayClipAtTime(
        project.overlayClips || [],
        state.selectedLayer.id,
        playheadSec,
        () => makeId('ov'),
      );
      if (!res) {
        state.showToast('Posicione a agulha dentro da camada de vídeo para dividir');
        return;
      }
      const updated: Project = { ...project, overlayClips: res.clips };
      set({
        ...replaceActiveProject(state, updated, project),
        selectedLayer: { kind: 'overlay', id: res.rightId },
      });
      scheduleAutoSave(updated, set);
    },

    updateOverlayClip: (id, patchItem, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        overlayClips: (project.overlayClips || []).map((ov) =>
          ov.id === id ? { ...ov, ...patchItem } : ov,
        ),
      };
      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    trimOverlayClipAbsolute: (
      id,
      edge,
      initialStart,
      initialTrimStart,
      initialTrimEnd,
      totalDeltaSec,
    ) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        overlayClips: (project.overlayClips || []).map((ov) =>
          ov.id === id
            ? trimOverlayClipFromSnapshot(
                ov,
                edge,
                initialStart,
                initialTrimStart,
                initialTrimEnd,
                totalDeltaSec,
              )
            : ov,
        ),
      };
      set(replaceActiveProject(state, updated));
      scheduleAutoSave(updated, set);
    },

    moveOverlayClipAbsolute: (id, initialStart, totalDeltaSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const nextStart = Math.max(0, Number((initialStart + totalDeltaSec).toFixed(3)));
      const updated: Project = {
        ...project,
        overlayClips: (project.overlayClips || []).map((ov) =>
          ov.id === id ? { ...ov, timelineStart: nextStart } : ov,
        ),
      };
      set(replaceActiveProject(state, updated));
      scheduleAutoSave(updated, set);
    },

    deleteOverlayClip: (id) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        overlayClips: (project.overlayClips || []).filter((ov) => ov.id !== id),
      };
      set({
        ...replaceActiveProject(state, updated, project),
        selectedLayer: state.selectedLayer?.id === id ? null : state.selectedLayer,
        activeDrawer: state.selectedLayer?.id === id ? null : state.activeDrawer,
      });
      scheduleAutoSave(updated, set);
    },

    setClipVolume: (clipId, volume, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const clamped = Math.max(0, Math.min(2, Number(volume.toFixed(2))));
      const updated: Project = {
        ...project,
        clips: project.clips.map((c) =>
          c.id === clipId ? { ...c, volume: clamped, muted: clamped === 0 } : c,
        ),
      };
      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    toggleGlobalMuted: () => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = { ...project, globalMuted: !project.globalMuted };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
    },

    setAspectRatio: (ratio) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = { ...project, aspectRatio: ratio };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
    },

    setExportSettings: (patchSettings) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        exportSettings: { ...project.exportSettings, ...patchSettings },
      };
      set(replaceActiveProject(state, updated));
      scheduleAutoSave(updated, set);
    },

    // ---- Adjustment / Effect Layer Clips ----
    addAdjustmentLayerAt: (timeSec, effectPreset = 'none', openAdjust = true) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const total = Math.max(3, getTotalProjectDuration(project));
      const start = Math.max(0, Math.min(Math.max(0, total - 0.5), Number(timeSec.toFixed(2))));
      const duration = Number(Math.min(3.0, Math.max(1.0, total - start)).toFixed(2));
      const newLayer: AdjustmentLayerClip = {
        id: makeId('adj'),
        name: EFFECT_PRESET_LABELS[effectPreset] || 'Efeito',
        timelineStart: start,
        duration,
        adjustments: createDefaultAdjustments(),
        effectPreset,
        mask: createDefaultMask('adjustment'),
        ignoreBakedClips: false,
      };
      const updated: Project = {
        ...project,
        adjustmentClips: [...(project.adjustmentClips || []), newLayer],
      };
      set({
        ...replaceActiveProject(state, updated, project),
        selectedClipId: null,
        selectedLayer: { kind: 'adjustment', id: newLayer.id },
        adjustTarget: 'layer',
        activeDrawer: openAdjust ? 'adjust' : 'effects',
      });
      scheduleAutoSave(updated, set);
    },

    updateAdjustmentClip: (id, patchItem, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        adjustmentClips: (project.adjustmentClips || []).map((a) =>
          a.id === id ? { ...a, ...patchItem } : a,
        ),
      };
      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    trimAdjustmentClipAbsolute: (id, edge, initialStart, initialDuration, totalDeltaSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const { timelineStart, duration } = trimOverlaySpan(
        initialStart,
        initialDuration,
        edge,
        totalDeltaSec,
      );
      const updated: Project = {
        ...project,
        adjustmentClips: (project.adjustmentClips || []).map((a) =>
          a.id === id ? { ...a, timelineStart, duration } : a,
        ),
      };
      set(replaceActiveProject(state, updated));
      scheduleAutoSave(updated, set);
    },

    moveAdjustmentClipAbsolute: (id, initialStart, totalDeltaSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const nextStart = Math.max(0, Number((initialStart + totalDeltaSec).toFixed(3)));
      const updated: Project = {
        ...project,
        adjustmentClips: (project.adjustmentClips || []).map((a) =>
          a.id === id ? { ...a, timelineStart: nextStart } : a,
        ),
      };
      set(replaceActiveProject(state, updated));
      scheduleAutoSave(updated, set);
    },

    setAdjustmentClipSpan: (id, timelineStart, duration, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const safeStart = Math.max(0, Number(timelineStart.toFixed(3)));
      const safeDur = Math.max(0.25, Number(duration.toFixed(3)));
      const updated: Project = {
        ...project,
        adjustmentClips: (project.adjustmentClips || []).map((a) =>
          a.id === id ? { ...a, timelineStart: safeStart, duration: safeDur } : a,
        ),
      };
      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    deleteAdjustmentClip: (id) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        adjustmentClips: (project.adjustmentClips || []).filter((a) => a.id !== id),
      };
      set({
        ...replaceActiveProject(state, updated, project),
        selectedLayer: state.selectedLayer?.id === id ? null : state.selectedLayer,
        activeDrawer: state.selectedLayer?.id === id ? null : state.activeDrawer,
      });
      scheduleAutoSave(updated, set);
    },

    bakeAdjustmentLayerToClips: (layerId) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return { affectedCount: 0, firstClipId: null };

      const res = bakeAdjustmentLayerIntoClips(project, layerId);
      if (!res) {
        const layer = (project.adjustmentClips || []).find((a) => a.id === layerId);
        const rawAffectedCount = layer
          ? findClipsAffectedByAdjustmentLayer(project.clips, layer, 0.02, false).length
          : 0;
        state.showToast(
          layer?.ignoreBakedClips && rawAffectedCount > 0
            ? 'Todos os clipes sob esta camada já têm efeitos incorporados'
            : 'Nenhum clipe sob esta camada de efeito',
        );
        return { affectedCount: 0, firstClipId: null };
      }

      const firstClipId = res.affectedClipIds[0] ?? null;
      const keepClipDrawer =
        state.activeDrawer === 'adjust' ||
        state.activeDrawer === 'filters' ||
        state.activeDrawer === 'mask';
      const nextDrawer = keepClipDrawer && firstClipId ? state.activeDrawer : null;
      const nextMulti = state.multiSelectedLayers.filter(
        (item) => !(item.kind === 'adjustment' && item.id === layerId),
      );

      set({
        ...replaceActiveProject(state, res.updatedProject, project),
        selectedClipId: firstClipId,
        selectedLayer: firstClipId ? { kind: 'video', id: firstClipId } : null,
        adjustTarget: firstClipId ? 'clip' : 'global',
        maskTarget: firstClipId ? 'clip' : 'global',
        activeDrawer: nextDrawer,
        multiSelectedLayers: nextMulti,
      });
      scheduleAutoSave(res.updatedProject, set);
      state.showToast(
        res.affectedClipIds.length === 1
          ? 'Efeito incorporado em 1 clipe'
          : `Efeito incorporado em ${res.affectedClipIds.length} clipes`,
      );
      return { affectedCount: res.affectedClipIds.length, firstClipId };
    },

    removeClipEffectPreset: (clipId, preset) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        clips: project.clips.map((c) =>
          c.id === clipId
            ? { ...c, effectPresets: (c.effectPresets || []).filter((p) => p !== preset) }
            : c,
        ),
      };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast('Efeito removido do clipe');
    },

    toggleAdjustmentLayerIgnoreBaked: (layerId) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      let nextVal = false;
      const updated: Project = {
        ...project,
        adjustmentClips: (project.adjustmentClips || []).map((a) => {
          if (a.id !== layerId) return a;
          nextVal = !a.ignoreBakedClips;
          return { ...a, ignoreBakedClips: nextVal };
        }),
      };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast(
        nextVal
          ? 'Camada ignorará clipes já incorporados'
          : 'Camada voltará a afetar todos os clipes',
      );
    },

    toggleClipBakedEffectsFlag: (clipId) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      let nextVal = false;
      const updated: Project = {
        ...project,
        clips: project.clips.map((c) => {
          if (c.id !== clipId) return c;
          nextVal = !isClipWithBakedEffects(c);
          return { ...c, hasBakedEffects: nextVal };
        }),
      };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast(
        nextVal
          ? 'Clipe marcado com efeitos incorporados'
          : 'Flag de efeito incorporado removida do clipe',
      );
    },

    // ---- Audio Layer Clips ----
    updateAudioClip: (id, patchItem, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        audioClips: (project.audioClips || []).map((a) =>
          a.id === id ? { ...a, ...patchItem } : a,
        ),
      };
      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    trimAudioClipAbsolute: (
      id,
      edge,
      initialStart,
      initialTrimStart,
      initialTrimEnd,
      totalDeltaSec,
    ) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        audioClips: (project.audioClips || []).map((a) =>
          a.id === id
            ? trimAudioClipFromSnapshot(
                a,
                edge,
                initialStart,
                initialTrimStart,
                initialTrimEnd,
                totalDeltaSec,
              )
            : a,
        ),
      };
      set(replaceActiveProject(state, updated));
      scheduleAutoSave(updated, set);
    },

    moveAudioClipAbsolute: (id, initialStart, totalDeltaSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const nextStart = Math.max(0, Number((initialStart + totalDeltaSec).toFixed(3)));
      const updated: Project = {
        ...project,
        audioClips: (project.audioClips || []).map((a) =>
          a.id === id ? { ...a, timelineStart: nextStart } : a,
        ),
      };
      set(replaceActiveProject(state, updated));
      scheduleAutoSave(updated, set);
    },

    splitSelectedAudioAtTime: (playheadSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || state.selectedLayer?.kind !== 'audio') return;
      const res = splitAudioClipAtTime(
        project.audioClips || [],
        state.selectedLayer.id,
        playheadSec,
        () => makeId('aud'),
      );
      if (!res) {
        state.showToast('Posicione a agulha dentro da faixa de áudio para dividir');
        return;
      }
      const updated: Project = { ...project, audioClips: res.clips };
      set({
        ...replaceActiveProject(state, updated, project),
        selectedLayer: { kind: 'audio', id: res.rightId },
      });
      scheduleAutoSave(updated, set);
    },

    deleteAudioClip: (id) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        audioClips: (project.audioClips || []).filter((a) => a.id !== id),
      };
      set({
        ...replaceActiveProject(state, updated, project),
        selectedLayer: state.selectedLayer?.id === id ? null : state.selectedLayer,
        activeDrawer: state.selectedLayer?.id === id ? null : state.activeDrawer,
      });
      scheduleAutoSave(updated, set);
    },

    detectBeatsForAudioClip: async (audioClipId, sensitivity) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const clip = (project.audioClips || []).find((a) => a.id === audioClipId);
      if (!clip) return;
      const asset = state.mediaMap[clip.mediaId];
      if (!asset?.blob) {
        state.showToast('Arquivo de áudio indisponível');
        return;
      }

      set({ isDetectingBeats: true });
      try {
        const res = await detectBeatsFromBlob(asset.blob, sensitivity, asset.duration);
        const freshState = get();
        const freshProject = getActiveProject(freshState);
        if (!freshProject) return;
        const updated: Project = {
          ...freshProject,
          audioClips: (freshProject.audioClips || []).map((a) =>
            a.id === audioClipId ? { ...a, beats: res.beats, bpm: res.bpm } : a,
          ),
        };
        set({
          ...replaceActiveProject(freshState, updated, freshProject),
          isDetectingBeats: false,
        });
        scheduleAutoSave(updated, set);
        get().showToast(
          res.beats.length > 0
            ? `${res.beats.length} batidas detectadas (${res.bpm || '?'} BPM)`
            : 'Nenhuma batida forte detectada',
        );
      } catch {
        set({ isDetectingBeats: false });
        get().showToast('Não foi possível analisar as batidas deste áudio');
      }
    },

    toggleManualBeatAt: (audioClipId, playheadSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const clip = (project.audioClips || []).find((a) => a.id === audioClipId);
      if (!clip) return;
      const dur = getAudioClipDuration(clip);
      const local = playheadSec - clip.timelineStart;
      if (local < 0 || local > dur) {
        state.showToast('Posicione a agulha sobre a faixa de áudio');
        return;
      }
      const sourceTime = Number((clip.trimStart + local).toFixed(3));
      const existing = [...(clip.beats || [])];
      const nearIdx = existing.findIndex((b) => Math.abs(b - sourceTime) < 0.12);
      let added = false;
      if (nearIdx !== -1) {
        existing.splice(nearIdx, 1);
      } else {
        existing.push(sourceTime);
        existing.sort((a, b) => a - b);
        added = true;
      }
      const updated: Project = {
        ...project,
        audioClips: (project.audioClips || []).map((a) =>
          a.id === audioClipId ? { ...a, beats: existing } : a,
        ),
      };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast(added ? 'Batida marcada na agulha' : 'Batida removida');
    },

    clearAudioBeats: (audioClipId) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        audioClips: (project.audioClips || []).map((a) =>
          a.id === audioClipId ? { ...a, beats: [], bpm: undefined } : a,
        ),
      };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast('Batidas limpas');
    },

    splitVideoOnAudioBeats: (audioClipId) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return 0;
      const audio = (project.audioClips || []).find((a) => a.id === audioClipId);
      if (!audio || !audio.beats || audio.beats.length === 0) {
        state.showToast('Detecte ou marque batidas primeiro');
        return 0;
      }

      const timelineTimes = audio.beats
        .filter((b) => b >= audio.trimStart + 0.05 && b <= audio.trimEnd - 0.05)
        .map((b) => audio.timelineStart + (b - audio.trimStart))
        .sort((a, b) => a - b);

      let workingClips = project.clips;
      let cuts = 0;
      for (const t of timelineTimes) {
        const hit = findClipAtTime(workingClips, t);
        if (!hit) continue;
        const res = splitClipAtPlayhead(workingClips, hit.clip.id, t, () => makeId('clip'));
        if (res) {
          workingClips = res.clips;
          cuts++;
        }
      }

      if (cuts === 0) {
        state.showToast('Nenhum corte novo pôde ser feito nas batidas');
        return 0;
      }

      const updated: Project = { ...project, clips: workingClips };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast(`${cuts} corte${cuts > 1 ? 's' : ''} criados nas batidas!`);
      return cuts;
    },

    updateAudioDucking: (audioClipId, duckPatch, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        audioClips: (project.audioClips || []).map((a) =>
          a.id === audioClipId
            ? { ...a, ducking: { ...(a.ducking || createDefaultAudioDucking()), ...duckPatch } }
            : a,
        ),
      };
      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    upsertAudioVolumeKeyframe: (audioClipId, timeLocal, volume, commit = true) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        audioClips: (project.audioClips || []).map((a) => {
          if (a.id !== audioClipId) return a;
          const dur = getAudioClipDuration(a);
          const clampedT = Math.max(0, Math.min(dur, Number(timeLocal.toFixed(2))));
          const clampedV = Math.max(0, Math.min(2, Number(volume.toFixed(2))));
          const list = [...(a.volumeKeyframes || [])];
          const idx = list.findIndex((k) => Math.abs(k.time - clampedT) < 0.08);
          const item: VolumeKeyframe = {
            id: idx !== -1 ? list[idx].id : makeId('vkf'),
            time: clampedT,
            volume: clampedV,
          };
          if (idx !== -1) list[idx] = item;
          else list.push(item);
          list.sort((x, y) => x.time - y.time);
          return { ...a, volumeKeyframes: list };
        }),
      };
      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    deleteAudioVolumeKeyframe: (audioClipId, kfId) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        audioClips: (project.audioClips || []).map((a) =>
          a.id === audioClipId
            ? { ...a, volumeKeyframes: (a.volumeKeyframes || []).filter((k) => k.id !== kfId) }
            : a,
        ),
      };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
    },

    // ---- Text / Subtitles Layer Clips ----
    addTextClipAt: (timeSec, initialText = 'Digite sua legenda') => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const total = Math.max(3, getTotalProjectDuration(project));
      const start = Math.max(0, Math.min(Math.max(0, total - 0.5), Number(timeSec.toFixed(2))));
      const duration = Number(Math.min(3.0, Math.max(1.2, total - start)).toFixed(2));
      const existing = project.textClips || [];
      const overlapCount = existing.filter(
        (t) => start < t.timelineStart + t.duration && start + duration > t.timelineStart,
      ).length;
      const ySlots = [0.82, 0.68, 0.22, 0.36, 0.52];
      const newText: TextOverlayClip = {
        id: makeId('txt'),
        text: initialText,
        timelineStart: start,
        duration,
        x: 0.5,
        y: ySlots[overlapCount % ySlots.length],
        fontSize: 34,
        stylePreset: 'classic-outline',
        fadeIn: 0.2,
        fadeOut: 0.2,
      };
      const updated: Project = {
        ...project,
        textClips: [...(project.textClips || []), newText],
      };
      set({
        ...replaceActiveProject(state, updated, project),
        selectedClipId: null,
        selectedLayer: { kind: 'text', id: newText.id },
        activeDrawer: 'text',
      });
      scheduleAutoSave(updated, set);
    },

    updateTextClip: (id, patchItem, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        textClips: (project.textClips || []).map((t) =>
          t.id === id ? { ...t, ...patchItem } : t,
        ),
      };
      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    trimTextClipAbsolute: (id, edge, initialStart, initialDuration, totalDeltaSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const { timelineStart, duration } = trimOverlaySpan(
        initialStart,
        initialDuration,
        edge,
        totalDeltaSec,
      );
      const updated: Project = {
        ...project,
        textClips: (project.textClips || []).map((t) =>
          t.id === id ? { ...t, timelineStart, duration } : t,
        ),
      };
      set(replaceActiveProject(state, updated));
      scheduleAutoSave(updated, set);
    },

    moveTextClipAbsolute: (id, initialStart, totalDeltaSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const nextStart = Math.max(0, Number((initialStart + totalDeltaSec).toFixed(3)));
      const updated: Project = {
        ...project,
        textClips: (project.textClips || []).map((t) =>
          t.id === id ? { ...t, timelineStart: nextStart } : t,
        ),
      };
      set(replaceActiveProject(state, updated));
      scheduleAutoSave(updated, set);
    },

    setTextClipSpan: (id, timelineStart, duration, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const safeStart = Math.max(0, Number(timelineStart.toFixed(3)));
      const safeDur = Math.max(0.25, Number(duration.toFixed(3)));
      const updated: Project = {
        ...project,
        textClips: (project.textClips || []).map((t) =>
          t.id === id ? { ...t, timelineStart: safeStart, duration: safeDur } : t,
        ),
      };
      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    alignLayerToClipAtTime: (kind, id, refTimeSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || project.clips.length === 0) return;
      const layer =
        kind === 'adjustment'
          ? (project.adjustmentClips || []).find((a) => a.id === id)
          : kind === 'text'
            ? (project.textClips || []).find((t) => t.id === id)
            : (project.overlayClips || []).find((o) => o.id === id);
      if (!layer) return;

      const layerDur =
        kind === 'overlay'
          ? getOverlayClipDuration(layer as OverlayClip)
          : (layer as AdjustmentLayerClip | TextOverlayClip).duration;

      const hit =
        findClipAtTime(project.clips, refTimeSec) ||
        findClipAtTime(project.clips, layer.timelineStart + layerDur * 0.5) ||
        findClipAtTime(project.clips, layer.timelineStart);
      if (!hit) return;

      const clipStart = Number(hit.clip.timelineStart.toFixed(3));
      const clipDur = Math.max(0.25, Number(getClipDuration(hit.clip).toFixed(3)));
      const updated: Project =
        kind === 'adjustment'
          ? {
              ...project,
              adjustmentClips: (project.adjustmentClips || []).map((a) =>
                a.id === id ? { ...a, timelineStart: clipStart, duration: clipDur } : a,
              ),
            }
          : kind === 'text'
            ? {
                ...project,
                textClips: (project.textClips || []).map((t) =>
                  t.id === id ? { ...t, timelineStart: clipStart, duration: clipDur } : t,
                ),
              }
            : {
                ...project,
                overlayClips: (project.overlayClips || []).map((o) =>
                  o.id === id ? { ...o, timelineStart: clipStart } : o,
                ),
              };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast('Alinhado aos cortes do clipe');
    },

    snapLayerEdgeToTime: (kind, id, timeSec) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const layer =
        kind === 'adjustment'
          ? (project.adjustmentClips || []).find((a) => a.id === id)
          : kind === 'text'
            ? (project.textClips || []).find((t) => t.id === id)
            : (project.overlayClips || []).find((o) => o.id === id);
      if (!layer) return;

      const t = Math.max(0, Number(timeSec.toFixed(3)));
      if (kind === 'overlay') {
        const updated: Project = {
          ...project,
          overlayClips: (project.overlayClips || []).map((o) =>
            o.id === id ? { ...o, timelineStart: t } : o,
          ),
        };
        set(replaceActiveProject(state, updated, project));
        scheduleAutoSave(updated, set);
        state.showToast('Início alinhado na linha da timeline');
        return;
      }

      const spanLayer = layer as AdjustmentLayerClip | TextOverlayClip;
      const minDur = 0.25;
      const curStart = spanLayer.timelineStart;
      const curEnd = spanLayer.timelineStart + spanLayer.duration;
      const mid = (curStart + curEnd) * 0.5;

      let nextStart = curStart;
      let nextDur = spanLayer.duration;
      if (t <= mid) {
        if (curEnd - t >= minDur) {
          nextStart = t;
          nextDur = Number((curEnd - t).toFixed(3));
        } else {
          nextStart = t;
          nextDur = minDur;
        }
      } else {
        if (t - curStart >= minDur) {
          nextStart = curStart;
          nextDur = Number((t - curStart).toFixed(3));
        } else {
          nextStart = Math.max(0, Number((t - minDur).toFixed(3)));
          nextDur = Math.max(minDur, Number((t - nextStart).toFixed(3)));
        }
      }

      const updated: Project =
        kind === 'adjustment'
          ? {
              ...project,
              adjustmentClips: (project.adjustmentClips || []).map((a) =>
                a.id === id ? { ...a, timelineStart: nextStart, duration: nextDur } : a,
              ),
            }
          : {
              ...project,
              textClips: (project.textClips || []).map((txt) =>
                txt.id === id ? { ...txt, timelineStart: nextStart, duration: nextDur } : txt,
              ),
            };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast('Encaixado na linha da timeline');
    },

    deleteTextClip: (id) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const updated: Project = {
        ...project,
        textClips: (project.textClips || []).filter((t) => t.id !== id),
      };
      set({
        ...replaceActiveProject(state, updated, project),
        selectedLayer: state.selectedLayer?.id === id ? null : state.selectedLayer,
        activeDrawer: state.selectedLayer?.id === id ? null : state.activeDrawer,
      });
      scheduleAutoSave(updated, set);
    },

    // ---- Color Adjustments & Animations ----
    updateAdjustments: (updater, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;

      let updated: Project;
      if (state.adjustTarget === 'overlay' && state.selectedLayer?.kind === 'overlay') {
        const ovId = state.selectedLayer.id;
        updated = {
          ...project,
          overlayClips: (project.overlayClips || []).map((ov) =>
            ov.id === ovId
              ? { ...ov, adjustments: updater(ov.adjustments || createDefaultAdjustments()) }
              : ov,
          ),
        };
      } else if (state.adjustTarget === 'layer' && state.selectedLayer?.kind === 'adjustment') {
        const layerId = state.selectedLayer.id;
        updated = {
          ...project,
          adjustmentClips: (project.adjustmentClips || []).map((l) =>
            l.id === layerId ? { ...l, adjustments: updater(l.adjustments) } : l,
          ),
        };
      } else if (state.adjustTarget === 'clip' && state.selectedClipId !== null) {
        updated = {
          ...project,
          clips: project.clips.map((c) =>
            c.id === state.selectedClipId ? { ...c, adjustments: updater(c.adjustments) } : c,
          ),
        };
      } else {
        updated = {
          ...project,
          hasGlobalAdjustmentLayer: true,
          globalAdjustments: updater(project.globalAdjustments),
        };
      }

      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    applyClipAdjustmentsToAll: () => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      let sourceAdj: ClipAdjustments | undefined;
      let sourceClipPresets: EffectPresetId[] | null = null;
      let sourceHasBaked = false;
      if (state.adjustTarget === 'overlay' && state.selectedLayer?.kind === 'overlay') {
        sourceAdj = (project.overlayClips || []).find(
          (ov) => ov.id === state.selectedLayer?.id,
        )?.adjustments;
      } else if (state.adjustTarget === 'layer' && state.selectedLayer?.kind === 'adjustment') {
        sourceAdj = (project.adjustmentClips || []).find(
          (l) => l.id === state.selectedLayer?.id,
        )?.adjustments;
      } else if (state.adjustTarget === 'clip' && state.selectedClipId) {
        const srcClip = project.clips.find((c) => c.id === state.selectedClipId);
        sourceAdj = srcClip?.adjustments;
        if (srcClip) {
          sourceClipPresets = [...(srcClip.effectPresets || [])];
          sourceHasBaked = isClipWithBakedEffects(srcClip);
        }
      } else {
        sourceAdj = project.globalAdjustments;
      }
      if (!sourceAdj) return;

      const updated: Project = {
        ...project,
        clips: project.clips.map((c) => ({
          ...c,
          adjustments: cloneAdjustments(sourceAdj!),
          ...(sourceClipPresets !== null
            ? { effectPresets: [...sourceClipPresets], hasBakedEffects: sourceHasBaked }
            : {}),
        })),
        globalAdjustments: createDefaultAdjustments(),
        hasGlobalAdjustmentLayer: false,
      };

      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast('Ajustes aplicados a todos os clipes');
    },

    applyAdjustmentsToSameMedia: (mediaId, sourceAdj) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project || !mediaId) return;
      let count = 0;
      const updated: Project = {
        ...project,
        clips: project.clips.map((c) => {
          if (c.mediaId !== mediaId) return c;
          count++;
          return { ...c, adjustments: cloneAdjustments(sourceAdj) };
        }),
        overlayClips: (project.overlayClips || []).map((ov) => {
          if (ov.mediaId !== mediaId) return ov;
          count++;
          return { ...ov, adjustments: cloneAdjustments(sourceAdj) };
        }),
      };
      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast(`Match Ajuste aplicado em ${count} corte(s) deste vídeo`);
    },

    resetActiveAdjustments: () => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;
      const def = createDefaultAdjustments();

      let updated: Project;
      if (state.adjustTarget === 'overlay' && state.selectedLayer?.kind === 'overlay') {
        const ovId = state.selectedLayer.id;
        updated = {
          ...project,
          overlayClips: (project.overlayClips || []).map((ov) =>
            ov.id === ovId ? { ...ov, adjustments: def } : ov,
          ),
        };
      } else if (state.adjustTarget === 'layer' && state.selectedLayer?.kind === 'adjustment') {
        const layerId = state.selectedLayer.id;
        updated = {
          ...project,
          adjustmentClips: (project.adjustmentClips || []).map((l) =>
            l.id === layerId ? { ...l, adjustments: def, effectPreset: 'none' } : l,
          ),
        };
      } else if (state.adjustTarget === 'clip' && state.selectedClipId !== null) {
        updated = {
          ...project,
          clips: project.clips.map((c) =>
            c.id === state.selectedClipId
              ? { ...c, adjustments: def, effectPresets: [], hasBakedEffects: false }
              : c,
          ),
        };
      } else {
        updated = {
          ...project,
          globalAdjustments: def,
          hasGlobalAdjustmentLayer: false,
        };
      }

      set(replaceActiveProject(state, updated, project));
      scheduleAutoSave(updated, set);
      state.showToast('Ajustes redefinidos');
    },

    updateClipAnimation: (clipId, patchAnim, commit = false) => {
      const state = get();
      const project = getActiveProject(state);
      if (!project) return;

      const updated: Project = {
        ...project,
        clips: project.clips.map((c) => {
          if (c.id !== clipId) return c;
          const dur = getClipDuration(c);
          const merged = { ...c.animation, ...patchAnim };
          merged.inDuration = Math.max(0.1, Math.min(dur, merged.inDuration));
          merged.outDuration = Math.max(0.1, Math.min(dur, merged.outDuration));
          return { ...c, animation: merged };
        }),
      };

      set(replaceActiveProject(state, updated, commit ? project : undefined));
      scheduleAutoSave(updated, set);
    },

    undo: () => {
      const state = get();
      const current = getActiveProject(state);
      if (!current || state.undoStack.length === 0) return;
      const prev = state.undoStack[state.undoStack.length - 1];
      const nextUndo = state.undoStack.slice(0, -1);
      const nextProjects = state.projects.map((p) => (p.id === prev.id ? prev : p));
      set({
        projects: nextProjects,
        undoStack: nextUndo,
        redoStack: [...state.redoStack.slice(-39), structuredClone(current)],
        selectedClipId: prev.clips.some((c) => c.id === state.selectedClipId)
          ? state.selectedClipId
          : null,
        selectedLayer: null,
        multiSelectedLayers: state.multiSelectedLayers.filter((item) => {
          if (item.kind === 'video') return prev.clips.some((c) => c.id === item.id);
          if (item.kind === 'overlay') return (prev.overlayClips || []).some((o) => o.id === item.id);
          if (item.kind === 'adjustment') return (prev.adjustmentClips || []).some((a) => a.id === item.id);
          if (item.kind === 'audio') return (prev.audioClips || []).some((a) => a.id === item.id);
          return (prev.textClips || []).some((t) => t.id === item.id);
        }),
      });
      scheduleAutoSave(prev, set);
    },

    redo: () => {
      const state = get();
      const current = getActiveProject(state);
      if (!current || state.redoStack.length === 0) return;
      const next = state.redoStack[state.redoStack.length - 1];
      const nextRedo = state.redoStack.slice(0, -1);
      const nextProjects = state.projects.map((p) => (p.id === next.id ? next : p));
      set({
        projects: nextProjects,
        redoStack: nextRedo,
        undoStack: [...state.undoStack.slice(-39), structuredClone(current)],
        selectedClipId: next.clips.some((c) => c.id === state.selectedClipId)
          ? state.selectedClipId
          : null,
        selectedLayer: null,
        multiSelectedLayers: state.multiSelectedLayers.filter((item) => {
          if (item.kind === 'video') return next.clips.some((c) => c.id === item.id);
          if (item.kind === 'overlay') return (next.overlayClips || []).some((o) => o.id === item.id);
          if (item.kind === 'adjustment') return (next.adjustmentClips || []).some((a) => a.id === item.id);
          if (item.kind === 'audio') return (next.audioClips || []).some((a) => a.id === item.id);
          return (next.textClips || []).some((t) => t.id === item.id);
        }),
      });
      scheduleAutoSave(next, set);
    },
  };
});

export function getActiveProjectFromStore(state: EditorState): Project | null {
  return getActiveProject(state);
}

export function getProjectDuration(project: Project): number {
  return getTotalProjectDuration(project);
}
