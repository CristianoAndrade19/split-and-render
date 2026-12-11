import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultAdjustments } from '../../constants/adjustments';
import { createDefaultAudioDucking, createDefaultCanvasBackground, createDefaultMask } from '../../engine/math/timelineOps';
import { dbSaveProject } from '../../storage/projectDb';
import type { Project } from '../../types/editor';
import { createProjectHistoryGesture } from '../historyGesture';
import { getActiveProjectFromStore, useEditorStore } from '../useEditorStore';

vi.mock('../../storage/projectDb', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../storage/projectDb')>(),
  dbSaveProject: vi.fn().mockResolvedValue(undefined),
}));

const initialStore = useEditorStore.getState();
const readProject = () => getActiveProjectFromStore(useEditorStore.getState());
const project = () => readProject()!;
const gesture = () => createProjectHistoryGesture(readProject, (before) => useEditorStore.getState().commitHistorySnapshot(before));

function makeProject(): Project {
  return {
    id: 'project', name: 'History test', createdAt: 1, updatedAt: 1,
    aspectRatio: 'original', canvasBackground: createDefaultCanvasBackground(),
    clips: [], overlayClips: [], adjustmentClips: [],
    audioClips: [{
      id: 'audio', mediaId: 'music', name: 'Music', sourceDuration: 10,
      trimStart: 0, trimEnd: 10, timelineStart: 0, volume: 1, muted: false,
      fadeIn: 0, fadeOut: 0, beats: [], ducking: createDefaultAudioDucking(), volumeKeyframes: [],
    }],
    textClips: [{
      id: 'text', text: 'Original', timelineStart: 0, duration: 3,
      x: 0.5, y: 0.82, fontSize: 34, stylePreset: 'classic-outline', fadeIn: 0.2, fadeOut: 0.2,
    }],
    globalAdjustments: createDefaultAdjustments(), globalMask: createDefaultMask('adjustment'),
    hasGlobalAdjustmentLayer: true, globalMuted: false,
    exportSettings: { resolution: '1080p', fps: 30, bitratePreset: 'recommended', customBitrateMbps: 16 },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout });
  vi.mocked(dbSaveProject).mockClear();
  useEditorStore.setState({ ...initialStore, projects: [makeProject()], activeProjectId: 'project', adjustTarget: 'global' }, true);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useEditorStore.setState(initialStore, true);
});

describe('live editor gestures and undo/redo', () => {
  it('restores the original curve after a whole drag and redoes the final curve', () => {
    const edit = gesture();
    const original = structuredClone(project().globalAdjustments.curves);
    edit.begin();
    for (const y of [0.3, 0.55, 0.7]) {
      edit.begin(); // Moving events must never replace the first snapshot.
      useEditorStore.getState().updateAdjustments((adj) => ({ ...adj, curves: { ...adj.curves, master: [{ x: 0, y: 0 }, { x: 0.5, y }, { x: 1, y: 1 }] } }));
    }
    expect(useEditorStore.getState().undoStack).toHaveLength(0);
    edit.finish();
    edit.finish(); // Pointer-up followed by lost capture is still one action.
    expect(useEditorStore.getState().undoStack).toHaveLength(1);
    useEditorStore.getState().undo();
    expect(project().globalAdjustments.curves).toEqual(original);
    useEditorStore.getState().redo();
    expect(project().globalAdjustments.curves.master[1]).toEqual({ x: 0.5, y: 0.7 });
  });

  it('keeps wheel movement and luminance as separate undo actions', () => {
    const edit = gesture();
    edit.begin();
    for (const x of [0.1, 0.3, 0.6]) {
      useEditorStore.getState().updateAdjustments((adj) => ({ ...adj, colorWheels: { ...adj.colorWheels, shadows: { x, y: -0.2, luma: 0 } } }));
    }
    edit.finish();
    edit.begin();
    for (const luma of [10, 20, 30]) {
      useEditorStore.getState().updateAdjustments((adj) => ({ ...adj, colorWheels: { ...adj.colorWheels, shadows: { ...adj.colorWheels.shadows, luma } } }));
    }
    edit.finish();
    expect(useEditorStore.getState().undoStack).toHaveLength(2);
    useEditorStore.getState().undo();
    expect(project().globalAdjustments.colorWheels.shadows).toEqual({ x: 0.6, y: -0.2, luma: 0 });
    useEditorStore.getState().undo();
    expect(project().globalAdjustments.colorWheels.shadows).toEqual({ x: 0, y: 0, luma: 0 });
  });

  it('autosaves while typing, then undoes the entire field edit on blur', async () => {
    const edit = gesture();
    edit.begin();
    for (const text of ['N', 'No', 'Nova legenda']) {
      edit.begin();
      useEditorStore.getState().updateTextClip('text', { text });
    }
    await vi.advanceTimersByTimeAsync(650);
    expect(dbSaveProject).toHaveBeenCalledWith(expect.objectContaining({ textClips: [expect.objectContaining({ text: 'Nova legenda' })] }));
    expect(useEditorStore.getState().undoStack).toHaveLength(0);
    edit.finish();
    useEditorStore.getState().undo();
    expect(project().textClips[0].text).toBe('Original');
    useEditorStore.getState().redo();
    expect(project().textClips[0].text).toBe('Nova legenda');
  });

  it('keeps text size and position as independent slider gestures', () => {
    const edit = gesture();
    edit.begin();
    for (const fontSize of [36, 40, 48]) useEditorStore.getState().updateTextClip('text', { fontSize });
    edit.finish();
    edit.begin();
    for (const y of [0.8, 0.6, 0.4]) useEditorStore.getState().updateTextClip('text', { y });
    edit.finish();
    useEditorStore.getState().undo();
    expect(project().textClips[0]).toMatchObject({ fontSize: 48, y: 0.82 });
    useEditorStore.getState().undo();
    expect(project().textClips[0]).toMatchObject({ fontSize: 34, y: 0.82 });
  });

  it('groups custom background colors and gradient angle changes', () => {
    const original = structuredClone(project().canvasBackground);
    const edit = gesture();
    edit.begin();
    for (const color of ['#123456', '#234567', '#345678']) useEditorStore.getState().updateCanvasBackground({ mode: 'color', color });
    edit.finish();
    edit.begin();
    for (const gradientAngleDeg of [15, 45, 90]) useEditorStore.getState().updateCanvasBackground({ gradientAngleDeg });
    edit.finish();
    useEditorStore.getState().undo();
    expect(project().canvasBackground).toEqual({ ...original, mode: 'color', color: '#345678' });
    useEditorStore.getState().undo();
    expect(project().canvasBackground).toEqual(original);
  });

  it('keeps the last live ducking value undoable when a gesture is interrupted', () => {
    const original = project().audioClips[0].ducking.reductionPct;
    const edit = gesture();
    edit.begin();
    for (const reductionPct of [20, 35, 50]) useEditorStore.getState().updateAudioDucking('audio', { reductionPct });
    edit.finish(); // Same completion is used for cancel, lost capture and unmount.
    edit.finish();
    expect(project().audioClips[0].ducking.reductionPct).toBe(50);
    expect(useEditorStore.getState().undoStack).toHaveLength(1);
    useEditorStore.getState().undo();
    expect(project().audioClips[0].ducking.reductionPct).toBe(original);
  });

  it('groups volume-keyframe drags without changing discrete keyframe actions', () => {
    const edit = gesture();
    edit.begin();
    for (const volume of [0.2, 0.5, 0.75]) useEditorStore.getState().upsertAudioVolumeKeyframe('audio', 2, volume, false);
    expect(useEditorStore.getState().undoStack).toHaveLength(0);
    edit.finish();
    expect(useEditorStore.getState().undoStack).toHaveLength(1);
    expect(project().audioClips[0].volumeKeyframes).toHaveLength(1);
    useEditorStore.getState().undo();
    expect(project().audioClips[0].volumeKeyframes).toEqual([]);
    useEditorStore.getState().redo();
    expect(project().audioClips[0].volumeKeyframes[0]).toMatchObject({ time: 2, volume: 0.75 });
    useEditorStore.getState().upsertAudioVolumeKeyframe('audio', 4, 1);
    expect(useEditorStore.getState().undoStack).toHaveLength(2);
    useEditorStore.getState().undo();
    expect(project().audioClips[0].volumeKeyframes).toHaveLength(1);
  });

  it('does not consume undo or redo for a click or a drag back to the original value', () => {
    const edit = gesture();
    edit.begin();
    useEditorStore.getState().updateTextClip('text', { fontSize: 40 });
    edit.finish();
    useEditorStore.getState().undo();
    edit.begin();
    useEditorStore.getState().updateTextClip('text', { fontSize: 38 });
    useEditorStore.getState().updateTextClip('text', { fontSize: 34 });
    edit.finish();
    edit.begin();
    edit.finish();
    expect(useEditorStore.getState().undoStack).toHaveLength(0);
    expect(useEditorStore.getState().redoStack).toHaveLength(1);
  });

  it.each(['slider', 'wheel'] as const)('undoes an explicit %s reset in one step without an intermediate pointer value', (control) => {
    useEditorStore.getState().updateAdjustments((adj) => ({
      ...adj,
      brightness: 24,
      colorWheels: { ...adj.colorWheels, shadows: { x: 0.6, y: -0.2, luma: 18 } },
    }));
    const before = structuredClone(project().globalAdjustments);
    const edit = gesture();
    const reset = () => {
      edit.begin();
      useEditorStore.getState().updateAdjustments((adj) => control === 'slider'
        ? { ...adj, brightness: 0 }
        : { ...adj, colorWheels: { ...adj.colorWheels, shadows: { x: 0, y: 0, luma: 0 } } });
      edit.finish();
    };
    reset();
    const after = structuredClone(project().globalAdjustments);
    reset(); // Repeated activation at the default must not add an empty action.
    expect(useEditorStore.getState().undoStack).toHaveLength(1);
    useEditorStore.getState().undo();
    expect(project().globalAdjustments).toEqual(before);
    useEditorStore.getState().redo();
    expect(project().globalAdjustments).toEqual(after);
  });

  it('never places an old project snapshot in the newly opened project history', () => {
    const edit = gesture();
    edit.begin();
    useEditorStore.getState().updateTextClip('text', { text: 'Edited' });
    const other = { ...makeProject(), id: 'other' };
    useEditorStore.setState({ projects: [project(), other], activeProjectId: other.id, undoStack: [] });
    edit.finish();
    expect(useEditorStore.getState().undoStack).toHaveLength(0);
    edit.begin();
    useEditorStore.getState().updateTextClip('text', { text: 'Second project' });
    edit.finish();
    useEditorStore.getState().undo();
    expect(project().id).toBe('other');
    expect(project().textClips[0].text).toBe('Original');
  });
});
