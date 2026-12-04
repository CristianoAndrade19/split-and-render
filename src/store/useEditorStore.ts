import { create } from 'zustand';
import {
  cloneAdjustments,
  createDefaultAdjustments,
} from '../constants/adjustments';
import { extractMediaMetadataAndThumbnails } from '../engine/media/thumbnailExtractor';
import {
  getClipDuration,
  getTotalTimelineDuration,
  recomputeTimelineStarts,
  splitClipAtPlayhead,
  trimClipEdge,
} from '../engine/math/timelineOps';
import {
  dbDeleteProjectAndOrphanMedia,
  dbLoadAllMediaAssets,
  dbLoadAllProjects,
  dbSaveMediaAsset,
  dbSaveProject,
} from '../storage/projectDb';
import type {
  ActiveDrawer,
  AdjustToolKey,
  AspectRatioOption,
  ClipAdjustments,
  ClipAnimation,
  ExportSettings,
  MediaAsset,
  Project,
  TimelineClip,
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
    clips: [],
    globalAdjustments: createDefaultAdjustments(),
    hasGlobalAdjustmentLayer: false,
    globalMuted: false,
    exportSettings: {
      resolution: '1080p',
      fps: 60,
      bitratePreset: 'high',
      customBitrateMbps: 32,
    },
  };
}

export type SaveStatus = 'saved' | 'saving' | 'unsaved';

interface EditorState {
  initialized: boolean;
  projects: Project[];
  mediaMap: Record<string, MediaAsset>;
  activeProjectId: string | null;
  selectedClipId: string | null;
  activeDrawer: ActiveDrawer;
  activeAdjustTool: AdjustToolKey;
  adjustTarget: 'clip' | 'global';
  pxPerSec: number;
  saveStatus: SaveStatus;
  undoStack: Project[];
  redoStack: Project[];
  showMediaPicker: boolean;
  showExportModal: boolean;
  isFullscreenPreview: boolean;
  toastMessage: string | null;

  initStore: () => Promise<void>;
  showToast: (msg: string) => void;
  setShowMediaPicker: (open: boolean) => void;
  setShowExportModal: (open: boolean) => void;
  setIsFullscreenPreview: (fs: boolean) => void;

  // Project lifecycle
  createProjectWithFiles: (files: File[], projectName?: string) => Promise<void>;
  createProjectWithSampleClips: () => Promise<void>;
  addMediaFilesToActiveProject: (files: File[]) => Promise<void>;
  addSampleUrlsToActiveProject: (samples: { name: string; url: string }[]) => Promise<void>;
  openProject: (projectId: string) => void;
  closeProject: (thumbnailDataUrl?: string) => Promise<void>;
  renameProject: (projectId: string, name: string) => Promise<void>;
  duplicateProject: (projectId: string) => Promise<void>;
  deleteProject: (projectId: string) => Promise<void>;
  saveProjectNow: (thumbnailDataUrl?: string) => Promise<void>;

  // Selection & UI
  selectClip: (clipId: string | null) => void;
  setActiveDrawer: (drawer: ActiveDrawer, target?: 'clip' | 'global') => void;
  setActiveAdjustTool: (tool: AdjustToolKey) => void;
  setAdjustTarget: (target: 'clip' | 'global') => void;
  setPxPerSec: (pxPerSec: number) => void;

  // Timeline editing
  splitAtTime: (playheadSec: number) => { split: boolean; newClipId?: string };
  trimClip: (clipId: string, edge: 'start' | 'end', deltaSec: number, commitHistory?: boolean) => void;
  commitHistorySnapshot: (beforeProject?: Project) => void;
  deleteSelectedClip: () => void;
  duplicateSelectedClip: () => void;
  toggleClipMirror: (clipId: string) => void;
  rotateClip: (clipId: string) => void;
  toggleClipScaleMode: (clipId: string) => void;
  setClipSpeed: (clipId: string, speed: number, commit?: boolean) => void;
  setClipVolume: (clipId: string, volume: number, commit?: boolean) => void;
  toggleGlobalMuted: () => void;
  setAspectRatio: (ratio: AspectRatioOption) => void;
  setExportSettings: (patch: Partial<ExportSettings>) => void;

  // Adjustments & Animations
  updateAdjustments: (
    updater: (prev: ClipAdjustments) => ClipAdjustments,
    commit?: boolean,
  ) => void;
  applyClipAdjustmentsToAll: () => void;
  resetActiveAdjustments: () => void;
  updateClipAnimation: (
    clipId: string,
    patch: Partial<ClipAnimation>,
    commit?: boolean,
  ) => void;

  // Undo / Redo
  undo: () => void;
  redo: () => void;
}

let saveTimer: number | null = null;
let toastTimer: number | null = null;

function scheduleAutoSave(project: Project, set: (partial: Partial<EditorState>) => void) {
  set({ saveStatus: 'saving' });
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = window.setTimeout(async () => {
    try {
      await dbSaveProject(project);
      set({ saveStatus: 'saved' });
    } catch {
      set({ saveStatus: 'unsaved' });
    }
  }, 650);
}

function getActiveProject(state: EditorState): Project | null {
  if (!state.activeProjectId) return null;
  return state.projects.find((p) => p.id === state.activeProjectId) ?? null;
}

function replaceActiveProject(
  state: EditorState,
  updated: Project,
  pushUndoSnapshot?: Project,
): Partial<EditorState> {
  const stamped: Project = { ...updated, updatedAt: Date.now() };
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

async function importBlobAsMediaAsset(name: string, blob: Blob): Promise<MediaAsset> {
  const id = makeId('media');
  const objectUrl = URL.createObjectURL(blob);
  const info = await extractMediaMetadataAndThumbnails(objectUrl, 10);
  const asset: MediaAsset = {
    id,
    name,
    blob,
    objectUrl,
    duration: info.duration,
    width: info.width,
    height: info.height,
    sizeBytes: blob.size,
    thumbnails: info.thumbnails,
  };
  await dbSaveMediaAsset(asset);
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
    volume: 1,
    muted: false,
    mirrorH: false,
    rotation: 0,
    scaleMode: 'fit',
    adjustments: createDefaultAdjustments(),
    animation: {
      inType: 'none',
      inDuration: 0.5,
      outType: 'none',
      outDuration: 0.5,
    },
  };
}

export const useEditorStore = create<EditorState>((set, get) => ({
  initialized: false,
  projects: [],
  mediaMap: {},
  activeProjectId: null,
  selectedClipId: null,
  activeDrawer: null,
  activeAdjustTool: 'brightness',
  adjustTarget: 'clip',
  pxPerSec: 64,
  saveStatus: 'saved',
  undoStack: [],
  redoStack: [],
  showMediaPicker: false,
  showExportModal: false,
  isFullscreenPreview: false,
  toastMessage: null,

  initStore: async () => {
    if (get().initialized) return;
    try {
      const [projects, mediaMap] = await Promise.all([
        dbLoadAllProjects(),
        dbLoadAllMediaAssets(),
      ]);
      set({ projects, mediaMap, initialized: true });
    } catch {
      set({ initialized: true });
    }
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
  setIsFullscreenPreview: (fs) => set({ isFullscreenPreview: fs }),

  createProjectWithFiles: async (files, projectName) => {
    if (files.length === 0) return;
    const assets: MediaAsset[] = [];
    for (const file of files) {
      const asset = await importBlobAsMediaAsset(file.name.replace(/\.[^.]+$/, ''), file);
      assets.push(asset);
    }
    const newMediaMap = { ...get().mediaMap };
    for (const a of assets) newMediaMap[a.id] = a;

    const projNumber = get().projects.length + 1;
    const proj = createEmptyProject(projectName || `Projeto ${projNumber.toString().padStart(2, '0')}`);
    proj.clips = recomputeTimelineStarts(assets.map(buildClipFromAsset));
    proj.thumbnailDataUrl = assets[0]?.thumbnails[0];

    await dbSaveProject(proj);

    set((state) => ({
      mediaMap: newMediaMap,
      projects: [proj, ...state.projects],
      activeProjectId: proj.id,
      selectedClipId: proj.clips[0]?.id ?? null,
      activeDrawer: null,
      undoStack: [],
      redoStack: [],
      saveStatus: 'saved',
      showMediaPicker: false,
    }));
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
      assets.push(await importBlobAsMediaAsset(s.name, blob));
    }
    const newMediaMap = { ...get().mediaMap };
    for (const a of assets) newMediaMap[a.id] = a;

    const projNumber = get().projects.length + 1;
    const proj = createEmptyProject(`Projeto Demo ${projNumber.toString().padStart(2, '0')}`);
    proj.clips = recomputeTimelineStarts(assets.map(buildClipFromAsset));
    proj.thumbnailDataUrl = assets[0]?.thumbnails[0];

    await dbSaveProject(proj);

    set((state) => ({
      mediaMap: newMediaMap,
      projects: [proj, ...state.projects],
      activeProjectId: proj.id,
      selectedClipId: proj.clips[0]?.id ?? null,
      activeDrawer: null,
      undoStack: [],
      redoStack: [],
      saveStatus: 'saved',
      showMediaPicker: false,
    }));
  },

  addMediaFilesToActiveProject: async (files) => {
    const state = get();
    const project = getActiveProject(state);
    if (!project || files.length === 0) return;

    const assets: MediaAsset[] = [];
    for (const f of files) {
      assets.push(await importBlobAsMediaAsset(f.name.replace(/\.[^.]+$/, ''), f));
    }
    const newMediaMap = { ...get().mediaMap };
    for (const a of assets) newMediaMap[a.id] = a;

    const newClips = assets.map(buildClipFromAsset);
    const updated: Project = {
      ...project,
      clips: recomputeTimelineStarts([...project.clips, ...newClips]),
      thumbnailDataUrl: project.thumbnailDataUrl || assets[0]?.thumbnails[0],
    };

    const patch = replaceActiveProject(get(), updated, project);
    set({
      ...patch,
      mediaMap: newMediaMap,
      selectedClipId: newClips[0]?.id ?? get().selectedClipId,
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
      assets.push(await importBlobAsMediaAsset(s.name, blob));
    }
    const newMediaMap = { ...get().mediaMap };
    for (const a of assets) newMediaMap[a.id] = a;

    const newClips = assets.map(buildClipFromAsset);
    const updated: Project = {
      ...project,
      clips: recomputeTimelineStarts([...project.clips, ...newClips]),
      thumbnailDataUrl: project.thumbnailDataUrl || assets[0]?.thumbnails[0],
    };

    const patch = replaceActiveProject(get(), updated, project);
    set({
      ...patch,
      mediaMap: newMediaMap,
      selectedClipId: newClips[0]?.id ?? get().selectedClipId,
      showMediaPicker: false,
    });
    scheduleAutoSave(updated, set);
  },

  openProject: (projectId) => {
    const proj = get().projects.find((p) => p.id === projectId);
    if (!proj) return;
    set({
      activeProjectId: proj.id,
      selectedClipId: null,
      activeDrawer: null,
      undoStack: [],
      redoStack: [],
      saveStatus: 'saved',
      isFullscreenPreview: false,
    });
  },

  closeProject: async (thumbnailDataUrl) => {
    await get().saveProjectNow(thumbnailDataUrl);
    set({
      activeProjectId: null,
      selectedClipId: null,
      activeDrawer: null,
      isFullscreenPreview: false,
      undoStack: [],
      redoStack: [],
    });
  },

  renameProject: async (projectId, name) => {
    const clean = name.trim();
    if (!clean) return;
    const target = get().projects.find((p) => p.id === projectId);
    if (!target) return;
    const updated = { ...target, name: clean, updatedAt: Date.now() };
    await dbSaveProject(updated);
    set((s) => ({
      projects: s.projects.map((p) => (p.id === projectId ? updated : p)),
    }));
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
    const deletedMediaIds = await dbDeleteProjectAndOrphanMedia(projectId);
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
  },

  saveProjectNow: async (thumbnailDataUrl) => {
    const state = get();
    const project = getActiveProject(state);
    if (!project) return;
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    set({ saveStatus: 'saving' });
    const stamped: Project = {
      ...project,
      updatedAt: Date.now(),
      ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
    };
    await dbSaveProject(stamped);
    set((s) => ({
      saveStatus: 'saved',
      projects: s.projects.map((p) => (p.id === stamped.id ? stamped : p)),
    }));
  },

  selectClip: (clipId) =>
    set((state) => ({
      selectedClipId: clipId,
      adjustTarget: clipId ? 'clip' : 'global',
      activeDrawer:
        clipId === null &&
        (state.activeDrawer === 'animation' ||
          state.activeDrawer === 'speed' ||
          state.activeDrawer === 'volume')
          ? null
          : state.activeDrawer,
    })),

  setActiveDrawer: (drawer, target) =>
    set((state) => ({
      activeDrawer: drawer,
      adjustTarget: target ?? (state.selectedClipId ? 'clip' : 'global'),
    })),

  setActiveAdjustTool: (tool) => set({ activeAdjustTool: tool }),
  setAdjustTarget: (target) => set({ adjustTarget: target }),
  setPxPerSec: (pxPerSec) => set({ pxPerSec: Math.max(24, Math.min(220, pxPerSec)) }),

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
    set({ ...patch, selectedClipId: res.rightClipId });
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
    if (!project || !state.selectedClipId) return;
    const nextClips = recomputeTimelineStarts(
      project.clips.filter((c) => c.id !== state.selectedClipId),
    );
    const updated: Project = { ...project, clips: nextClips };
    const patch = replaceActiveProject(state, updated, project);
    set({
      ...patch,
      selectedClipId: null,
      activeDrawer: null,
    });
    scheduleAutoSave(updated, set);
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
    set({ ...patch, selectedClipId: copy.id });
    scheduleAutoSave(updated, set);
    state.showToast('Clipe duplicado');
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

  setClipSpeed: (clipId, speed, commit = false) => {
    const state = get();
    const project = getActiveProject(state);
    if (!project) return;
    const clamped = Math.max(0.25, Math.min(4, Number(speed.toFixed(2))));
    const nextClips = recomputeTimelineStarts(
      project.clips.map((c) => (c.id === clipId ? { ...c, speed: clamped } : c)),
    );
    const updated: Project = { ...project, clips: nextClips };
    set(replaceActiveProject(state, updated, commit ? project : undefined));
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

  updateAdjustments: (updater, commit = false) => {
    const state = get();
    const project = getActiveProject(state);
    if (!project) return;

    const targetIsClip = state.adjustTarget === 'clip' && state.selectedClipId !== null;
    let updated: Project;
    if (targetIsClip) {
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
    const sourceAdj =
      state.adjustTarget === 'clip' && state.selectedClipId
        ? project.clips.find((c) => c.id === state.selectedClipId)?.adjustments
        : project.globalAdjustments;
    if (!sourceAdj) return;

    const updated: Project = {
      ...project,
      clips: project.clips.map((c) => ({ ...c, adjustments: cloneAdjustments(sourceAdj) })),
      globalAdjustments:
        state.adjustTarget === 'global' ? project.globalAdjustments : createDefaultAdjustments(),
      hasGlobalAdjustmentLayer: state.adjustTarget === 'global',
    };

    set(replaceActiveProject(state, updated, project));
    scheduleAutoSave(updated, set);
    state.showToast('Ajustes aplicados a todos os clipes');
  },

  resetActiveAdjustments: () => {
    const state = get();
    const project = getActiveProject(state);
    if (!project) return;
    const def = createDefaultAdjustments();
    const targetIsClip = state.adjustTarget === 'clip' && state.selectedClipId !== null;

    const updated: Project = targetIsClip
      ? {
          ...project,
          clips: project.clips.map((c) =>
            c.id === state.selectedClipId ? { ...c, adjustments: def } : c,
          ),
        }
      : {
          ...project,
          globalAdjustments: def,
          hasGlobalAdjustmentLayer: false,
        };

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
      selectedClipId:
        prev.clips.some((c) => c.id === state.selectedClipId) ? state.selectedClipId : null,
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
      selectedClipId:
        next.clips.some((c) => c.id === state.selectedClipId) ? state.selectedClipId : null,
    });
    scheduleAutoSave(next, set);
  },
}));

export function getActiveProjectFromStore(state: EditorState): Project | null {
  return getActiveProject(state);
}

export function getProjectDuration(project: Project): number {
  return getTotalTimelineDuration(project.clips);
}
