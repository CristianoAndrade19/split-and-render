import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultAdjustments } from '../../constants/adjustments';
import { createDefaultCanvasBackground, createDefaultMask } from '../../engine/math/timelineOps';
import { dbLoadAllMediaAssets, dbLoadAllProjects, dbSaveProject } from '../../storage/projectDb';
import type { Project } from '../../types/editor';
import { flushPendingProjectSaves, useEditorStore } from '../useEditorStore';

vi.mock('../../storage/projectDb', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../storage/projectDb')>(),
  dbSaveProject: vi.fn().mockResolvedValue(undefined),
  dbLoadAllProjects: vi.fn().mockResolvedValue([]),
  dbLoadAllMediaAssets: vi.fn().mockResolvedValue({}),
}));

const initial = useEditorStore.getState();
let serial = 0;
function project(): Project {
  return {
    id: `persistence-${++serial}`, name: 'Project', createdAt: 1, updatedAt: 1,
    aspectRatio: 'original', canvasBackground: createDefaultCanvasBackground(),
    clips: [], overlayClips: [], adjustmentClips: [], audioClips: [],
    textClips: [{ id: 'text', text: 'Before', timelineStart: 0, duration: 5,
      x: 0.5, y: 0.5, fontSize: 34, stylePreset: 'classic-outline', fadeIn: 0, fadeOut: 0 }],
    globalAdjustments: createDefaultAdjustments(), globalMask: createDefaultMask(),
    hasGlobalAdjustmentLayer: false, globalMuted: false,
    exportSettings: { resolution: '1080p', fps: 30, bitratePreset: 'recommended', customBitrateMbps: 16 },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  useEditorStore.setState(initial, true);
});
afterEach(async () => {
  await flushPendingProjectSaves();
  vi.useRealTimers();
  useEditorStore.setState(initial, true);
});

describe('project persistence integration', () => {
  it('preserves edits made while manual saving is awaiting IndexedDB', async () => {
    const source = project();
    useEditorStore.setState({ projects: [source], activeProjectId: source.id });
    const first = deferred<void>();
    vi.mocked(dbSaveProject).mockReturnValueOnce(first.promise);
    const saving = useEditorStore.getState().saveProjectNow('thumbnail');
    await Promise.resolve();
    useEditorStore.getState().updateTextClip('text', { text: 'Edited during save' });
    first.resolve();
    await saving;
    const latest = useEditorStore.getState().projects[0];
    expect(latest.textClips[0].text).toBe('Edited during save');
    expect(latest.thumbnailDataUrl).toBe('thumbnail');
    expect(vi.mocked(dbSaveProject).mock.calls.at(-1)![0]).toBe(latest);
    expect(useEditorStore.getState().saveStatus).toBe('saved');
  });

  it('does not let a save from a closed project mark another project as saved', async () => {
    const a = project();
    const b = project();
    useEditorStore.setState({ projects: [a, b], activeProjectId: a.id });
    const first = deferred<void>();
    vi.mocked(dbSaveProject).mockReturnValueOnce(first.promise);
    const saving = useEditorStore.getState().saveProjectNow();
    await Promise.resolve();
    useEditorStore.getState().openProject(b.id);
    useEditorStore.getState().updateTextClip('text', { text: 'Other edit' });
    first.resolve();
    await saving;
    expect(useEditorStore.getState().saveStatus).toBe('saving');
    await flushPendingProjectSaves();
    expect(useEditorStore.getState().saveStatus).toBe('saved');
  });

  it('updates a project name before I/O so concurrent edits survive rename', async () => {
    const source = project();
    useEditorStore.setState({ projects: [source], activeProjectId: source.id });
    const first = deferred<void>();
    vi.mocked(dbSaveProject).mockReturnValueOnce(first.promise);
    const renaming = useEditorStore.getState().renameProject(source.id, 'New name');
    await Promise.resolve();
    useEditorStore.getState().updateTextClip('text', { text: 'New text' });
    first.resolve();
    await renaming;
    expect(useEditorStore.getState().projects[0]).toMatchObject({
      name: 'New name', textClips: [{ text: 'New text' }],
    });
  });

  it('deduplicates initialization and waits for slow storage instead of showing empty projects', async () => {
    const stored = project();
    const reading = deferred<Project[]>();
    vi.mocked(dbLoadAllProjects).mockReturnValueOnce(reading.promise);
    const first = useEditorStore.getState().initStore();
    const second = useEditorStore.getState().initStore();
    await vi.advanceTimersByTimeAsync(7000);
    expect(useEditorStore.getState().initialized).toBe(false);
    expect(dbLoadAllProjects).toHaveBeenCalledTimes(1);
    expect(dbLoadAllMediaAssets).toHaveBeenCalledTimes(1);
    reading.resolve([stored]);
    await Promise.all([first, second]);
    expect(useEditorStore.getState().projects).toEqual([stored]);
  });

  it('exposes a recoverable startup error and allows retry', async () => {
    vi.mocked(dbLoadAllProjects).mockRejectedValueOnce(new Error('storage unavailable'));
    await useEditorStore.getState().initStore();
    expect(useEditorStore.getState().initialized).toBe(false);
    expect(useEditorStore.getState().initializationError).toContain('Tente novamente');
    const stored = project();
    vi.mocked(dbLoadAllProjects).mockResolvedValueOnce([stored]);
    await useEditorStore.getState().initStore();
    expect(useEditorStore.getState().initializationError).toBeNull();
    expect(useEditorStore.getState().projects).toEqual([stored]);
  });
});
