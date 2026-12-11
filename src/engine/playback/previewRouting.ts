import { hasAnyAdjustment } from '../../constants/adjustments';
import type {
  ClipAdjustments,
  EffectPresetId,
  MaskConfig,
  Project,
  TimelineClip,
} from '../../types/editor';
import type { AnimationPose } from '../math/timelineOps';

export interface DirectHardwareVideoOptions {
  clip: TimelineClip;
  project: Project;
  adjustments: ClipAdjustments;
  effectPreset: EffectPresetId;
  effectPresets?: EffectPresetId[];
  mask?: MaskConfig;
  pose: AnimationPose;
  hasActiveTransition: boolean;
  hasActiveOverlays: boolean;
  bypassAdjustments: boolean;
  isPlaying: boolean;
  turboMode?: boolean;
}

/**
 * Native video is reserved for scenes that its DOM composition can reproduce.
 * Turbo changes the shader resolution, never which edits are included.
 * Transitions always use the same compositor as export, including both clips'
 * grading, masks and transforms before the transition itself is applied.
 */
export function canUseDirectHardwareVideo(opts: DirectHardwareVideoOptions): boolean {
  const {
    clip,
    project,
    adjustments,
    effectPreset,
    effectPresets,
    mask,
    pose,
    hasActiveTransition,
    hasActiveOverlays,
    bypassAdjustments,
  } = opts;

  if (clip.isFreezeFrame || hasActiveTransition || hasActiveOverlays) return false;
  // CSS clipping doesn't refit the cropped source, and quarter turns need the
  // rotated aspect ratio used by the shared shader compositor.
  const crop = clip.crop;
  if (
    (crop && (crop.left > 0 || crop.right > 0 || crop.top > 0 || crop.bottom > 0)) ||
    clip.rotation === 90 ||
    clip.rotation === 270
  ) return false;
  // CSS blur and CSS gradient angles differ from their shader equivalents.
  if (
    pose.blur > 0 ||
    project.canvasBackground?.mode === 'blur' ||
    project.canvasBackground?.mode === 'gradient'
  ) return false;

  if (bypassAdjustments) return true;

  return !(
    effectPreset !== 'none' ||
    effectPresets?.some((preset) => preset !== 'none') ||
    (mask && mask.type !== 'none') ||
    hasAnyAdjustment(adjustments)
  );
}

/** Internal shader bounds; the export renderer does not use this policy. */
export function getPreviewSourceBounds(
  isPlaying: boolean,
  turboMode: boolean,
  isWebKit: boolean,
  pressureLevel = 0,
): { maxShort: number; maxLong: number } {
  if (!isPlaying) return { maxShort: 480, maxLong: 854 };
  if (pressureLevel >= 2) return { maxShort: 180, maxLong: 320 };
  if (turboMode || pressureLevel >= 1) return { maxShort: 240, maxLong: 426 };
  return isWebKit
    ? { maxShort: 320, maxLong: 568 }
    : { maxShort: 360, maxLong: 640 };
}
