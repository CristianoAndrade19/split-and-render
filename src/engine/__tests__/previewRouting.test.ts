import { describe, expect, it } from 'vitest';
import { createDefaultAdjustments } from '../../constants/adjustments';
import type { MaskShapeType, Project, TimelineClip, TransitionType } from '../../types/editor';
import {
  computeClipAnimationPose,
  createDefaultCanvasBackground,
  createDefaultCrop,
  createDefaultMask,
  findActiveTransitionAtTime,
  findClipAtTime,
  getActiveOverlaysAtTime,
  getEffectiveAdjustmentsAtTime,
} from '../math/timelineOps';
import { createDefaultSpeedRamp } from '../math/speedRamp';
import {
  canUseDirectHardwareVideo,
  getPreviewSourceBounds,
} from '../playback/previewRouting';

function makeProject(): Project {
  const clip: TimelineClip = {
    id: 'first', mediaId: 'source', name: 'First', sourceDuration: 8,
    trimStart: 0, trimEnd: 4, timelineStart: 0, speed: 1,
    speedRamp: createDefaultSpeedRamp(), reversed: false, isFreezeFrame: false,
    volume: 1, muted: false, mirrorH: false, mirrorV: false, rotation: 0,
    scaleMode: 'fit', crop: createDefaultCrop(), mask: createDefaultMask(),
    keyframes: [], adjustments: createDefaultAdjustments(),
    animation: { inType: 'none', inDuration: 0.5, outType: 'none', outDuration: 0.5 },
  };
  return {
    id: 'preview', name: 'Preview', createdAt: 0, updatedAt: 0, aspectRatio: '9:16',
    clips: [clip, { ...structuredClone(clip), id: 'second', trimStart: 4, trimEnd: 8, timelineStart: 4 }],
    overlayClips: [], adjustmentClips: [], audioClips: [], textClips: [],
    canvasBackground: createDefaultCanvasBackground(),
    globalAdjustments: createDefaultAdjustments(), globalMask: createDefaultMask(),
    hasGlobalAdjustmentLayer: false, globalMuted: false,
    exportSettings: { resolution: '1080p', fps: 60, bitratePreset: 'recommended', customBitrateMbps: 20 },
  };
}

// Resolve real timeline state and merged adjustments, rather than supplying
// synthetic "has edits" flags that could hide integration regressions.
function routesToHardware(
  project: Project,
  timeSec: number,
  turboMode = false,
  isPlaying = true,
  bypassAdjustments = false,
) {
  const hit = findClipAtTime(project.clips, timeSec);
  if (!hit) throw new Error('Fixture time must have a main clip');
  const effective = getEffectiveAdjustmentsAtTime(hit.clip, project, timeSec);
  return canUseDirectHardwareVideo({
    clip: hit.clip,
    project,
    ...effective,
    pose: computeClipAnimationPose(hit.clip, hit.localTime),
    hasActiveTransition: findActiveTransitionAtTime(project.clips, timeSec) !== null,
    hasActiveOverlays: getActiveOverlaysAtTime(project.overlayClips, timeSec).length > 0,
    bypassAdjustments,
    isPlaying,
    turboMode,
  });
}

describe('preview composition routing', () => {
  it('keeps ungraded native playback and zoom/pan keyframes in both preview modes', () => {
    const project = makeProject();
    project.clips[0].keyframes = [
      { id: 'a', time: 0, zoom: 1, panX: 0, panY: 0, rotationDeg: 0, easing: 'linear' },
      { id: 'b', time: 3, zoom: 2, panX: 0.4, panY: -0.2, rotationDeg: 0, easing: 'ease-in-out' },
    ];
    for (const turbo of [false, true]) {
      expect(routesToHardware(project, 1, turbo)).toBe(true);
      expect(routesToHardware(project, 1, turbo, false)).toBe(true);
    }
  });

  const transitionTypes: TransitionType[] = [
    'dissolve', 'zoom-in', 'zoom-out', 'slide-left', 'slide-right', 'slide-up',
    'flash-black', 'flash-white', 'glitch', 'spin',
  ];
  it.each(transitionTypes)('composes %s through the export renderer on both sides of the cut', (type) => {
    const project = makeProject();
    project.clips[0].transitionOut = { type, duration: 1 };
    for (const turbo of [false, true]) {
      // Neutral clips also need the shader's exact transition geometry.
      expect(routesToHardware(project, 3.75, turbo)).toBe(false);
      expect(routesToHardware(project, 4.25, turbo)).toBe(false);
      expect(routesToHardware(project, 2, turbo)).toBe(true);
      // Each side may have independent transforms and grading.
      project.clips[0].adjustments.brightness = 22;
      project.clips[0].crop.left = 0.15;
      project.clips[1].rotation = 90;
      project.clips[1].keyframes = [
        { id: 'zoom', time: 0, zoom: 2, panX: 0.2, panY: 0.1, rotationDeg: 12, easing: 'linear' },
      ];
      expect(routesToHardware(project, 3.75, turbo, false)).toBe(false);
      expect(routesToHardware(project, 4.25, turbo, false)).toBe(false);
      // Comparison only bypasses grading, never transition composition.
      expect(routesToHardware(project, 3.75, turbo, true, true)).toBe(false);
      project.clips[0].adjustments = createDefaultAdjustments();
      project.clips[0].crop = createDefaultCrop();
      project.clips[1].rotation = 0;
      project.clips[1].keyframes = [];
    }
  });

  it('retains a timed PiP in Turbo and returns to native after its span', () => {
    const project = makeProject();
    project.overlayClips = [{
      id: 'pip', mediaId: 'overlay', kind: 'video', name: 'PiP',
      sourceDuration: 2, trimStart: 0, trimEnd: 2, timelineStart: 1,
      x: 0.7, y: 0.3, scale: 0.3, rotationDeg: 10, opacity: 0.8,
      blendMode: 'soft-light', mask: createDefaultMask('cutout'), volume: 1, muted: false,
    }];
    for (const turbo of [false, true]) {
      expect(routesToHardware(project, 0.5, turbo)).toBe(true);
      expect(routesToHardware(project, 2, turbo)).toBe(false);
      expect(routesToHardware(project, 2, turbo, true, true)).toBe(false);
      expect(routesToHardware(project, 3.5, turbo)).toBe(true);
    }
  });

  const maskShapes: MaskShapeType[] = ['linear', 'radial', 'rect', 'split'];
  it.each(maskShapes)('retains %s adjustment and cutout masks in Turbo', (type) => {
    const project = makeProject();
    for (const mode of ['adjustment', 'cutout'] as const) {
      project.clips[0].mask = { ...createDefaultMask(mode), type };
      for (const playing of [true, false]) {
        expect(routesToHardware(project, 1, false, playing)).toBe(false);
        expect(routesToHardware(project, 1, true, playing)).toBe(false);
      }
    }
  });

  it('routes effective clip, global and timed-layer grading to WebGL in Turbo', () => {
    const project = makeProject();
    project.clips[0].adjustments.brightness = 20;
    expect(routesToHardware(project, 1, true)).toBe(false);
    expect(routesToHardware(project, 1, true, true, true)).toBe(true);
    project.clips[0].adjustments = createDefaultAdjustments();
    project.globalAdjustments.hsl.blue.saturation = 30;
    project.hasGlobalAdjustmentLayer = true;
    expect(routesToHardware(project, 1, true)).toBe(false);
    project.hasGlobalAdjustmentLayer = false;
    project.globalAdjustments = createDefaultAdjustments();
    project.adjustmentClips = [{
      id: 'grade', name: 'Grade', timelineStart: 1, duration: 1,
      adjustments: { ...createDefaultAdjustments(), exposure: 12 },
      effectPreset: 'cinema-glow', mask: createDefaultMask(),
    }];
    expect(routesToHardware(project, 0.5, true)).toBe(true);
    expect(routesToHardware(project, 1.5, true)).toBe(false);
    expect(routesToHardware(project, 2.5, true)).toBe(true);
  });

  it.each(['blur', 'gradient'] as const)('preserves a %s canvas background in every mode', (mode) => {
    const project = makeProject();
    project.canvasBackground.mode = mode;
    for (const turbo of [false, true]) {
      expect(routesToHardware(project, 1, turbo)).toBe(false);
      expect(routesToHardware(project, 1, turbo, false)).toBe(false);
      expect(routesToHardware(project, 1, turbo, true, true)).toBe(false);
    }
  });

  it('keeps crop, quarter-turn fitting and blur animation on the same path when play is toggled', () => {
    const project = makeProject();
    const clip = project.clips[0];
    for (const edit of [
      () => { clip.crop.left = 0.1; },
      () => { clip.crop = createDefaultCrop(); clip.rotation = 90; },
      () => { clip.rotation = 0; clip.animation.inType = 'blur'; },
    ]) {
      edit();
      for (const turbo of [false, true]) {
        expect(routesToHardware(project, 0.1, turbo)).toBe(false);
        expect(routesToHardware(project, 0.1, turbo, false)).toBe(false);
      }
    }
  });
});

describe('Turbo preview resolution', () => {
  it.each([false, true])('reduces only live shader resolution and restores pause detail (WebKit=%s)', (webKit) => {
    const normal = getPreviewSourceBounds(true, false, webKit);
    const turbo = getPreviewSourceBounds(true, true, webKit);
    expect(turbo.maxShort * turbo.maxLong).toBeLessThan(normal.maxShort * normal.maxLong);
    expect(getPreviewSourceBounds(false, true, webKit)).toEqual({ maxShort: 480, maxLong: 854 });
    expect(getPreviewSourceBounds(false, true, webKit)).toEqual(getPreviewSourceBounds(false, false, webKit));
  });
});
