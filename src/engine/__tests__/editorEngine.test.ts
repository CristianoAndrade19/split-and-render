import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import { describe, expect, it } from 'vitest';
import {
  IOS_SAFE_WEBSHARE_MAX_BYTES,
  shouldPreferDirectDownloadForSize,
} from '../../components/editor/ExportModal';
import { createDefaultAdjustments, createDefaultCurves } from '../../constants/adjustments';
import {
  computeColorMatchAdjustments,
  extractFrameColorStats,
  simulatePass1Scalars,
} from '../math/colorMatch';
import { resolveBackAction } from '../../store/useEditorStore';
import type { AudioTrackClip, OverlayClip, Project, TimelineClip } from '../../types/editor';
import {
  computeDuckingGainEnvelope,
  evaluateAudioClipGainAtTime,
} from '../audio/audioDucking';
import { detectBeatsFromPcm } from '../audio/beatDetector';
import {
  buildAudioSpecificConfig,
  buildSilentAacFrame,
  extractAudioRangeAsAdts,
  extractAudioRangeAsMp4,
  extractRawAudioPacketsInRange,
  parseMp4AudioTrackFromBlob,
  parseMp4MoovAudioTrack,
} from '../audio/mp4AudioExtractor';
import {
  buildSilentWavBlob,
  encodePcmToWavBlob,
  resamplePcmVarispeed,
} from '../audio/varispeedResampler';
import {
  buildPassThroughAacTimeline,
  computeExportDimensions,
  estimateExportSizeMB,
  getBitrateBps,
  sanitizeVideoChunkMeta,
} from '../export/VideoExporter';
import {
  buildAvcCodecStringFromAvcC,
  buildHevcCodecStringFromHvcC,
  parseMp4MoovVideoTrack,
  parseMp4VideoTrackFromBlob,
  resolveDecodedFrameSelection,
} from '../export/mp4VideoDemuxer';
import { ChunkedBlobMp4Sink } from '../export/opfsExportSink';
import {
  buildDirectColorOverlayCss,
  buildDirectEffectOverlayCss,
  buildDirectHardwareCssFilter,
  buildDirectVignetteCss,
  canUseDirectHardwareVideo,
  computeExternalAudioGain,
  computePrerollPlaybackRate,
  computePrerollStageTime,
  findNextJumpClip,
  hasWebGlOnlyAdjustments,
  isContiguousVideoCut,
  shouldRestartExternalAudioVoice,
} from '../playback/PlaybackController';
import {
  computePreview480pDimensions,
  hasPass1ColorWork,
  scaleSourceToBounds,
} from '../webgl/VideoRenderer';
import { buildCurvesRgbaLut, evaluateCurveLut256 } from '../math/curvesLut';
import {
  SPEED_RAMP_PRESETS,
  computeSpeedRampDuration,
  createDefaultSpeedRamp,
  mapLocalTimeToSourceOffset,
} from '../math/speedRamp';
import {
  MAX_KEYFRAME_ZOOM,
  MIN_TIMELINE_PX_PER_SEC,
  assignTimelineLanes,
  bakeAdjustmentLayerIntoClips,
  clampTimelinePxPerSec,
  collectTimelineSnapTargets,
  computeClipAnimationPose,
  computeCropForPreset,
  computeFitTimelinePxPerSec,
  computeFreeLayerBlockBounds,
  computeTimelineTickStepSec,
  computeUniformTileDropIndex,
  computeUniformTileShiftPx,
  computeUniformTileStripLayout,
  createDefaultAudioDucking,
  createDefaultCanvasBackground,
  createDefaultCrop,
  createDefaultMask,
  deleteClipWithJunction,
  encodeEffectPresetsBitmask,
  evaluateClipKeyframes,
  extractKeyframePoseSnapshot,
  findActiveTransitionAtTime,
  findClipAtTime,
  findClipsAffectedByAdjustmentLayer,
  clampSafeSourceSeekTime,
  getClipDuration,
  getEffectiveAdjustmentsAtTime,
  getMissingMediaRefs,
  getTotalTimelineDuration,
  isClipWithBakedEffects,
  keyframePoseToViewportRect,
  matchFilesToMissingMedia,
  mergeAdjustments,
  normalizeProject,
  pasteClipboardItemIntoProject,
  recomputeTimelineStarts,
  reorderVideoClipBlock,
  reorderVideoClips,
  resizeViewportRectFromCorner,
  resolveClipSourceTime,
  resolveEditableKeyframePose,
  resolveEffectiveFrameInterpolation,
  shiftFreeLayersByDelta,
  shiftVideoClipBlockByStep,
  snapMoveSpanToTargets,
  snapTrimSpanToTargets,
  splitAudioClipAtTime,
  splitClipAtPlayhead,
  splitOverlayClipAtTime,
  trimAudioClipFromSnapshot,
  trimClipEdge,
  trimClipFromSnapshot,
  trimOverlaySpan,
  viewportRectToKeyframePose,
} from '../math/timelineOps';

function makeClip(id: string, duration = 4): TimelineClip {
  return {
    id,
    mediaId: 'm1',
    name: 'Clip',
    sourceDuration: duration,
    trimStart: 0,
    trimEnd: duration,
    timelineStart: 0,
    speed: 1,
    speedRamp: createDefaultSpeedRamp(),
    reversed: false,
    isFreezeFrame: false,
    volume: 1,
    muted: false,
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

describe('timelineOps', () => {
  it('splits a clip accurately at playhead, preserving adjustments, animations, and remapping keyframes', () => {
    const c1 = makeClip('c1', 4);
    c1.adjustments.brightness = 25;
    c1.adjustments.hsl.cyan.saturation = 40;
    c1.animation = { inType: 'fade', inDuration: 0.8, outType: 'fade', outDuration: 0.6 };
    c1.keyframes = [
      { id: 'k1', time: 0, zoom: 1, panX: 0, panY: 0, rotationDeg: 0, easing: 'linear' },
      { id: 'k2', time: 3, zoom: 2.5, panX: 0.3, panY: -0.3, rotationDeg: 0, easing: 'linear' },
    ];

    let nextId = 1;
    const res = splitClipAtPlayhead([c1], 'c1', 1.5, () => `c_${++nextId}`);
    expect(res).not.toBeNull();
    expect(res!.clips).toHaveLength(2);

    const [left, right] = res!.clips;
    expect(left.trimStart).toBe(0);
    expect(left.trimEnd).toBeCloseTo(1.5, 4);
    expect(left.timelineStart).toBe(0);
    expect(left.adjustments.brightness).toBe(25);
    expect(left.animation.inType).toBe('fade');
    expect(left.animation.outType).toBe('none');
    expect(evaluateClipKeyframes(left.keyframes, 1.5).zoom).toBeCloseTo(1.75, 2);

    expect(right.trimStart).toBeCloseTo(1.5, 4);
    expect(right.trimEnd).toBe(4);
    expect(right.timelineStart).toBeCloseTo(1.5, 4);
    expect(right.adjustments.hsl.cyan.saturation).toBe(40);
    expect(right.animation.inType).toBe('none');
    expect(right.animation.outType).toBe('fade');
    expect(evaluateClipKeyframes(right.keyframes, 0).zoom).toBeCloseTo(1.75, 2);
    expect(evaluateClipKeyframes(right.keyframes, 1.5).zoom).toBeCloseTo(2.5, 2);
    expect(getTotalTimelineDuration(res!.clips)).toBeCloseTo(4, 4);
  });

  it('rejects split when too close to clip edges (< 0.1s)', () => {
    const c1 = makeClip('c1', 4);
    expect(splitClipAtPlayhead([c1], 'c1', 0.05, () => 'c2')).toBeNull();
    expect(splitClipAtPlayhead([c1], 'c1', 3.95, () => 'c2')).toBeNull();
  });

  it('trims clip edges safely (incremental and snapshot-based) and ripples subsequent clips', () => {
    const c1 = makeClip('c1', 4);
    const c2 = makeClip('c2', 3);
    const initial = recomputeTimelineStarts([c1, c2]);

    const afterStartTrim = trimClipEdge(initial, 'c1', 'start', 1.0);
    expect(afterStartTrim[0].trimStart).toBeCloseTo(1.0, 4);
    expect(getClipDuration(afterStartTrim[0])).toBeCloseTo(3.0, 4);
    expect(afterStartTrim[1].timelineStart).toBeCloseTo(3.0, 4);

    const afterSnapTrim = trimClipFromSnapshot(initial, 'c1', 'end', 0, 4, -1.5);
    expect(afterSnapTrim[0].trimEnd).toBeCloseTo(2.5, 4);
    expect(afterSnapTrim[1].timelineStart).toBeCloseTo(2.5, 4);
  });

  it('evaluates Vegas-style zoom/pan keyframes with linear and smooth easing', () => {
    const kfs = [
      { id: '1', time: 0.5, zoom: 1.0, panX: 0, panY: 0, rotationDeg: 0, easing: 'linear' as const },
      { id: '2', time: 1.5, zoom: 2.0, panX: 0.4, panY: -0.2, rotationDeg: 10, easing: 'linear' as const },
      { id: '3', time: 2.5, zoom: 1.0, panX: 0, panY: 0, rotationDeg: 0, easing: 'ease-in-out' as const },
    ];
    expect(evaluateClipKeyframes(kfs, 0).zoom).toBe(1.0);
    expect(evaluateClipKeyframes(kfs, 1.0).zoom).toBeCloseTo(1.5, 4);
    expect(evaluateClipKeyframes(kfs, 1.0).panX).toBeCloseTo(0.2, 4);
    expect(evaluateClipKeyframes(kfs, 2.0).zoom).toBeCloseTo(1.5, 4);
    expect(evaluateClipKeyframes(kfs, 4.0).zoom).toBe(1.0);
  });

  it('prevents Linear keyframe zoom/axis drift and covers 100% of video edges via direct viewport rect', () => {
    const kfs = [
      { id: 'k0', time: 0, zoom: 1, panX: 0, panY: 0, rotationDeg: 0, easing: 'linear' as const },
      { id: 'k5', time: 5.0, zoom: 2.8, panX: -1.2, panY: 0.9, rotationDeg: 0, easing: 'linear' as const },
    ];
    // Evaluating slightly off exact keyframe timestamp (4.94s within 0.08s snap tolerance) MUST return
    // k5 exact values — never the interpolated lower zoom toward 1x or shifted other axes!
    const editable = resolveEditableKeyframePose(kfs, 4.94);
    expect(editable.activeKf?.id).toBe('k5');
    expect(editable.pose.zoom).toBe(2.8);
    expect(editable.pose.panX).toBe(-1.2);
    expect(editable.pose.panY).toBe(0.9);
    expect(editable.easing).toBe('linear');

    // Edge-to-edge coverage at 4x and 6x zoom (old [-1, 1] clamp only reached part of the frame!)
    for (const z of [2, 4, 6]) {
      const half = 0.5 / z;
      for (const [cx, cy] of [
        [half, half],
        [1 - half, half],
        [half, 1 - half],
        [1 - half, 1 - half],
      ]) {
        const pose = viewportRectToKeyframePose(cx, cy, z, true);
        expect(Math.abs(pose.panX)).toBeCloseTo(z - 1, 3);
        expect(Math.abs(pose.panY)).toBeCloseTo(z - 1, 3);
        const back = keyframePoseToViewportRect(pose);
        expect(back.cx).toBeCloseTo(cx, 3);
        expect(back.cy).toBeCloseTo(cy, 3);
        expect(back.zoom).toBeCloseTo(z, 2);
        // Any linear intermediate frame between 1x and corner-clamped Zx must stay inside [0, 1] x [0, 1] (zero black bars!)
        for (const t of [0.25, 0.5, 0.75, 1.0]) {
          const interp = evaluateClipKeyframes(
            [
              { id: 'a', time: 0, zoom: 1, panX: 0, panY: 0, rotationDeg: 0, easing: 'linear' },
              { id: 'b', time: 1, ...pose, rotationDeg: 0, easing: 'linear' },
            ],
            t,
          );
          const halfT = 0.5 / interp.zoom;
          const cxT = 0.5 - interp.panX / (2 * interp.zoom);
          const cyT = 0.5 + interp.panY / (2 * interp.zoom);
          expect(cxT - halfT).toBeGreaterThanOrEqual(-1e-4);
          expect(cxT + halfT).toBeLessThanOrEqual(1 + 1e-4);
          expect(cyT - halfT).toBeGreaterThanOrEqual(-1e-4);
          expect(cyT + halfT).toBeLessThanOrEqual(1 + 1e-4);
        }
      }
    }

    // Corner handle resizing anchors opposite corner cleanly and stays strictly within [0, 1] x [0, 1]
    const fullRect = keyframePoseToViewportRect({ zoom: 1, panX: 0, panY: 0 });
    for (const corner of ['nw', 'ne', 'sw', 'se'] as const) {
      const targetX = corner === 'nw' || corner === 'sw' ? 0.6 : 0.4;
      const targetY = corner === 'nw' || corner === 'ne' ? 0.6 : 0.4;
      const resized = resizeViewportRectFromCorner(fullRect, corner, targetX, targetY);
      const rRect = keyframePoseToViewportRect(resized);
      expect(rRect.zoom).toBeCloseTo(2.5, 2);
      expect(rRect.left).toBeGreaterThanOrEqual(0);
      expect(rRect.top).toBeGreaterThanOrEqual(0);
      expect(rRect.left + rRect.width).toBeLessThanOrEqual(1 + 1e-4);
      expect(rRect.top + rRect.height).toBeLessThanOrEqual(1 + 1e-4);
    }
  });

  it('trims color adjustment/text overlay spans and evaluates layered adjustments by timestamp', () => {
    const span = trimOverlaySpan(1.0, 2.0, 'start', 0.5);
    expect(span.timelineStart).toBeCloseTo(1.5, 3);
    expect(span.duration).toBeCloseTo(1.5, 3);

    const extended = trimOverlaySpan(1.0, 2.0, 'end', 1.25);
    expect(extended.timelineStart).toBe(1.0);
    expect(extended.duration).toBeCloseTo(3.25, 3);

    const clip = makeClip('c1', 5);
    const layerAdj = createDefaultAdjustments();
    layerAdj.contrast = 30;
    const project: Project = {
      id: 'p1',
      name: 'P',
      createdAt: 0,
      updatedAt: 0,
      aspectRatio: '9:16',
      canvasBackground: createDefaultCanvasBackground(),
      clips: [clip],
      overlayClips: [],
      adjustmentClips: [
        {
          id: 'a1',
          name: 'Cor',
          timelineStart: 1.0,
          duration: 2.0,
          adjustments: layerAdj,
          effectPreset: 'retro-vhs',
          mask: createDefaultMask('adjustment'),
        },
      ],
      audioClips: [],
      textClips: [],
      globalAdjustments: createDefaultAdjustments(),
      globalMask: createDefaultMask('adjustment'),
      hasGlobalAdjustmentLayer: false,
      globalMuted: false,
      exportSettings: { resolution: '1080p', fps: 60, bitratePreset: 'high', customBitrateMbps: 32 },
    };

    const outside = getEffectiveAdjustmentsAtTime(clip, project, 0.4);
    expect(outside.adjustments.contrast).toBe(0);
    expect(outside.effectPreset).toBe('none');

    const inside = getEffectiveAdjustmentsAtTime(clip, project, 2.0);
    expect(inside.adjustments.contrast).toBe(30);
    expect(inside.effectPreset).toBe('retro-vhs');
  });

  it('trims and splits uploaded audio track clips accurately', () => {
    const a: AudioTrackClip = {
      id: 'aud1',
      mediaId: 'm_aud',
      name: 'Musica',
      sourceDuration: 10,
      trimStart: 0,
      trimEnd: 8,
      timelineStart: 1,
      volume: 1,
      muted: false,
      fadeIn: 0.2,
      fadeOut: 0.2,
      beats: [],
      ducking: createDefaultAudioDucking(),
      volumeKeyframes: [],
    };
    const trimmed = trimAudioClipFromSnapshot(a, 'start', 1, 0, 8, 1.5);
    expect(trimmed.timelineStart).toBeCloseTo(2.5, 3);
    expect(trimmed.trimStart).toBeCloseTo(1.5, 3);

    const split = splitAudioClipAtTime([a], 'aud1', 4, () => 'aud2');
    expect(split).not.toBeNull();
    expect(split!.clips).toHaveLength(2);
    expect(split!.clips[0].trimEnd).toBeCloseTo(3, 3);
    expect(split!.clips[1].timelineStart).toBeCloseTo(4, 3);
    expect(split!.clips[1].trimStart).toBeCloseTo(3, 3);
  });

  it('computes centered crop margins for aspect presets', () => {
    const sqFromLandscape = computeCropForPreset(16 / 9, '1:1');
    expect(sqFromLandscape.left).toBeCloseTo(sqFromLandscape.right, 4);
    expect(sqFromLandscape.left).toBeGreaterThan(0.2);
    expect(sqFromLandscape.top).toBe(0);

    const sqFromPortrait = computeCropForPreset(9 / 16, '1:1');
    expect(sqFromPortrait.top).toBeCloseTo(sqFromPortrait.bottom, 4);
    expect(sqFromPortrait.top).toBeGreaterThan(0.2);
    expect(sqFromPortrait.left).toBe(0);
  });

  it('computes fade-in and fade-out animation poses cleanly', () => {
    const c = makeClip('c1', 4);
    c.animation = { inType: 'fade', inDuration: 1.0, outType: 'fade', outDuration: 1.0 };

    expect(computeClipAnimationPose(c, 0).opacity).toBeCloseTo(0, 4);
    expect(computeClipAnimationPose(c, 2.0).opacity).toBeCloseTo(1, 4);
    expect(computeClipAnimationPose(c, 4.0).opacity).toBeCloseTo(0, 4);
  });

  it('merges clip and global adjustments with clamping', () => {
    const clipAdj = createDefaultAdjustments();
    const globalAdj = createDefaultAdjustments();
    clipAdj.brightness = 35;
    globalAdj.brightness = 30;
    globalAdj.contrast = -20;

    const merged = mergeAdjustments(clipAdj, globalAdj, true);
    expect(merged.brightness).toBe(50);
    expect(merged.contrast).toBe(-20);
  });
});

describe('curvesLut', () => {
  it('produces exact linear identity LUT for default curves', () => {
    const curves = createDefaultCurves();
    const rgba = buildCurvesRgbaLut(curves);
    expect(rgba).toHaveLength(256 * 4);
    for (let i = 0; i < 256; i++) {
      expect(rgba[i * 4 + 0]).toBe(i);
      expect(rgba[i * 4 + 1]).toBe(i);
      expect(rgba[i * 4 + 2]).toBe(i);
      expect(rgba[i * 4 + 3]).toBe(255);
    }
  });

  it('keeps S-curve monotonic and bounded in [0..255]', () => {
    const lut = evaluateCurveLut256([
      { x: 0, y: 0 },
      { x: 0.25, y: 0.15 },
      { x: 0.75, y: 0.85 },
      { x: 1, y: 1 },
    ]);
    expect(lut[0]).toBe(0);
    expect(lut[255]).toBe(255);
    for (let i = 1; i < 256; i++) {
      expect(lut[i]).toBeGreaterThanOrEqual(lut[i - 1]);
      expect(lut[i]).toBeLessThanOrEqual(255);
    }
  });
});

describe('VideoExporter dimensions and bitrate', () => {
  it('computes even 1080p dimensions for portrait and landscape aspects', () => {
    expect(computeExportDimensions(9 / 16, '1080p')).toEqual({ width: 1080, height: 1920 });
    expect(computeExportDimensions(16 / 9, '1080p')).toEqual({ width: 1920, height: 1080 });
    expect(computeExportDimensions(1, '720p')).toEqual({ width: 720, height: 720 });
  });

  it('computes high-bitrate targets for 1080p 60fps and estimates size', () => {
    const highSettings = {
      resolution: '1080p' as const,
      fps: 60 as const,
      bitratePreset: 'high' as const,
      customBitrateMbps: 32,
    };
    expect(getBitrateBps(highSettings)).toBe(32_000_000);
    expect(estimateExportSizeMB(8, highSettings)).toBeGreaterThan(30);
  });
});

describe('Speed Ramps, Transitions, Reverse, Freeze Frame, Reorder & Masks', () => {
  it('computes exact analytical speed ramp durations and monotonic source mapping', () => {
    const hero = SPEED_RAMP_PRESETS.find((p) => p.id === 'hero')!;
    const ramp = { enabled: true, preset: hero.id, points: hero.points };
    const totalDur = computeSpeedRampDuration(6.0, 1, ramp);
    expect(totalDur).toBeGreaterThan(6.0); // Hero preset slows down in the middle

    const startMap = mapLocalTimeToSourceOffset(0, 6.0, 1, ramp);
    const midMap = mapLocalTimeToSourceOffset(totalDur * 0.5, 6.0, 1, ramp);
    const endMap = mapLocalTimeToSourceOffset(totalDur, 6.0, 1, ramp);

    expect(startMap.sourceOffset).toBeCloseTo(0, 4);
    expect(midMap.sourceOffset).toBeGreaterThan(1.5);
    expect(midMap.sourceOffset).toBeLessThan(4.5);
    expect(midMap.instantSpeed).toBeLessThan(0.6);
    expect(endMap.sourceOffset).toBeCloseTo(6.0, 3);
  });

  it('resolves reversed clips backwards and freeze frames statically', () => {
    const rev = makeClip('rev', 5);
    rev.reversed = true;
    expect(resolveClipSourceTime(rev, 0).sourceTime).toBeCloseTo(5, 3);
    expect(resolveClipSourceTime(rev, 2).sourceTime).toBeCloseTo(3, 3);
    expect(resolveClipSourceTime(rev, 5).sourceTime).toBeCloseTo(0, 3);

    const freeze = makeClip('frz', 3);
    freeze.isFreezeFrame = true;
    expect(resolveClipSourceTime(freeze, 1.8).sourceTime).toBe(0);
  });

  it('finds active cut transitions centered on boundary and reorders clips cleanly', () => {
    const c1 = makeClip('c1', 4);
    c1.transitionOut = { type: 'dissolve', duration: 0.8 };
    const c2 = makeClip('c2', 3);
    const c3 = makeClip('c3', 2);
    const clips = recomputeTimelineStarts([c1, c2, c3]);

    const mid = findActiveTransitionAtTime(clips, 4.0);
    expect(mid).not.toBeNull();
    expect(mid!.progress).toBeCloseTo(0.5, 3);
    expect(mid!.outgoingClip.id).toBe('c1');
    expect(mid!.incomingClip.id).toBe('c2');
    expect(findActiveTransitionAtTime(clips, 2.0)).toBeNull();

    const reordered = reorderVideoClips(clips, 2, 0);
    expect(reordered.map((c) => c.id)).toEqual(['c3', 'c1', 'c2']);
    expect(reordered[0].timelineStart).toBe(0);
    expect(reordered[1].timelineStart).toBeCloseTo(2, 3);
    expect(reordered[2].timelineStart).toBeCloseTo(6, 3);
  });

  it('resolves Lightroom mask hierarchy (layer > clip > global)', () => {
    const clip = makeClip('c1', 4);
    clip.mask = { ...createDefaultMask('adjustment'), type: 'radial', feather: 40 };
    const project: Project = {
      id: 'p_mask',
      name: 'Mask',
      createdAt: 0,
      updatedAt: 0,
      aspectRatio: '9:16',
      canvasBackground: createDefaultCanvasBackground(),
      clips: [clip],
      overlayClips: [],
      adjustmentClips: [],
      audioClips: [],
      textClips: [],
      globalAdjustments: createDefaultAdjustments(),
      globalMask: { ...createDefaultMask('adjustment'), type: 'linear' },
      hasGlobalAdjustmentLayer: false,
      globalMuted: false,
      exportSettings: { resolution: '1080p', fps: 60, bitratePreset: 'high', customBitrateMbps: 32 },
    };
    expect(getEffectiveAdjustmentsAtTime(clip, project, 1.0).mask?.type).toBe('radial');

    clip.mask = createDefaultMask('adjustment'); // none -> falls back to globalMask
    expect(getEffectiveAdjustmentsAtTime(clip, project, 1.0).mask?.type).toBe('linear');
  });
});

describe('Beat Detection & Auto-Ducking', () => {
  it('detects synthetic 120 BPM kick track accurately', () => {
    const sr = 22050;
    const durSec = 6;
    const pcm = new Float32Array(sr * durSec);
    // 120 BPM = beat every 0.5s with a sharp 70Hz kick transient
    for (let beatIdx = 0; beatIdx < durSec * 2; beatIdx++) {
      const startSample = Math.round(beatIdx * 0.5 * sr);
      for (let i = 0; i < Math.round(sr * 0.08); i++) {
        if (startSample + i < pcm.length) {
          const env = Math.exp(-i / (sr * 0.02));
          pcm[startSample + i] = Math.sin((2 * Math.PI * 70 * i) / sr) * env * 0.9;
        }
      }
    }
    const res = detectBeatsFromPcm(pcm, sr, 'medium');
    expect(res.beats.length).toBeGreaterThanOrEqual(8);
    expect(res.bpm).toBeGreaterThanOrEqual(115);
    expect(res.bpm).toBeLessThanOrEqual(125);
  });

  it('ducks music gain during speech bursts and respects volume keyframes', () => {
    const fps = 20;
    // 3 seconds: silent [0..1s], loud speech [1..2s], silent [2..3s]
    const rms = new Float32Array(fps * 3);
    for (let i = 20; i < 40; i++) rms[i] = 0.25;

    const cfg = {
      enabled: true,
      reductionPct: 75,
      threshold: 0.08,
      attackSec: 0.1,
      releaseSec: 0.2,
    };
    const duckEnv = computeDuckingGainEnvelope(
      { fps, rms },
      cfg.reductionPct,
      cfg.threshold,
      cfg.attackSec,
      cfg.releaseSec,
    )!;
    expect(duckEnv[5]).toBeCloseTo(1.0, 2); // before speech
    expect(duckEnv[35]).toBeLessThan(0.4); // during speech (~0.25)
    expect(duckEnv[58]).toBeGreaterThan(0.85); // recovered after speech

    const audioClip: AudioTrackClip = {
      id: 'a1',
      mediaId: 'ma',
      name: 'BGM',
      sourceDuration: 5,
      trimStart: 0,
      trimEnd: 3,
      timelineStart: 0,
      volume: 1.0,
      muted: false,
      fadeIn: 0,
      fadeOut: 0,
      beats: [],
      ducking: cfg,
      volumeKeyframes: [
        { id: 'k1', time: 0, volume: 0.5 },
        { id: 'k2', time: 1.0, volume: 1.0 },
      ],
    };

    const gStart = evaluateAudioClipGainAtTime(audioClip, 0.0, duckEnv, fps);
    const gSpeech = evaluateAudioClipGainAtTime(audioClip, 1.75, duckEnv, fps);
    expect(gStart).toBeCloseTo(0.5, 2);
    expect(gSpeech).toBeLessThan(0.4);
  });
});

describe('480p Live Preview Engine & Pass 1 Fast-Path', () => {
  it('caps live preview canvas strictly to 480p (short<=480, long<=854) across all aspect ratios', () => {
    expect(computePreview480pDimensions(9 / 16)).toEqual({ width: 480, height: 854 });
    expect(computePreview480pDimensions(16 / 9)).toEqual({ width: 854, height: 480 });
    expect(computePreview480pDimensions(1)).toEqual({ width: 480, height: 480 });
    expect(computePreview480pDimensions(4 / 5)).toEqual({ width: 480, height: 600 });
    // Even on a huge 4K desktop viewport, never exceeds 480p
    const bigDesktop = computePreview480pDimensions(9 / 16, 1200, 2100);
    expect(bigDesktop.width).toBeLessThanOrEqual(480);
    expect(bigDesktop.height).toBeLessThanOrEqual(854);
    // On a smaller CSS box, doesn't supersample past screen pixels
    const smallPhone = computePreview480pDimensions(9 / 16, 360, 640);
    expect(smallPhone).toEqual({ width: 360, height: 640 });
  });

  it('downscales 4K source frames to 480p FBO bounds during live preview while keeping 1080p for export', () => {
    expect(scaleSourceToBounds(3840, 2160, 480, 854)).toEqual({ width: 854, height: 480 });
    expect(scaleSourceToBounds(2160, 3840, 480, 854)).toEqual({ width: 480, height: 854 });
    expect(scaleSourceToBounds(3840, 2160, 1080, 1920)).toEqual({ width: 1920, height: 1080 });
  });

  it('skips Pass 1 heavy color shader math when clip has default adjustments and no mask', () => {
    const def = createDefaultAdjustments();
    expect(hasPass1ColorWork(def, createDefaultMask('adjustment'))).toBe(false);

    const graded = createDefaultAdjustments();
    graded.exposure = 10;
    expect(hasPass1ColorWork(graded)).toBe(true);

    const masked = { ...createDefaultMask('adjustment'), type: 'radial' as const };
    expect(hasPass1ColorWork(def, masked)).toBe(true);
  });
});

describe('Varispeed Audio Pitch Shifting & Speed Ramp Pitch Curve', () => {
  function measureFreqHz(samples: Float32Array, sr: number, startSec: number, endSec: number): number {
    const s0 = Math.max(0, Math.floor(startSec * sr));
    const s1 = Math.min(samples.length - 1, Math.floor(endSec * sr));
    let risingCrossings = 0;
    for (let i = s0 + 1; i <= s1; i++) {
      if (samples[i - 1] <= 0 && samples[i] > 0) risingCrossings++;
    }
    return risingCrossings / Math.max(1e-4, (s1 - s0) / sr);
  }

  it('shifts pitch down when slow (0.5x -> 220Hz grave) and up when fast (2.0x -> 880Hz agudo)', () => {
    const sr = 48000;
    const dur = 2.0;
    const src = new Float32Array(sr * dur);
    for (let i = 0; i < src.length; i++) {
      src[i] = Math.sin((2 * Math.PI * 440 * i) / sr);
    }

    const slow = resamplePcmVarispeed({
      srcChannels: [src],
      srcSampleRate: sr,
      outSampleRate: sr,
      trimStart: 0,
      trimEnd: dur,
      speed: 0.5,
    });
    expect(slow.duration).toBeCloseTo(4.0, 2);
    const slowHz = measureFreqHz(slow.channels[0], sr, 0.5, 3.5);
    expect(slowHz).toBeGreaterThan(216);
    expect(slowHz).toBeLessThan(224);

    const fast = resamplePcmVarispeed({
      srcChannels: [src],
      srcSampleRate: sr,
      outSampleRate: sr,
      trimStart: 0,
      trimEnd: dur,
      speed: 2.0,
    });
    expect(fast.duration).toBeCloseTo(1.0, 2);
    const fastHz = measureFreqHz(fast.channels[0], sr, 0.1, 0.9);
    expect(fastHz).toBeGreaterThan(872);
    expect(fastHz).toBeLessThan(888);
  });

  it('produces a continuous pitch curve matching a Speed Ramp (0.5x grave -> 2.0x agudo) and supports reverse', async () => {
    const sr = 48000;
    const dur = 2.0;
    const src = new Float32Array(sr * dur);
    for (let i = 0; i < src.length; i++) {
      src[i] = Math.sin((2 * Math.PI * 440 * i) / sr);
    }

    const ramp = {
      enabled: true,
      preset: 'custom' as const,
      points: [
        { t: 0, speed: 0.5 },
        { t: 1, speed: 2.0 },
      ],
    };

    const res = resamplePcmVarispeed({
      srcChannels: [src],
      srcSampleRate: sr,
      outSampleRate: sr,
      trimStart: 0,
      trimEnd: dur,
      speed: 1,
      speedRamp: ramp,
    });

    const expectedDur = computeSpeedRampDuration(dur, 1, ramp);
    expect(res.duration).toBeCloseTo(expectedDur, 2);

    const startHz = measureFreqHz(res.channels[0], sr, 0.05, 0.25);
    const midHz = measureFreqHz(res.channels[0], sr, expectedDur * 0.45, expectedDur * 0.6);
    const endHz = measureFreqHz(res.channels[0], sr, expectedDur - 0.2, expectedDur - 0.02);

    expect(startHz).toBeLessThan(280); // starts slow & grave (~220Hz)
    expect(midHz).toBeGreaterThan(startHz + 100); // rises continuously
    expect(endHz).toBeGreaterThan(740); // finishes fast & agudo (~880Hz)

    // Verify reversed waveform ramp reads backwards accurately
    const linearRamp = new Float32Array(sr);
    for (let i = 0; i < sr; i++) linearRamp[i] = i / sr;
    const revRes = resamplePcmVarispeed({
      srcChannels: [linearRamp],
      srcSampleRate: sr,
      outSampleRate: sr,
      trimStart: 0,
      trimEnd: 1.0,
      speed: 1,
      reversed: true,
    });
    expect(revRes.channels[0][10]).toBeGreaterThan(0.95);
    expect(revRes.channels[0][revRes.channels[0].length - 10]).toBeLessThan(0.05);

    // Verify decelerating Speed Ramp (2.0x -> 0.25x): pitch & speed drop smoothly from ~880Hz down to ~110Hz!
    const decelRamp = {
      enabled: true,
      preset: 'custom' as const,
      points: [
        { t: 0, speed: 2.0 },
        { t: 1, speed: 0.25 },
      ],
    };
    const decelRes = resamplePcmVarispeed({
      srcChannels: [src],
      srcSampleRate: sr,
      outSampleRate: sr,
      trimStart: 0,
      trimEnd: dur,
      speed: 1,
      speedRamp: decelRamp,
    });
    const decelDur = computeSpeedRampDuration(dur, 1, decelRamp);
    expect(decelRes.duration).toBeCloseTo(decelDur, 2);
    const dStartHz = measureFreqHz(decelRes.channels[0], sr, 0.04, 0.24);
    const dMidHz = measureFreqHz(decelRes.channels[0], sr, decelDur * 0.4, decelDur * 0.6);
    const dEndHz = measureFreqHz(decelRes.channels[0], sr, decelDur - 0.35, decelDur - 0.05);
    expect(dStartHz).toBeGreaterThan(680);
    expect(dMidHz).toBeLessThan(dStartHz - 180);
    expect(dEndHz).toBeLessThan(175);

    // Verify encodePcmToWavBlob & buildSilentWavBlob produce valid RIFF/WAVE PCM16 headers & exact byte sizes
    const wavBlob = encodePcmToWavBlob(decelRes.channels, sr);
    expect(wavBlob.type).toBe('audio/wav');
    expect(wavBlob.size).toBe(44 + decelRes.channels[0].length * 2);
    const wavBytes = new Uint8Array(await wavBlob.arrayBuffer());
    expect(String.fromCharCode(...wavBytes.subarray(0, 4))).toBe('RIFF');
    expect(String.fromCharCode(...wavBytes.subarray(8, 12))).toBe('WAVE');
    expect(String.fromCharCode(...wavBytes.subarray(12, 16))).toBe('fmt ');
    expect(String.fromCharCode(...wavBytes.subarray(36, 40))).toBe('data');
    expect(buildSilentWavBlob(0.05, 22050).size).toBeGreaterThan(1000);
  });
});

describe('Missing Media Catalog & Relink Matching', () => {
  it('detects missing streaming media with preserved metadata and auto-matches files by name or size', () => {
    const c1 = makeClip('c1', 480);
    c1.mediaId = 'med_4k';
    const c2 = makeClip('c2', 120);
    c2.mediaId = 'med_4k'; // second cut referencing same 4K match video!

    const project: Project = {
      id: 'p_tt',
      name: 'Partida Tenis de Mesa',
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      aspectRatio: '9:16',
      canvasBackground: createDefaultCanvasBackground(),
      clips: [c1, c2],
      overlayClips: [],
      adjustmentClips: [],
      audioClips: [],
      textClips: [],
      globalAdjustments: createDefaultAdjustments(),
      globalMask: createDefaultMask('adjustment'),
      hasGlobalAdjustmentLayer: false,
      globalMuted: false,
      exportSettings: { resolution: '1080p', fps: 60, bitratePreset: 'high', customBitrateMbps: 32 },
      mediaCatalog: {
        med_4k: {
          id: 'med_4k',
          kind: 'video',
          name: 'Partida Final',
          fileName: 'IMG_4821.MOV',
          duration: 492,
          sizeBytes: 3_200_000_000,
          lastModified: 1733350000000,
          width: 3840,
          height: 2160,
          persistedInDb: false,
          thumbnail: 'data:image/jpeg;base64,abc',
        },
      },
    };

    const missing = getMissingMediaRefs(project, {});
    expect(missing).toHaveLength(1);
    expect(missing[0].usageCount).toBe(2);
    expect(missing[0].meta.fileName).toBe('IMG_4821.MOV');
    expect(missing[0].meta.sizeBytes).toBe(3_200_000_000);
    expect(missing[0].meta.duration).toBe(492);
    expect(missing[0].meta.thumbnail).toBe('data:image/jpeg;base64,abc');

    // Matches even if iOS renames the file, via exact byte size!
    const matchedBySize = matchFilesToMissingMedia(
      [{ name: 'renamed_video.mov', size: 3_200_000_000, lastModified: 1733350000000 }],
      missing,
    );
    expect(matchedBySize).toEqual([{ mediaId: 'med_4k', fileIndex: 0 }]);

    // Once relinked in mediaMap, zero missing items remain!
    const afterRelink = getMissingMediaRefs(project, {
      med_4k: {
        id: 'med_4k',
        kind: 'video',
        name: 'Partida Final',
        blob: new Blob(),
        objectUrl: 'blob:ok',
        duration: 492,
        width: 3840,
        height: 2160,
        sizeBytes: 3_200_000_000,
        thumbnails: [],
      },
    });
    expect(afterRelink).toHaveLength(0);
  });
});

describe('Direct Hardware 60fps Video Routing', () => {
  it('routes raw/basic-graded/keyframed playback to zero-copy Direct Hardware <video> and switches to WebGL2 for advanced shaders', () => {
    const clip = makeClip('c1', 6);
    const project: Project = {
      id: 'p_hw',
      name: 'HW',
      createdAt: 0,
      updatedAt: 0,
      aspectRatio: '9:16',
      canvasBackground: createDefaultCanvasBackground(),
      clips: [clip],
      overlayClips: [],
      adjustmentClips: [],
      audioClips: [],
      textClips: [],
      globalAdjustments: createDefaultAdjustments(),
      globalMask: createDefaultMask('adjustment'),
      hasGlobalAdjustmentLayer: false,
      globalMuted: false,
      exportSettings: { resolution: '1080p', fps: 60, bitratePreset: 'high', customBitrateMbps: 32 },
    };
    const neutralPose = computeClipAnimationPose(clip, 1.0);
    const defAdj = createDefaultAdjustments();

    // Ungraded clip with zoom keyframes -> Direct Hardware 60fps!
    expect(
      canUseDirectHardwareVideo({
        clip,
        project,
        adjustments: defAdj,
        effectPreset: 'none',
        pose: neutralPose,
        hasActiveTransition: false,
        hasActiveOverlays: false,
        bypassAdjustments: false,
        isPlaying: true,
      }),
    ).toBe(true);

    // Basic brightness/contrast/temp/vignette/fade adjustments -> real-time WebGL2 when Auto (so effects show on iOS!)
    // or Direct Hardware 60fps when Turbo Mode / Bypass is enabled
    const basicAdj = createDefaultAdjustments();
    basicAdj.brightness = 15;
    basicAdj.contrast = 20;
    basicAdj.temp = 18;
    basicAdj.vignette = -25;
    expect(hasWebGlOnlyAdjustments(basicAdj, 'none')).toBe(false);
    expect(buildDirectHardwareCssFilter(basicAdj, false)).toContain('brightness(');
    expect(buildDirectHardwareCssFilter(basicAdj, false)).toContain('contrast(');
    expect(buildDirectColorOverlayCss(basicAdj, false).opacity).toBeGreaterThan(0);
    expect(buildDirectVignetteCss(basicAdj, false).opacity).toBe(1);
    expect(
      canUseDirectHardwareVideo({
        clip,
        project,
        adjustments: basicAdj,
        effectPreset: 'none',
        pose: neutralPose,
        hasActiveTransition: false,
        hasActiveOverlays: false,
        bypassAdjustments: false,
        isPlaying: true,
        turboMode: false,
      }),
    ).toBe(false);
    expect(
      canUseDirectHardwareVideo({
        clip,
        project,
        adjustments: basicAdj,
        effectPreset: 'none',
        pose: neutralPose,
        hasActiveTransition: false,
        hasActiveOverlays: false,
        bypassAdjustments: false,
        isPlaying: true,
        turboMode: true,
      }),
    ).toBe(true);

    // Effects, Color/Lighting adjustments, Curves, HSL, Color Wheels & Masks render in real-time WebGL2
    // during BOTH playback and pause (Turbo Mode or Bypass lets user force Direct Hardware 60fps)
    const heavyColorAdj = createDefaultAdjustments();
    heavyColorAdj.sharpen = 35;
    heavyColorAdj.clarity = 28;
    heavyColorAdj.hsl.green.saturation = 45;
    heavyColorAdj.hsl.blue.luminance = -20;
    heavyColorAdj.curves.master = [
      { x: 0, y: 0 },
      { x: 0.25, y: 0.18 },
      { x: 0.75, y: 0.85 },
      { x: 1, y: 1 },
    ];
    heavyColorAdj.colorWheels.midtones = { x: 0.35, y: 0.15, luma: 12 };
    const adjMask = { ...createDefaultMask('adjustment'), type: 'radial' as const };
    expect(
      canUseDirectHardwareVideo({
        clip,
        project,
        adjustments: heavyColorAdj,
        effectPreset: 'cinema-glow',
        mask: adjMask,
        pose: neutralPose,
        hasActiveTransition: false,
        hasActiveOverlays: false,
        bypassAdjustments: false,
        isPlaying: true,
        turboMode: false,
      }),
    ).toBe(false);
    expect(
      canUseDirectHardwareVideo({
        clip,
        project,
        adjustments: heavyColorAdj,
        effectPreset: 'cinema-glow',
        mask: adjMask,
        pose: neutralPose,
        hasActiveTransition: false,
        hasActiveOverlays: false,
        bypassAdjustments: true,
        isPlaying: true,
        turboMode: false,
      }),
    ).toBe(true);
    expect(
      canUseDirectHardwareVideo({
        clip,
        project,
        adjustments: defAdj,
        effectPreset: 'none',
        effectPresets: ['retro-vhs'],
        pose: neutralPose,
        hasActiveTransition: false,
        hasActiveOverlays: false,
        bypassAdjustments: false,
        isPlaying: true,
        turboMode: false,
      }),
    ).toBe(false);
    expect(
      canUseDirectHardwareVideo({
        clip,
        project,
        adjustments: heavyColorAdj,
        effectPreset: 'cinema-glow',
        mask: adjMask,
        pose: neutralPose,
        hasActiveTransition: false,
        hasActiveOverlays: false,
        bypassAdjustments: false,
        isPlaying: false,
        turboMode: false,
      }),
    ).toBe(false);

    const fullCss = buildDirectHardwareCssFilter(heavyColorAdj, false, 0, 'cinema-glow');
    expect(fullCss).toContain('brightness(');
    expect(fullCss).toContain('contrast(');
    expect(fullCss).toContain('saturate(');
    expect(
      buildDirectHardwareCssFilter(heavyColorAdj, false, 0, 'cinema-glow', { lightMode: true }),
    ).toBe('none');

    // Pure-alpha normal compositing overlay (NO slow soft-light/lighten off-screen CoreAnimation readback!)
    const ovCss = buildDirectColorOverlayCss(heavyColorAdj, false, 'cinema-glow', true);
    expect(ovCss.mixBlendMode).toBe('normal');
    expect(ovCss.opacity).toBeGreaterThan(0);

    // Cutout Mask or Blur BG -> WebGL2 in Auto mode, OR forced Direct Hardware 60fps in Turbo mode!
    const cutoutMask = { ...createDefaultMask('cutout'), type: 'radial' as const };
    expect(
      canUseDirectHardwareVideo({
        clip,
        project,
        adjustments: defAdj,
        effectPreset: 'none',
        mask: cutoutMask,
        pose: neutralPose,
        hasActiveTransition: false,
        hasActiveOverlays: false,
        bypassAdjustments: false,
        isPlaying: true,
        turboMode: false,
      }),
    ).toBe(false);

    expect(
      canUseDirectHardwareVideo({
        clip,
        project,
        adjustments: defAdj,
        effectPreset: 'none',
        mask: cutoutMask,
        pose: neutralPose,
        hasActiveTransition: false,
        hasActiveOverlays: false,
        bypassAdjustments: false,
        isPlaying: true,
        turboMode: true,
      }),
    ).toBe(true);

    project.canvasBackground = { ...createDefaultCanvasBackground(), mode: 'blur' };
    expect(
      canUseDirectHardwareVideo({
        clip,
        project,
        adjustments: defAdj,
        effectPreset: 'none',
        pose: neutralPose,
        hasActiveTransition: false,
        hasActiveOverlays: false,
        bypassAdjustments: false,
        isPlaying: true,
      }),
    ).toBe(false);
  });
});

describe('Zero-Stutter Cut Continuity & Standby Lookahead', () => {
  it('detects contiguous same-file splits for 0ms zero-swap cuts and rejects gaps, reversals, freeze frames, or different files', () => {
    const partA = makeClip('a', 10);
    partA.mediaId = 'match_4k';
    partA.trimStart = 0;
    partA.trimEnd = 4.0;

    const partB = makeClip('b', 10);
    partB.mediaId = 'match_4k';
    partB.trimStart = 4.0;
    partB.trimEnd = 8.0;
    partB.speed = 0.5; // slow-mo on part 2 is still contiguous in source!
    partB.adjustments.contrast = 25;

    expect(isContiguousVideoCut(partA, partB)).toBe(true);

    // Trimmed gap (cut out dead time between rallies) -> NOT contiguous, needs standby swap + pre-roll
    const rally2 = makeClip('r2', 60);
    rally2.mediaId = 'match_4k';
    rally2.trimStart = 22.0;
    rally2.trimEnd = 30.0;
    expect(isContiguousVideoCut(partB, rally2)).toBe(false);

    // Different file -> NOT contiguous
    const otherFile = makeClip('other', 10);
    otherFile.mediaId = 'camera_2';
    otherFile.trimStart = 4.0;
    otherFile.trimEnd = 8.0;
    expect(isContiguousVideoCut(partA, otherFile)).toBe(false);

    // Reversed or freeze frame -> NOT contiguous
    expect(isContiguousVideoCut(partA, { ...partB, reversed: true })).toBe(false);
    expect(isContiguousVideoCut({ ...partA, reversed: true }, partB)).toBe(false);
    expect(isContiguousVideoCut(partA, { ...partB, isFreezeFrame: true })).toBe(false);
  });

  it('skips contiguous splits during lookahead so standbyVideo pre-stages the NEXT real non-contiguous cut', () => {
    const c1 = { ...makeClip('c1', 60), mediaId: 'm1', trimStart: 0, trimEnd: 2 };
    const c2 = { ...makeClip('c2', 60), mediaId: 'm1', trimStart: 2, trimEnd: 4 };
    const c3 = { ...makeClip('c3', 60), mediaId: 'm1', trimStart: 4, trimEnd: 6 };
    const c4 = { ...makeClip('c4', 60), mediaId: 'm1', trimStart: 18, trimEnd: 24 };
    const c5 = { ...makeClip('c5', 20), mediaId: 'm2', trimStart: 0, trimEnd: 5 };

    const clips = [c1, c2, c3, c4, c5];

    // Playing c1: c2 & c3 are contiguous splits -> standby must look ahead directly to c4 (index 3)!
    const jumpFromC1 = findNextJumpClip(clips, 0);
    expect(jumpFromC1).not.toBeNull();
    expect(jumpFromC1?.clip.id).toBe('c4');
    expect(jumpFromC1?.index).toBe(3);

    // Playing c4: next clip is different file c5 (index 4)
    const jumpFromC4 = findNextJumpClip(clips, 3);
    expect(jumpFromC4?.clip.id).toBe('c5');
    expect(jumpFromC4?.index).toBe(4);

    // Only contiguous splits remaining -> returns null (no standby swap needed!)
    expect(findNextJumpClip([c1, c2, c3], 0)).toBeNull();
  });

  it('pre-stages jump cuts 160ms early with a short 220ms pre-roll runway (no dual-4K60 decoder saturation) and steers standby rate via PLL', () => {
    // Jump to 45.0s inside a 4K match video at 1x speed -> stages 0.16s early (44.84s) with 0.22s pre-roll window
    const stage1x = computePrerollStageTime(45.0, 1.0, false, 55.0);
    expect(stage1x.stageTime).toBeCloseTo(44.84, 2);
    expect(stage1x.prerollWindowSec).toBeCloseTo(0.22, 2);
    expect(stage1x.hasLongLead).toBe(true);

    // Jump to 45.0s at 0.5x slow-mo -> scales lead by 0.5x (0.08s -> 44.92s)
    const stageHalf = computePrerollStageTime(45.0, 0.5, false, 55.0);
    expect(stageHalf.stageTime).toBeCloseTo(44.92, 3);
    expect(stageHalf.hasLongLead).toBe(true);

    // Jump to a clip starting at 0:00 -> stages at 0.001s with short 85ms wake-up window
    const stageZero = computePrerollStageTime(0, 1.0, false, 10.0);
    expect(stageZero.stageTime).toBeCloseTo(0.001, 3);
    expect(stageZero.prerollWindowSec).toBeCloseTo(0.085, 3);
    expect(stageZero.hasLongLead).toBe(false);

    // PLL rate controller:
    // Ideal at remaining=0.25s before trimStart=45.0s (1x) is 44.75s.
    // If iOS decoder woke up slow (currently at 44.55s -> 0.20s behind), speeds up cleanly without seeking!
    const catchUpRate = computePrerollPlaybackRate(44.55, 45.0, 0.25, 1.0);
    expect(catchUpRate).toBeGreaterThan(1.3);
    expect(catchUpRate).toBeLessThanOrEqual(1.65);

    // If decoder woke up fast (currently at 44.85s -> 0.10s ahead), brakes smoothly!
    const brakeRate = computePrerollPlaybackRate(44.85, 45.0, 0.25, 1.0);
    expect(brakeRate).toBeLessThan(0.85);
    expect(brakeRate).toBeGreaterThanOrEqual(0.55);

    // On iOS/WebKit (`skipLead = true`), pre-stages paused directly at trimStart with no muted pre-roll window!
    const stageIosDirect = computePrerollStageTime(5.0, 1.0, false, 10.0, true);
    expect(stageIosDirect.stageTime).toBe(5.0);
    expect(stageIosDirect.prerollWindowSec).toBe(0);
    expect(stageIosDirect.hasLongLead).toBe(false);

    // Inside final 40ms before the cut -> locks cleanly onto exact targetRate!
    expect(computePrerollPlaybackRate(44.95, 45.0, 0.03, 1.0)).toBe(1.0);
  });

  it('moves playhead to exact junction point when deleting a middle, first, last, or sole clip', () => {
    const clips = recomputeTimelineStarts([
      { ...makeClip('a', 4), transitionOut: { type: 'dissolve', duration: 0.5 } },
      makeClip('b', 5),
      makeClip('c', 6),
    ]);

    // Delete middle clip B (4..9) -> A (0..4) and C (4..10) join at exact t = 4.0s!
    const midRes = deleteClipWithJunction(clips, 'b');
    expect(midRes).not.toBeNull();
    expect(midRes!.clips.map((c) => c.id)).toEqual(['a', 'c']);
    expect(midRes!.clips[1].timelineStart).toBeCloseTo(4.0, 4);
    expect(midRes!.junctionTime).toBeCloseTo(4.0, 4);

    // Delete first clip A -> next clip becomes index 0 at t = 0
    const firstRes = deleteClipWithJunction(midRes!.clips, 'a');
    expect(firstRes!.junctionTime).toBe(0);
    expect(firstRes!.clips[0].id).toBe('c');

    // Delete last clip C from [a, c] -> lands cleanly at end of A (t = 4.0s) and clears dangling transitionOut
    const lastRes = deleteClipWithJunction(midRes!.clips, 'c');
    expect(lastRes!.junctionTime).toBeCloseTo(4.0, 4);
    expect(lastRes!.clips[0].transitionOut).toBeUndefined();

    // Delete sole remaining clip -> t = 0
    const soleRes = deleteClipWithJunction(firstRes!.clips, 'c');
    expect(soleRes!.clips).toHaveLength(0);
    expect(soleRes!.junctionTime).toBe(0);
  });
});

describe('Zero-RAM MP4 & Apple QuickTime .MOV Audio Extractor', () => {
  function makeBox(type: string, payload: Uint8Array, useLargeSize = false): Uint8Array {
    const hdrSize = useLargeSize ? 16 : 8;
    const total = hdrSize + payload.byteLength;
    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    if (useLargeSize) {
      dv.setUint32(0, 1, false);
      dv.setUint32(8, Math.floor(total / 4294967296), false);
      dv.setUint32(12, total >>> 0, false);
    } else {
      dv.setUint32(0, total, false);
    }
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(payload, hdrSize);
    return out;
  }

  function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
    const len = parts.reduce((acc, p) => acc + p.byteLength, 0);
    const out = new Uint8Array(new ArrayBuffer(len));
    let pos = 0;
    for (const p of parts) {
      out.set(p, pos);
      pos += p.byteLength;
    }
    return out;
  }

  it('parses Apple QuickTime .MOV stsd v1 (wave->esds) + 64-bit co64 + largesize mdat and extracts only requested clip ADTS range', async () => {
    // 1. Build fake mdat with 4 AAC frames (each 10 bytes) separated by large video bytes
    const mdatPayload = new Uint8Array(200);
    const aacPayloads = [
      new Uint8Array([0x21, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]),
      new Uint8Array([0x21, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18]),
      new Uint8Array([0x21, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28]),
      new Uint8Array([0x21, 0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38]),
    ];
    // FTYP = 16B, MDAT (largesize=16B header) -> mdatPayload starts at file offset 32
    const ftyp = makeBox('ftyp', new Uint8Array([0x71, 0x74, 0x20, 0x20, 0, 0, 0, 0]));
    const mdatHeaderStart = ftyp.byteLength; // 16
    const mdatDataStart = mdatHeaderStart + 16; // 32
    const chunkOffsets = [mdatDataStart + 10, mdatDataStart + 60, mdatDataStart + 110, mdatDataStart + 160];
    for (let i = 0; i < 4; i++) {
      mdatPayload.set(aacPayloads[i], chunkOffsets[i] - mdatDataStart);
    }
    const mdat = makeBox('mdat', mdatPayload, true); // 64-bit largesize box!

    // 2. Build esds with AudioSpecificConfig = 0x11 0x90 (AAC-LC=2, 48000Hz idx=3, stereo ch=2)
    const esdsPayload = new Uint8Array([
      0, 0, 0, 0, // FullBox version/flags
      0x03, 23, 0, 1, 0, // ES_Descriptor
      0x04, 15, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, // DecoderConfigDescriptor
      0x05, 2, 0x11, 0x90, // DecoderSpecificInfo: AAC-LC 48kHz stereo
    ]);
    const wave = makeBox('wave', makeBox('esds', esdsPayload));

    // QuickTime stsd v1 (52-byte header before child boxes: 8 + 8 + 20 + 16 = 52)
    const mp4aHdr = new Uint8Array(44); // payload inside mp4a box (after 8B box header -> total 52B!)
    const mp4aDv = new DataView(mp4aHdr.buffer);
    mp4aDv.setUint16(6, 1, false); // data_ref_idx
    mp4aDv.setUint16(8, 1, false); // QuickTime sound version = 1
    mp4aDv.setUint16(16, 2, false); // channelCount = 2
    mp4aDv.setUint16(18, 16, false); // sampleSize
    mp4aDv.setUint32(24, 48000 << 16, false); // 16.16 fixed-point sampleRate
    const mp4aBox = makeBox('mp4a', concatBytes(mp4aHdr, wave));
    const stsdHdr = new Uint8Array(8);
    new DataView(stsdHdr.buffer).setUint32(4, 1, false);
    const stsd = makeBox('stsd', concatBytes(stsdHdr, mp4aBox));

    // stts: 4 samples, each 48000 ticks (1.0s each for simple timing test)
    const sttsBuf = new Uint8Array(16);
    const sttsDv = new DataView(sttsBuf.buffer);
    sttsDv.setUint32(4, 1, false);
    sttsDv.setUint32(8, 4, false);
    sttsDv.setUint32(12, 48000, false);
    const stts = makeBox('stts', sttsBuf);

    // stsc: 1 sample per chunk
    const stscBuf = new Uint8Array(20);
    const stscDv = new DataView(stscBuf.buffer);
    stscDv.setUint32(4, 1, false);
    stscDv.setUint32(8, 1, false);
    stscDv.setUint32(12, 1, false);
    stscDv.setUint32(16, 1, false);
    const stsc = makeBox('stsc', stscBuf);

    // stsz: uniform size 10 bytes, 4 samples
    const stszBuf = new Uint8Array(12);
    const stszDv = new DataView(stszBuf.buffer);
    stszDv.setUint32(4, 10, false);
    stszDv.setUint32(8, 4, false);
    const stsz = makeBox('stsz', stszBuf);

    // co64: 64-bit chunk offsets!
    const co64Buf = new Uint8Array(8 + 4 * 8);
    const co64Dv = new DataView(co64Buf.buffer);
    co64Dv.setUint32(4, 4, false);
    for (let i = 0; i < 4; i++) {
      co64Dv.setUint32(8 + i * 8, 0, false);
      co64Dv.setUint32(12 + i * 8, chunkOffsets[i], false);
    }
    const co64 = makeBox('co64', co64Buf);

    const hdlrBuf = new Uint8Array(12);
    hdlrBuf[8] = 's'.charCodeAt(0);
    hdlrBuf[9] = 'o'.charCodeAt(0);
    hdlrBuf[10] = 'u'.charCodeAt(0);
    hdlrBuf[11] = 'n'.charCodeAt(0);
    const mdhdBuf = new Uint8Array(20);
    new DataView(mdhdBuf.buffer).setUint32(12, 48000, false);

    const stbl = makeBox('stbl', concatBytes(stsd, stts, stsc, stsz, co64));
    const minf = makeBox('minf', stbl);
    const mdia = makeBox('mdia', concatBytes(makeBox('mdhd', mdhdBuf), makeBox('hdlr', hdlrBuf), minf));
    const trak = makeBox('trak', mdia);
    const moovPayload = trak;
    const moov = makeBox('moov', moovPayload);

    const fullFile = concatBytes(ftyp, mdat, moov);
    const blob = new Blob([fullFile], { type: 'video/quicktime' });

    const moovSlice = new Uint8Array(new ArrayBuffer(moovPayload.byteLength));
    moovSlice.set(moovPayload);
    const directTrack = parseMp4MoovAudioTrack(moovSlice.buffer);
    expect(directTrack).not.toBeNull();
    expect(directTrack!.sampleRate).toBe(48000);
    expect(directTrack!.channelConfig).toBe(2);
    expect(directTrack!.samples).toHaveLength(4);

    const track = await parseMp4AudioTrackFromBlob(blob);
    expect(track).not.toBeNull();
    expect(track!.samples[2].offset).toBe(chunkOffsets[2]);

    // Extract ONLY [2.2s, 2.8s] -> overlaps ONLY sample index 2 (2.0..3.0s)!
    const extracted = await extractAudioRangeAsAdts(blob, track!, 2.2, 2.8);
    expect(extracted).not.toBeNull();
    expect(extracted!.actualStartSec).toBeCloseTo(2.0, 3);

    const adts = new Uint8Array(extracted!.adtsBuffer);
    expect(adts.byteLength).toBe(7 + 10); // 1 ADTS header + 10-byte AAC frame
    expect(adts[0]).toBe(0xff);
    expect(adts[1]).toBe(0xf1);
    expect(Array.from(adts.subarray(7))).toEqual(Array.from(aacPayloads[2]));

    // Also verify audio-only MP4 slice extraction produces valid ftyp + moov container
    const mp4Slice = await extractAudioRangeAsMp4(blob, track!, 2.2, 2.8);
    expect(mp4Slice).not.toBeNull();
    expect(mp4Slice!.actualStartSec).toBeCloseTo(2.0, 3);
    const mp4Bytes = new Uint8Array(mp4Slice!.mp4Buffer);
    expect(String.fromCharCode(...mp4Bytes.subarray(4, 8))).toBe('ftyp');
    const mp4Text = String.fromCharCode(...mp4Bytes);
    expect(mp4Text.includes('moov')).toBe(true);
  });
});

describe('Left-Edge Swipe & Native Back Navigation Hierarchy', () => {
  it('resolves exact single-level back steps from fullscreen -> modals -> drawers -> selected clip -> Home', () => {
    const base = {
      isFullscreenPreview: false,
      showMediaPicker: false,
      showExportModal: false,
      showRelinkModal: false,
      activeDrawer: null as null | 'adjust',
      selectedClipId: null as string | null,
      selectedLayer: null as null | { kind: 'video'; id: string },
      activeProjectId: null as string | null,
    };

    expect(resolveBackAction(base)).toBeNull();
    expect(resolveBackAction({ ...base, activeProjectId: 'p1' })).toBe('close-project');
    expect(
      resolveBackAction({ ...base, activeProjectId: 'p1', selectedClipId: 'c1' }),
    ).toBe('deselect-layer');
    expect(
      resolveBackAction({
        ...base,
        activeProjectId: 'p1',
        selectedClipId: 'c1',
        activeDrawer: 'adjust',
      }),
    ).toBe('close-drawer');
    expect(
      resolveBackAction({
        ...base,
        activeProjectId: 'p1',
        activeDrawer: 'adjust',
        showRelinkModal: true,
      }),
    ).toBe('close-relink');
    expect(
      resolveBackAction({
        ...base,
        activeProjectId: 'p1',
        showExportModal: true,
        showRelinkModal: true,
      }),
    ).toBe('close-export');
    expect(
      resolveBackAction({
        ...base,
        activeProjectId: 'p1',
        showMediaPicker: true,
        showExportModal: true,
      }),
    ).toBe('close-media-picker');
    expect(
      resolveBackAction({
        ...base,
        activeProjectId: 'p1',
        isFullscreenPreview: true,
        showMediaPicker: true,
      }),
    ).toBe('exit-fullscreen');
  });
});

describe('Zero-RAM-Spike Streaming MP4 Export Sink & Metadata Sanitizer', () => {
  it('produces byte-for-byte identical MP4 output via ChunkedBlobMp4Sink (StreamTarget + fastStart:false) as ArrayBufferTarget', async () => {
    const avcDesc = new Uint8Array([
      1, 0x64, 0x00, 0x2a, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0x00, 0x2a, 1, 0, 2, 0x68, 0xee,
    ]);
    const fakeFrames = Array.from({ length: 6 }, (_, i) => {
      const payload = new Uint8Array(64);
      payload.fill((i + 1) * 17);
      return {
        data: payload,
        type: (i === 0 ? 'key' : 'delta') as 'key' | 'delta',
        ts: i * 33_333,
        dur: 33_333,
      };
    });

    const refTarget = new ArrayBufferTarget();
    const refMuxer = new Muxer({
      target: refTarget,
      video: { codec: 'avc', width: 1080, height: 1920 },
      fastStart: false,
      firstTimestampBehavior: 'offset',
    });

    const streamSink = new ChunkedBlobMp4Sink();
    const streamMuxer = new Muxer({
      target: streamSink.target,
      video: { codec: 'avc', width: 1080, height: 1920 },
      fastStart: false,
      firstTimestampBehavior: 'offset',
    });

    const meta = {
      decoderConfig: { codec: 'avc1.64002a', description: avcDesc },
    };
    for (let i = 0; i < fakeFrames.length; i++) {
      const f = fakeFrames[i];
      refMuxer.addVideoChunkRaw(f.data, f.type, f.ts, f.dur, i === 0 ? meta : undefined);
      streamMuxer.addVideoChunkRaw(f.data, f.type, f.ts, f.dur, i === 0 ? meta : undefined);
    }

    refMuxer.finalize();
    streamMuxer.finalize();

    const { blob } = await streamSink.finish();
    const actualBytes = new Uint8Array(await blob.arrayBuffer());
    const expectedBytes = new Uint8Array(refTarget.buffer);

    expect(actualBytes.byteLength).toBe(expectedBytes.byteLength);
    expect(actualBytes.byteLength).toBeGreaterThan(400);
    // Ignore creation/modification timestamps (which may tick across a 1s wall-clock boundary between muxer constructors)
    expect(Array.from(actualBytes.subarray(0, 48))).toEqual(Array.from(expectedBytes.subarray(0, 48)));
    // Verify the patched 16-byte mdat size header matches byte-for-byte
    const dvAct = new DataView(actualBytes.buffer);
    const dvExp = new DataView(expectedBytes.buffer);
    expect(dvAct.getUint32(36, false)).toBe(dvExp.getUint32(36, false));
    expect(dvAct.getUint32(40, false)).toBe(dvExp.getUint32(40, false));
  });

  it('sanitizes Safari WebCodecs metadata so undefined description never clobbers avcC and invalid colorSpace is stripped', () => {
    const saved = { current: null as Uint8Array | null };
    const desc = new Uint8Array([1, 2, 3, 4]);

    const first = sanitizeVideoChunkMeta(
      {
        decoderConfig: {
          codec: 'avc1.64002a',
          description: desc.buffer,
          colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false },
        },
      },
      saved,
    );
    expect(first?.decoderConfig?.description).toBeInstanceOf(Uint8Array);
    expect(first?.decoderConfig?.colorSpace?.primaries).toBe('bt709');

    // Chunk 2 arrives on Safari with `{ description: undefined, colorSpace: invalid }` -> preserves saved avcC & drops bad colorSpace!
    const second = sanitizeVideoChunkMeta(
      {
        decoderConfig: {
          codec: 'avc1.64002a',
          description: undefined,
          colorSpace: { primaries: 'unknown' as VideoColorPrimaries },
        },
      },
      saved,
    );
    expect(second?.decoderConfig?.description).toBeInstanceOf(Uint8Array);
    expect((second?.decoderConfig?.description as Uint8Array).byteLength).toBe(4);
    expect(second?.decoderConfig?.colorSpace).toBeUndefined();
  });
});

describe('MP4/MOV Video Demuxer (HEVC/H.264, tkhd Rotation, B-Frame ctts) & Direct AAC Pass-Through', () => {
  function makeBox(type: string, payload: Uint8Array, useLargeSize = false): Uint8Array {
    const hdrSize = useLargeSize ? 16 : 8;
    const total = hdrSize + payload.byteLength;
    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    if (useLargeSize) {
      dv.setUint32(0, 1, false);
      dv.setUint32(8, Math.floor(total / 4294967296), false);
      dv.setUint32(12, total >>> 0, false);
    } else {
      dv.setUint32(0, total, false);
    }
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(payload, hdrSize);
    return out;
  }

  function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
    const len = parts.reduce((acc, p) => acc + p.byteLength, 0);
    const out = new Uint8Array(new ArrayBuffer(len));
    let pos = 0;
    for (const p of parts) {
      out.set(p, pos);
      pos += p.byteLength;
    }
    return out;
  }

  it('builds ISO/IEC 14496-15 hvc1 & avc1 codec strings for iPhone 4K60 HEVC (Main & Main 10) and H.264', () => {
    // iPhone 8-bit HEVC Main profile, compat=0x60000000 (rev=0x6), L153 (5.1), constraint 0xb0
    const hvcCMain = new Uint8Array([
      1, 0x01, 0x60, 0x00, 0x00, 0x00, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x00, 153,
    ]);
    expect(buildHevcCodecStringFromHvcC(hvcCMain)).toBe('hvc1.1.6.L153.b0');

    // iPhone 10-bit HDR HEVC Main 10 profile, compat=0x20000000 (rev=0x4), L153, constraint 0x90
    const hvcCMain10 = new Uint8Array([
      1, 0x02, 0x20, 0x00, 0x00, 0x00, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 153,
    ]);
    expect(buildHevcCodecStringFromHvcC(hvcCMain10)).toBe('hvc1.2.4.L153.90');

    const avcC = new Uint8Array([1, 0x64, 0x00, 0x32, 0xff]);
    expect(buildAvcCodecStringFromAvcC(avcC)).toBe('avc1.640032');
  });

  it('parses portrait iPhone .MOV video track with tkhd 90deg CW matrix, signed ctts v1 B-frame PTS reordering, stss keyframes & co64', async () => {
    // Build synthetic 4-frame 60fps HEVC .MOV with B-frame reordering:
    // DTS ticks (timescale=600): [0, 10, 20, 30] (each 10 ticks = 16.667ms)
    // ctts v1 signed CTO:       [+20, +30, 0, +10] -> raw PTS [20, 40, 20? wait: use valid reorder [20, 40, 10, 30] -> CTO [+20, +30, -10, 0] -> normalized PTS [10? min=10 -> PTS 10,30,0,20]!]
    const ftyp = makeBox('ftyp', new Uint8Array([0x71, 0x74, 0x20, 0x20, 0, 0, 0, 0]));
    const mdatPayload = new Uint8Array(128);
    const mdat = makeBox('mdat', mdatPayload, true);
    const mdatDataStart = ftyp.byteLength + 16;

    // tkhd v0 with 90deg CW portrait matrix: a=0, b=+1 (0x00010000), c=-1 (0xffff0000), d=0
    const tkhdPayload = new Uint8Array(84);
    const tkhdDv = new DataView(tkhdPayload.buffer);
    tkhdDv.setInt32(40, 0, false); // a = 0
    tkhdDv.setInt32(44, 65536, false); // b = +1.0
    tkhdDv.setInt32(52, -65536, false); // c = -1.0
    tkhdDv.setInt32(56, 0, false); // d = 0
    const tkhd = makeBox('tkhd', tkhdPayload);

    const hvcCData = new Uint8Array([
      1, 0x01, 0x60, 0x00, 0x00, 0x00, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x00, 153,
    ]);
    const hvcCBox = makeBox('hvcC', hvcCData);
    // VisualSampleEntry fixed payload after 8B box hdr = 78 bytes (width at +24, height at +26 inside payload -> +32/+34 from entry start)
    const hvc1Hdr = new Uint8Array(78);
    const hvc1Dv = new DataView(hvc1Hdr.buffer);
    hvc1Dv.setUint16(24, 3840, false);
    hvc1Dv.setUint16(26, 2160, false);
    const hvc1Entry = makeBox('dvh1', concatBytes(hvc1Hdr, hvcCBox));
    const stsdHdr = new Uint8Array(8);
    new DataView(stsdHdr.buffer).setUint32(4, 1, false);
    const stsd = makeBox('stsd', concatBytes(stsdHdr, hvc1Entry));

    // stts: 4 samples, delta = 10 ticks @ timescale 600 -> 16667us each
    const sttsBuf = new Uint8Array(16);
    const sttsDv = new DataView(sttsBuf.buffer);
    sttsDv.setUint32(4, 1, false);
    sttsDv.setUint32(8, 4, false);
    sttsDv.setUint32(12, 10, false);
    const stts = makeBox('stts', sttsBuf);

    // ctts v1 (signed): CTO = [+10, +20, -10, 0] -> raw PTS = [10, 30, 10? Wait: DTS=[0,10,20,30], CTO=[+10,+30,-10,0] -> raw PTS=[10,40,10? Use +20,+30,-10,0 -> raw=[20,40,10,30], min=10 -> norm=[10,30,0,20]!]
    const cttsBuf = new Uint8Array(8 + 4 * 8);
    cttsBuf[0] = 1; // version 1 = signed int32
    const cttsDv = new DataView(cttsBuf.buffer);
    cttsDv.setUint32(4, 4, false);
    const ctos = [20, 30, -10, 0];
    for (let i = 0; i < 4; i++) {
      cttsDv.setUint32(8 + i * 8, 1, false);
      cttsDv.setInt32(12 + i * 8, ctos[i], false);
    }
    const ctts = makeBox('ctts', cttsBuf);

    // stss: sample 1 (idx 0) and sample 4 (idx 3) are keyframes
    const stssBuf = new Uint8Array(16);
    const stssDv = new DataView(stssBuf.buffer);
    stssDv.setUint32(4, 2, false);
    stssDv.setUint32(8, 1, false);
    stssDv.setUint32(12, 4, false);
    const stss = makeBox('stss', stssBuf);

    // stsc: 4 samples in chunk 1
    const stscBuf = new Uint8Array(20);
    const stscDv = new DataView(stscBuf.buffer);
    stscDv.setUint32(4, 1, false);
    stscDv.setUint32(8, 1, false);
    stscDv.setUint32(12, 4, false);
    stscDv.setUint32(16, 1, false);
    const stsc = makeBox('stsc', stscBuf);

    // stsz: uniform 16 bytes, 4 samples
    const stszBuf = new Uint8Array(12);
    const stszDv = new DataView(stszBuf.buffer);
    stszDv.setUint32(4, 16, false);
    stszDv.setUint32(8, 4, false);
    const stsz = makeBox('stsz', stszBuf);

    // co64: 1 chunk at mdatDataStart
    const co64Buf = new Uint8Array(16);
    const co64Dv = new DataView(co64Buf.buffer);
    co64Dv.setUint32(4, 1, false);
    co64Dv.setUint32(12, mdatDataStart, false);
    const co64 = makeBox('co64', co64Buf);

    const hdlrBuf = new Uint8Array(12);
    hdlrBuf.set([118, 105, 100, 101], 8); // 'vide'
    const mdhdBuf = new Uint8Array(20);
    new DataView(mdhdBuf.buffer).setUint32(12, 600, false);

    const stbl = makeBox('stbl', concatBytes(stsd, stts, ctts, stss, stsc, stsz, co64));
    const mdia = makeBox(
      'mdia',
      concatBytes(makeBox('mdhd', mdhdBuf), makeBox('hdlr', hdlrBuf), makeBox('minf', stbl)),
    );
    const moovPayload = makeBox('trak', concatBytes(tkhd, mdia));
    const blob = new Blob([concatBytes(ftyp, mdat, makeBox('moov', moovPayload))], {
      type: 'video/quicktime',
    });

    const track = await parseMp4VideoTrackFromBlob(blob);
    expect(track).not.toBeNull();
    expect(track!.codec).toBe('hvc1.1.6.L153.b0');
    expect(track!.codedWidth).toBe(3840);
    expect(track!.codedHeight).toBe(2160);
    expect(track!.displayRotationDeg).toBe(90);
    expect(track!.keyframeIndices).toEqual([0, 3]);
    expect(track!.samples).toHaveLength(4);
    // Verify B-frame PTS normalization: min raw PTS = 10 -> normalized PTS ticks = [10, 30, 0, 20] -> [16667, 50000, 0, 33333] us!
    expect(track!.samples.map((s) => s.ptsUs)).toEqual([16667, 50000, 0, 33333]);
    expect(track!.samples[2].offset).toBe(mdatDataStart + 32);

    // Pure buffer parser matches blob parser
    const moovDirectBuf = new Uint8Array(new ArrayBuffer(moovPayload.byteLength));
    moovDirectBuf.set(moovPayload);
    const direct = parseMp4MoovVideoTrack(moovDirectBuf.buffer);
    expect(direct?.codec).toBe('hvc1.1.6.L153.b0');
  });

  it('remuxes raw AAC packets across cuts & muted gaps with silent AAC-LC frames (QuickTime wave->mp4a->esds, 44.1kHz mono/stereo)', async () => {
    // Verify ASC synthesizer & silent AAC-LC frames (exact ISO/IEC 14496-3 SCE & CPE lengths)
    expect(Array.from(buildAudioSpecificConfig(2, 4, 2))).toEqual([0x12, 0x10]); // 44.1kHz stereo
    expect(Array.from(buildAudioSpecificConfig(2, 3, 2))).toEqual([0x11, 0x90]); // 48kHz stereo
    expect(Array.from(buildSilentAacFrame(1))).toEqual([0x00, 0x00, 0x00, 0x07]);
    expect(Array.from(buildSilentAacFrame(2))).toEqual([0x21, 0x00, 0x00, 0x00, 0x00, 0x1c]);

    // Build synthetic 44.1kHz stereo QuickTime .MOV with nested `wave -> mp4a -> esds` and 100 AAC frames (~2.32s)
    const sampleCount = 100;
    const frameSize = 8;
    const ftyp = makeBox('ftyp', new Uint8Array([0x71, 0x74, 0x20, 0x20, 0, 0, 0, 0]));
    const mdatPayload = new Uint8Array(sampleCount * frameSize);
    for (let i = 0; i < sampleCount; i++) {
      mdatPayload[i * frameSize] = 0x21;
      mdatPayload[i * frameSize + 1] = i & 0xff;
    }
    const mdat = makeBox('mdat', mdatPayload);
    const mdatDataStart = ftyp.byteLength + 8;

    const esdsPayload = new Uint8Array([
      0, 0, 0, 0,
      0x03, 23, 0, 1, 0,
      0x04, 15, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0x05, 2, 0x12, 0x10, // AAC-LC 44100Hz stereo!
    ]);
    // Apple QuickTime nested `wave -> mp4a -> esds`
    const wave = makeBox('wave', makeBox('mp4a', makeBox('esds', esdsPayload)));
    const mp4aHdr = new Uint8Array(44);
    const mp4aDv = new DataView(mp4aHdr.buffer);
    mp4aDv.setUint16(6, 1, false);
    mp4aDv.setUint16(8, 1, false);
    mp4aDv.setUint16(16, 2, false);
    mp4aDv.setUint32(24, 44100 << 16, false);
    const stsdHdr = new Uint8Array(8);
    new DataView(stsdHdr.buffer).setUint32(4, 1, false);
    const stsd = makeBox('stsd', concatBytes(stsdHdr, makeBox('mp4a', concatBytes(mp4aHdr, wave))));

    const sttsBuf = new Uint8Array(16);
    const sttsDv = new DataView(sttsBuf.buffer);
    sttsDv.setUint32(4, 1, false);
    sttsDv.setUint32(8, sampleCount, false);
    sttsDv.setUint32(12, 1024, false);
    const stts = makeBox('stts', sttsBuf);

    const stscBuf = new Uint8Array(20);
    const stscDv = new DataView(stscBuf.buffer);
    stscDv.setUint32(4, 1, false);
    stscDv.setUint32(8, 1, false);
    stscDv.setUint32(12, sampleCount, false);
    stscDv.setUint32(16, 1, false);
    const stsc = makeBox('stsc', stscBuf);

    const stszBuf = new Uint8Array(12);
    const stszDv = new DataView(stszBuf.buffer);
    stszDv.setUint32(4, frameSize, false);
    stszDv.setUint32(8, sampleCount, false);
    const stsz = makeBox('stsz', stszBuf);

    const stcoBuf = new Uint8Array(12);
    const stcoDv = new DataView(stcoBuf.buffer);
    stcoDv.setUint32(4, 1, false);
    stcoDv.setUint32(8, mdatDataStart, false);
    const stco = makeBox('stco', stcoBuf);

    const hdlrBuf = new Uint8Array(12);
    hdlrBuf.set([115, 111, 117, 110], 8); // 'soun'
    const mdhdBuf = new Uint8Array(20);
    new DataView(mdhdBuf.buffer).setUint32(12, 44100, false);

    const stbl = makeBox('stbl', concatBytes(stsd, stts, stsc, stsz, stco));
    const mdia = makeBox(
      'mdia',
      concatBytes(makeBox('mdhd', mdhdBuf), makeBox('hdlr', hdlrBuf), makeBox('minf', stbl)),
    );
    const blob = new Blob(
      [concatBytes(ftyp, mdat, makeBox('moov', makeBox('trak', mdia)))],
      { type: 'video/quicktime' },
    );

    const track = await parseMp4AudioTrackFromBlob(blob);
    expect(track).not.toBeNull();
    expect(track!.sampleRate).toBe(44100);
    expect(track!.channelConfig).toBe(2);
    expect(Array.from(track!.ascBytes)).toEqual([0x12, 0x10]);

    const rawRange = await extractRawAudioPacketsInRange(blob, track!, 0.5, 1.0);
    expect(rawRange.length).toBeGreaterThanOrEqual(20);

    // Build a 3-clip project: [0..0.5s normal] + [0.5..1.0s muted] + [1.0..1.5s jump-cut normal]
    const clip1 = { ...makeClip('c1', 2.3), trimStart: 0.0, trimEnd: 0.5 };
    const clip2 = { ...makeClip('c2', 2.3), trimStart: 0.5, trimEnd: 1.0, muted: true };
    const clip3 = { ...makeClip('c3', 2.3), trimStart: 1.2, trimEnd: 1.7 };
    const clips = recomputeTimelineStarts([clip1, clip2, clip3]);
    const project: Project = {
      id: 'p_pt',
      name: 'PassThrough',
      createdAt: 0,
      updatedAt: 0,
      aspectRatio: '9:16',
      clips,
      textClips: [],
      audioClips: [],
      overlayClips: [],
      adjustmentClips: [],
      globalMuted: false,
      canvasBackground: createDefaultCanvasBackground(),
      globalAdjustments: createDefaultAdjustments(),
      globalMask: createDefaultMask(),
      hasGlobalAdjustmentLayer: false,
      exportSettings: { resolution: '1080p', fps: 60, bitratePreset: 'recommended', customBitrateMbps: 20 },
    };
    const mediaMap = {
      m1: {
        id: 'm1',
        name: 'match.mov',
        kind: 'video' as const,
        mimeType: 'video/quicktime',
        sizeBytes: blob.size,
        duration: 2.3,
        width: 1080,
        height: 1920,
        blob,
        objectUrl: 'blob:test',
        thumbnails: [],
      },
    };

    const prepared = await buildPassThroughAacTimeline(project, mediaMap, 1.5);
    expect(prepared).not.toBeNull();
    expect(prepared!.usedPassThrough).toBe(true);
    expect(prepared!.sampleRate).toBe(44100);
    expect(prepared!.numberOfChannels).toBe(2);
    expect(Array.from(prepared!.packets[0].description!)).toEqual([0x12, 0x10]);
    // Verify strictly monotonic timestamps, exact 1.5s coverage, and silent frames filling the muted middle clip!
    const pkts = prepared!.packets;
    for (let i = 1; i < pkts.length; i++) {
      expect(pkts[i].timestamp).toBeGreaterThan(pkts[i - 1].timestamp);
    }
    const last = pkts[pkts.length - 1];
    expect((last.timestamp + last.duration) / 1_000_000).toBeGreaterThanOrEqual(1.45);
    const silentCount = pkts.filter((p) => p.data.byteLength === 6 && p.data[5] === 0x1c).length;
    const realCount = pkts.filter((p) => p.data.byteLength === 8).length;
    expect(silentCount).toBeGreaterThanOrEqual(18);
    expect(realCount).toBeGreaterThanOrEqual(38);
  });

  it('writes true +faststart (moov before mdat) with interleaved 60fps CFR video + AAC audio via zero-RAM ChunkedBlobMp4Sink', async () => {
    const avcDesc = new Uint8Array([
      1, 0x42, 0xe0, 0x32, 0xff, 0xe1, 0, 4, 0x67, 0x42, 0xe0, 0x32, 1, 0, 2, 0x68, 0xce,
    ]);
    const ascDesc = buildAudioSpecificConfig(2, 3, 2); // 48kHz stereo
    const silentAac = buildSilentAacFrame(2);

    const sink = new ChunkedBlobMp4Sink();
    const muxer = new Muxer({
      target: sink.target,
      video: { codec: 'avc', width: 1080, height: 1920, frameRate: 60 },
      audio: { codec: 'aac', numberOfChannels: 2, sampleRate: 48000 },
      fastStart: { expectedVideoChunks: 180, expectedAudioChunks: 120 },
      firstTimestampBehavior: 'offset',
    });

    const vMeta = { decoderConfig: { codec: 'avc1.42e032', description: avcDesc } };
    const aMeta = {
      decoderConfig: { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, description: ascDesc },
    };

    let audioIdx = 0;
    const aDurUs = Math.round((1024 / 48000) * 1_000_000);
    for (let i = 0; i < 60; i++) {
      const tsUs = Math.round((i * 1_000_000) / 60);
      const frame = new Uint8Array(48);
      frame.fill(i & 0xff);
      muxer.addVideoChunkRaw(frame, i === 0 ? 'key' : 'delta', tsUs, 16667, i === 0 ? vMeta : undefined);
      while (audioIdx * aDurUs <= tsUs) {
        muxer.addAudioChunkRaw(silentAac, 'key', audioIdx * aDurUs, aDurUs, audioIdx === 0 ? aMeta : undefined);
        audioIdx++;
      }
    }
    muxer.finalize();

    const { blob } = await sink.finish();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const text = new TextDecoder('latin1').decode(bytes);
    const moovIdx = text.indexOf('moov');
    const mdatIdx = text.indexOf('mdat');
    expect(moovIdx).toBeGreaterThan(0);
    expect(mdatIdx).toBeGreaterThan(moovIdx); // TRUE +faststart: moov sits BEFORE mdat!

    // Our own demuxers parse both the 60fps CFR video track and the AAC audio track cleanly!
    const vTrack = await parseMp4VideoTrackFromBlob(blob);
    const aTrack = await parseMp4AudioTrackFromBlob(blob);
    expect(vTrack).not.toBeNull();
    expect(vTrack!.timescale).toBe(60);
    expect(vTrack!.samples).toHaveLength(60);
    expect(aTrack).not.toBeNull();
    expect(aTrack!.sampleRate).toBe(48000);
    expect(aTrack!.channelCount).toBe(2);
    expect(aTrack!.samples.length).toBeGreaterThanOrEqual(45);
  });

  it('prefers direct OPFS download over Web Share above IOS_SAFE_WEBSHARE_MAX_BYTES (75 MB) to avoid Safari Jetsam crash', () => {
    expect(IOS_SAFE_WEBSHARE_MAX_BYTES).toBe(75 * 1024 * 1024);
    expect(shouldPreferDirectDownloadForSize(10 * 1024 * 1024)).toBe(false);
    expect(shouldPreferDirectDownloadForSize(IOS_SAFE_WEBSHARE_MAX_BYTES)).toBe(false);
    expect(shouldPreferDirectDownloadForSize(80 * 1024 * 1024)).toBe(true);
    expect(shouldPreferDirectDownloadForSize(450 * 1024 * 1024)).toBe(true);
  });
});

describe('CapCut Uniform-Tile Clip Reorder Layout & Drop Math', () => {
  it('centers short clip lists with zero scroll and computes overflow scroll cleanly for many clips', () => {
    const shortLayout = computeUniformTileStripLayout(3, 390, 64, 10, 24);
    // 3 * 64 + 2 * 10 = 212px < 342px -> centered at (390 - 212) / 2 = 89
    expect(shortLayout.stride).toBe(74);
    expect(shortLayout.contentWidth).toBe(212);
    expect(shortLayout.baseOffsetX).toBe(89);
    expect(shortLayout.maxScrollX).toBe(0);

    const longLayout = computeUniformTileStripLayout(10, 390, 64, 10, 24);
    // 10 * 64 + 9 * 10 = 730px; + 48 = 778px -> maxScrollX = 388
    expect(longLayout.baseOffsetX).toBe(24);
    expect(longLayout.maxScrollX).toBe(388);
  });

  it('computes exact target slot index and neighbor shifts when dragging forward or backward', () => {
    const layout = computeUniformTileStripLayout(4, 390, 64, 10, 24);
    // Tile 0 starts at baseOffsetX; center of tile 2 is at baseOffsetX + 2*74 + 32
    const centerTile2 = layout.baseOffsetX + 2 * 74 + 32;
    expect(computeUniformTileDropIndex(centerTile2, layout.baseOffsetX, 0, 64, 10, 4)).toBe(2);
    expect(computeUniformTileDropIndex(-50, layout.baseOffsetX, 0, 64, 10, 4)).toBe(0);
    expect(computeUniformTileDropIndex(900, layout.baseOffsetX, 0, 64, 10, 4)).toBe(3);

    // Dragging clip #0 to #2 -> tiles 1 & 2 shift left (-74px); tile 3 stays 0
    expect(computeUniformTileShiftPx(0, 0, 2, 74)).toBe(0);
    expect(computeUniformTileShiftPx(1, 0, 2, 74)).toBe(-74);
    expect(computeUniformTileShiftPx(2, 0, 2, 74)).toBe(-74);
    expect(computeUniformTileShiftPx(3, 0, 2, 74)).toBe(0);

    // Dragging clip #3 to #1 -> tiles 1 & 2 shift right (+74px)
    expect(computeUniformTileShiftPx(0, 3, 1, 74)).toBe(0);
    expect(computeUniformTileShiftPx(1, 3, 1, 74)).toBe(74);
    expect(computeUniformTileShiftPx(2, 3, 1, 74)).toBe(74);
  });
});

describe('60fps Exact Frame Stepping & Motion Interpolation Alpha', () => {
  it('selects strictly nearest frame for 59.94/60fps without +4ms bias and computes exact sub-frame alpha', () => {
    // 60.000fps source frame alignment
    expect(resolveDecodedFrameSelection(0, 16_667, 0, false)).toEqual({
      useNextAsPrimary: false,
      interpolatePair: false,
      alpha: 0,
    });
    expect(resolveDecodedFrameSelection(0, 16_667, 16_667, false)).toEqual({
      useNextAsPrimary: true,
      interpolatePair: false,
      alpha: 0,
    });

    // 59.94fps iPhone .MOV (ptsA=0, ptsB=16683) sampled on 60.000fps grid (target=16667): strictly picks frame B!
    expect(resolveDecodedFrameSelection(0, 16_683, 16_667, false).useNextAsPrimary).toBe(true);

    // Midpoint on 30fps->60fps or 0.5x slow-mo: alpha = 0.5, crisp source snaps at <=0.03 & >=0.97
    const mid = resolveDecodedFrameSelection(0, 33_333, 16_667, true);
    expect(mid.interpolatePair).toBe(true);
    expect(mid.alpha).toBeCloseTo(0.5, 2);

    const exactHit = resolveDecodedFrameSelection(0, 33_333, 400, true);
    expect(exactHit.interpolatePair).toBe(false);
    expect(exactHit.useNextAsPrimary).toBe(false);

    const nearNext = resolveDecodedFrameSelection(0, 33_333, 33_000, true);
    expect(nearNext.interpolatePair).toBe(false);
    expect(nearNext.useNextAsPrimary).toBe(true);
  });

  it('normalizes clip/export FrameInterpolationMode and resolves effective hierarchy cleanly', () => {
    expect(resolveEffectiveFrameInterpolation('none', 'none')).toBe('none');
    expect(resolveEffectiveFrameInterpolation('blend', 'none')).toBe('blend');
    expect(resolveEffectiveFrameInterpolation('optical-flow', 'blend')).toBe('optical-flow');
    expect(resolveEffectiveFrameInterpolation('none', 'optical-flow')).toBe('optical-flow');

    const rawClip = makeClip('c1', 4);
    rawClip.frameInterpolation = 'optical-flow';
    const proj: Project = {
      id: 'p_interp',
      name: 'Interp',
      createdAt: 0,
      updatedAt: 0,
      aspectRatio: '9:16',
      canvasBackground: createDefaultCanvasBackground(),
      clips: [rawClip],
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
        frameInterpolation: 'blend',
      },
    };
    const norm = normalizeProject(proj);
    expect(norm.clips[0].frameInterpolation).toBe('optical-flow');
    expect(norm.exportSettings.frameInterpolation).toBe('blend');
  });
});

describe('CapCut Wide Zoom-Out & Adaptive Timeline Ruler', () => {
  it('supports zooming all the way down to 0.25 px/s (~26min overview on iPhone) and fits any project cleanly', () => {
    expect(clampTimelinePxPerSec(0.1)).toBe(MIN_TIMELINE_PX_PER_SEC);
    expect(clampTimelinePxPerSec(0.5)).toBe(0.5);
    expect(clampTimelinePxPerSec(5)).toBe(5);
    expect(clampTimelinePxPerSec(500)).toBe(300);

    // 10-minute match on 390px iPhone viewport fits comfortably in ~78% of screen width (< 1 px/s!)
    const fit10Min = computeFitTimelinePxPerSec(600, 390);
    expect(fit10Min).toBeLessThan(1.0);
    expect(fit10Min).toBeGreaterThanOrEqual(MIN_TIMELINE_PX_PER_SEC);
    expect(600 * fit10Min).toBeLessThan(390);
  });

  it('picks readable non-crowded ruler tick intervals from micro-zoom (0.5s) to macro-overview (180s)', () => {
    for (const px of [0.25, 0.6, 1.5, 4, 12, 32, 64, 140]) {
      const step = computeTimelineTickStepSec(px);
      expect(step * px).toBeGreaterThanOrEqual(34);
    }
    expect(computeTimelineTickStepSec(0.25)).toBe(180);
    expect(computeTimelineTickStepSec(140)).toBe(0.5);
  });
});

describe('Multi-Layer Timeline Lanes, Magnetic Cut/Playhead Snap & Stacked Live Effects', () => {
  it('stacks N overlapping effect and subtitle layers into separate lanes and reuses lane 0 when non-overlapping', () => {
    const layout = assignTimelineLanes([
      { id: 'e1', start: 0, end: 3 },
      { id: 'e2', start: 1, end: 4 },
      { id: 'e3', start: 1.5, end: 5 },
      { id: 'e4', start: 3.1, end: 6 }, // fits right after e1 on lane 0!
      { id: 'e5', start: 2, end: 2.8 },
    ]);
    expect(layout.laneCount).toBe(4);
    expect(layout.laneById.e1).toBe(0);
    expect(layout.laneById.e2).toBe(1);
    expect(layout.laneById.e3).toBe(2);
    expect(layout.laneById.e4).toBe(0);
    expect(layout.laneById.e5).toBe(3);
  });

  it('snaps adjustment/text moves and trims cleanly to video cuts and the paused playhead line', () => {
    const c1 = makeClip('c1', 3);
    const c2 = { ...makeClip('c2', 4), timelineStart: 3 };
    const project: Project = {
      id: 'p_snap',
      name: 'Snap',
      createdAt: 0,
      updatedAt: 0,
      aspectRatio: '9:16',
      canvasBackground: createDefaultCanvasBackground(),
      clips: [c1, c2],
      overlayClips: [],
      adjustmentClips: [
        {
          id: 'adj1',
          name: 'FX',
          timelineStart: 1.0,
          duration: 2.0,
          adjustments: createDefaultAdjustments(),
          effectPreset: 'cinema-glow',
          mask: createDefaultMask('adjustment'),
        },
      ],
      audioClips: [],
      textClips: [],
      globalAdjustments: createDefaultAdjustments(),
      globalMask: createDefaultMask('adjustment'),
      hasGlobalAdjustmentLayer: false,
      globalMuted: false,
      exportSettings: { resolution: '1080p', fps: 60, bitratePreset: 'high', customBitrateMbps: 32 },
    };

    // Paused playhead at 4.75s -> targets contain 0, 3 (cut), 4.75 (playhead), 7 (end)
    const targets = collectTimelineSnapTargets(project, 4.75, 'adj1');
    expect(targets).toEqual([0, 3, 4.75, 7]);

    // Drag start near cut at 3.0s -> snaps magnetically to 3.0!
    const snapCut = snapMoveSpanToTargets(2.91, 2.0, targets, 64, 11);
    expect(snapCut).toEqual({ start: 3, snappedTo: 3 });

    // Drag end near paused playhead at 4.75s -> snaps magnetically so layer ends at 4.75!
    const snapPlayhead = snapMoveSpanToTargets(2.68, 2.0, targets, 64, 11);
    expect(snapPlayhead).toEqual({ start: 2.75, snappedTo: 4.75 });

    // Trim end handle onto cut at 3.0s -> locks exact duration 2.0!
    const trimEnd = snapTrimSpanToTargets(1.0, 1.5, 'end', 0.45, targets, 64);
    expect(trimEnd).toEqual({ timelineStart: 1, duration: 2, snappedTo: 3 });
  });

  it('stacks N overlapping effect presets & renders visible live CSS overlays + bitmask for WebGL2', () => {
    const clip = makeClip('c1', 5);
    const project: Project = {
      id: 'p_stack',
      name: 'Stack',
      createdAt: 0,
      updatedAt: 0,
      aspectRatio: '9:16',
      canvasBackground: createDefaultCanvasBackground(),
      clips: [clip],
      overlayClips: [],
      adjustmentClips: [
        {
          id: 'a1',
          name: 'Glow',
          timelineStart: 0.5,
          duration: 3.0,
          adjustments: createDefaultAdjustments(),
          effectPreset: 'cinema-glow',
          mask: createDefaultMask('adjustment'),
        },
        {
          id: 'a2',
          name: 'VHS',
          timelineStart: 1.0,
          duration: 2.0,
          adjustments: createDefaultAdjustments(),
          effectPreset: 'retro-vhs',
          mask: createDefaultMask('adjustment'),
        },
        {
          id: 'a3',
          name: 'Glitch',
          timelineStart: 1.2,
          duration: 1.5,
          adjustments: createDefaultAdjustments(),
          effectPreset: 'rgb-glitch',
          mask: createDefaultMask('adjustment'),
        },
      ],
      audioClips: [],
      textClips: [],
      globalAdjustments: createDefaultAdjustments(),
      globalMask: createDefaultMask('adjustment'),
      hasGlobalAdjustmentLayer: false,
      globalMuted: false,
      exportSettings: { resolution: '1080p', fps: 60, bitratePreset: 'high', customBitrateMbps: 32 },
    };

    const eff = getEffectiveAdjustmentsAtTime(clip, project, 1.5);
    expect(eff.effectPresets).toEqual(['cinema-glow', 'retro-vhs', 'rgb-glitch']);
    expect(encodeEffectPresetsBitmask(eff.effectPresets)).toBe(1 | 2 | 4);

    const cssFilter = buildDirectHardwareCssFilter(eff.adjustments, false, 0, eff.effectPresets);
    expect(cssFilter).toContain('contrast(');
    expect(cssFilter).toContain('sepia(');

    const ov = buildDirectEffectOverlayCss(eff.adjustments, eff.effectPresets, false, 1.5);
    expect(ov.opacity).toBe(1);
    expect(ov.backgroundImage).toContain('radial-gradient');
    expect(ov.backgroundImage).toContain('repeating-linear-gradient');
    expect(ov.boxShadow).toContain('rgba(0,229,223');
  });
});

describe('Copy & Paste Clipboard Layer Actions', () => {
  it('deep-clones and pastes adjustment effects, subtitles, and video clips cleanly at playhead', () => {
    const c1 = makeClip('c1', 3);
    const baseProj: Project = {
      id: 'p_clip',
      name: 'Clip',
      createdAt: 0,
      updatedAt: 0,
      aspectRatio: '9:16',
      canvasBackground: createDefaultCanvasBackground(),
      clips: [c1],
      overlayClips: [],
      adjustmentClips: [
        {
          id: 'adj1',
          name: 'Brilho Cinema',
          timelineStart: 0.4,
          duration: 1.8,
          adjustments: { ...createDefaultAdjustments(), contrast: 35 },
          effectPreset: 'cinema-glow',
          mask: createDefaultMask('adjustment'),
        },
      ],
      audioClips: [],
      textClips: [
        {
          id: 'txt1',
          text: 'Ponto!',
          timelineStart: 0.5,
          duration: 2.0,
          x: 0.5,
          y: 0.75,
          fontSize: 40,
          stylePreset: 'yellow-sub',
          fadeIn: 0.1,
          fadeOut: 0.1,
        },
      ],
      globalAdjustments: createDefaultAdjustments(),
      globalMask: createDefaultMask('adjustment'),
      hasGlobalAdjustmentLayer: false,
      globalMuted: false,
      exportSettings: { resolution: '1080p', fps: 60, bitratePreset: 'high', customBitrateMbps: 32 },
    };

    const p1 = pasteClipboardItemIntoProject(
      baseProj,
      { kind: 'adjustment', clip: structuredClone(baseProj.adjustmentClips[0]) },
      2.5,
      'adj_copy',
    );
    expect(p1.updatedProject.adjustmentClips).toHaveLength(2);
    expect(p1.updatedProject.adjustmentClips[1]).toMatchObject({
      id: 'adj_copy',
      timelineStart: 2.5,
      duration: 1.8,
      effectPreset: 'cinema-glow',
    });
    expect(p1.updatedProject.adjustmentClips[1].adjustments.contrast).toBe(35);

    const p2 = pasteClipboardItemIntoProject(
      p1.updatedProject,
      { kind: 'text', clip: structuredClone(p1.updatedProject.textClips[0]) },
      2.2,
      'txt_copy',
    );
    expect(p2.updatedProject.textClips).toHaveLength(2);
    expect(p2.updatedProject.textClips[1]).toMatchObject({
      id: 'txt_copy',
      text: 'Ponto!',
      timelineStart: 2.2,
      stylePreset: 'yellow-sub',
    });

    const p3 = pasteClipboardItemIntoProject(
      p2.updatedProject,
      { kind: 'video', clip: structuredClone(p2.updatedProject.clips[0]) },
      1.0,
      'clip_copy',
    );
    expect(p3.updatedProject.clips).toHaveLength(2);
    expect(p3.updatedProject.clips[1].id).toBe('clip_copy');
    expect(p3.updatedProject.clips[1].timelineStart).toBe(3);
  });

  it('extracts and pastes exact zoom keyframe pin poses without drift across hold/return sequences', () => {
    // 1. Validate clamping & preservation in extractKeyframePoseSnapshot
    const cornerSnap = extractKeyframePoseSnapshot(
      { zoom: 2.8, panX: -1.8, panY: 1.8, rotationDeg: 0 },
      'linear',
      'pin_b',
      1.25,
    );
    expect(cornerSnap).toEqual({
      zoom: 2.8,
      panX: -1.8,
      panY: 1.8,
      rotationDeg: 0,
      easing: 'linear',
      sourcePinId: 'pin_b',
      sourceTime: 1.25,
    });

    const overClamped = extractKeyframePoseSnapshot(
      { zoom: MAX_KEYFRAME_ZOOM + 2, panX: 99, panY: -99, rotationDeg: 220 },
      'ease-out',
    );
    expect(overClamped.zoom).toBe(MAX_KEYFRAME_ZOOM);
    expect(overClamped.panX).toBe(MAX_KEYFRAME_ZOOM - 1);
    expect(overClamped.panY).toBe(-(MAX_KEYFRAME_ZOOM - 1));
    expect(overClamped.rotationDeg).toBe(180);

    // 2. Simulate A (1.0x) -> B (2.8x corner) -> B (pasted hold) -> A (pasted exact return)
    const pinA = {
      id: 'kf_a',
      time: 0.0,
      zoom: 1,
      panX: 0,
      panY: 0,
      rotationDeg: 0,
      easing: 'linear' as const,
    };
    const pinB = {
      id: 'kf_b',
      time: 1.0,
      ...extractKeyframePoseSnapshot({ zoom: 2.8, panX: -1.8, panY: 1.8, rotationDeg: 0 }, 'linear'),
    };
    const pastedB = {
      id: 'kf_b_hold',
      time: 2.0,
      ...extractKeyframePoseSnapshot(pinB, pinB.easing, pinB.id, pinB.time),
    };
    const pastedReturnA = {
      id: 'kf_a_return',
      time: 3.0,
      ...extractKeyframePoseSnapshot(pinA, pinA.easing, pinA.id, pinA.time),
    };
    const seq = [pinA, pinB, pastedB, pastedReturnA];

    // During hold window (1.0s..2.0s), pose stays locked identically on B with 0 drift
    expect(evaluateClipKeyframes(seq, 1.5)).toEqual({
      zoom: 2.8,
      panX: -1.8,
      panY: 1.8,
      rotationDeg: 0,
    });

    // At 3.0s (pasted return to A), returns to exact 1.0x framing
    expect(evaluateClipKeyframes(seq, 3.0)).toEqual({
      zoom: 1,
      panX: 0,
      panY: 0,
      rotationDeg: 0,
    });
  });
});

describe('Zero Black Frames, Multi-Layer Video & Color Match (v1.13.0)', () => {
  it('never leaves dead black seams at cut boundaries and clamps sourceTime away from EOF black frame', () => {
    const c1 = makeClip('c1', 4);
    const c2 = makeClip('c2', 4);
    c2.mediaId = 'vid2';
    const clips = recomputeTimelineStarts([c1, c2]);

    // Exact cut boundaries must NEVER return null
    expect(findClipAtTime(clips, 0)?.clip.id).toBe('c1');
    expect(findClipAtTime(clips, 3.99995)?.clip.id).toBe('c1');
    expect(findClipAtTime(clips, 4.0)?.clip.id).toBe('c2');
    expect(findClipAtTime(clips, 4.00005)?.clip.id).toBe('c2');
    // Slight tail overshoot up to +50ms still resolves last clip cleanly
    expect(findClipAtTime(clips, 8.03)?.clip.id).toBe('c2');

    // Near EOF source time clamped via clampSafeSourceSeekTime stays strictly < sourceDuration so decoders don't emit EOF black frame
    const rawRes = resolveClipSourceTime(c1, 4.0);
    expect(rawRes.sourceTime).toBeCloseTo(4.0, 3);
    const safeSeek = clampSafeSourceSeekTime(rawRes.sourceTime, c1.sourceDuration);
    expect(safeSeek).toBeLessThan(c1.sourceDuration);
    expect(safeSeek).toBeCloseTo(c1.sourceDuration - 0.015, 3);
  });

  it('splits overlapping multi-layer video clips cleanly and stacks N lanes without losing color adjustments', () => {
    const ov1: OverlayClip = {
      id: 'ov1',
      mediaId: 'camB',
      kind: 'video',
      name: 'Cam B',
      sourceDuration: 10,
      trimStart: 0,
      trimEnd: 6,
      timelineStart: 1.0,
      x: 0.5,
      y: 0.5,
      scale: 1,
      rotationDeg: 0,
      opacity: 1,
      blendMode: 'normal',
      mask: createDefaultMask('cutout'),
      adjustments: { ...createDefaultAdjustments(), exposure: 18, temp: 12 },
      volume: 0.8,
      muted: false,
    };
    const ov2: OverlayClip = { ...structuredClone(ov1), id: 'ov2', timelineStart: 2.0, trimEnd: 5 };
    const ov3: OverlayClip = { ...structuredClone(ov1), id: 'ov3', timelineStart: 3.0, trimEnd: 4 };

    const lanes = assignTimelineLanes(
      [ov1, ov2, ov3].map((o) => ({
        id: o.id,
        start: o.timelineStart,
        end: o.timelineStart + (o.trimEnd - o.trimStart),
      })),
    );
    expect(lanes.laneCount).toBe(3);

    let seq = 10;
    const split = splitOverlayClipAtTime([ov1], 'ov1', 3.5, () => `ov_r_${seq++}`);
    expect(split).not.toBeNull();
    expect(split!.clips).toHaveLength(2);
    expect(split!.clips[0].trimEnd).toBeCloseTo(2.5, 3);
    expect(split!.clips[1].timelineStart).toBeCloseTo(3.5, 3);
    expect(split!.clips[1].trimStart).toBeCloseTo(2.5, 3);
    expect(split!.clips[1].adjustments?.exposure).toBe(18);
    expect(split!.clips[1].adjustments?.temp).toBe(12);
  });

  it('matches Phone B (darker, cooler, lower contrast) to Phone A reference and cuts RGB/luma distance strongly', () => {
    // Generate synthetic 64x64 Phone A (brighter, warmer, punchier) vs Phone B (darker, cooler, flatter) buffers
    const w = 64;
    const h = 64;
    const rgbaA = new Uint8ClampedArray(w * h * 4);
    const rgbaB = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const grad = (x + y) / (w + h - 2);
        // Phone A: rich warm lit court (R higher, higher contrast, stronger saturation)
        rgbaA[idx] = Math.round(70 + grad * 165);
        rgbaA[idx + 1] = Math.round(58 + grad * 150);
        rgbaA[idx + 2] = Math.round(40 + grad * 115);
        rgbaA[idx + 3] = 255;
        // Phone B: same scene darker, cooler/greener, lower contrast
        rgbaB[idx] = Math.round(45 + grad * 95);
        rgbaB[idx + 1] = Math.round(52 + grad * 100);
        rgbaB[idx + 2] = Math.round(62 + grad * 105);
        rgbaB[idx + 3] = 255;
      }
    }

    const statsA = extractFrameColorStats(rgbaA, w, h);
    const statsB = extractFrameColorStats(rgbaB, w, h);

    // Zero strength yields completely neutral adjustments
    const zeroMatch = computeColorMatchAdjustments(statsB, statsA, 0);
    expect(zeroMatch).toEqual(createDefaultAdjustments());

    // Full match should push exposure up, contrast up, temp warmer (+), saturation up (+)
    const matched = computeColorMatchAdjustments(statsB, statsA, 1);
    expect(matched.exposure).toBeGreaterThan(0);
    expect(matched.contrast).toBeGreaterThan(0);
    expect(matched.temp).toBeGreaterThan(0);
    expect(matched.saturation).toBeGreaterThan(0);

    // Simulate Pass 1 scalars on Phone B pixels and verify distance to Phone A shrinks dramatically!
    const distBefore = Math.hypot(
      statsB.meanR - statsA.meanR,
      statsB.meanG - statsA.meanG,
      statsB.meanB - statsA.meanB,
    );
    const [simR, simG, simB] = simulatePass1Scalars(statsB.meanR, statsB.meanG, statsB.meanB, matched);
    const distAfter = Math.hypot(simR - statsA.meanR, simG - statsA.meanG, simB - statsA.meanB);
    expect(distAfter).toBeLessThan(distBefore * 0.35);
  });
});

describe('Multi-Clip Selection & Block Movement (v1.14.0)', () => {
  it('reorders contiguous and non-contiguous main video clip blocks atomically with magnetic starts', () => {
    const clips = recomputeTimelineStarts([
      makeClip('A', 2),
      makeClip('B', 3),
      makeClip('C', 1.5),
      makeClip('D', 2.5),
      { ...makeClip('E', 2), transitionOut: { type: 'dissolve', duration: 0.4 } },
    ]);

    // Move contiguous block [B, C] one step right (past D)
    const stepRight = shiftVideoClipBlockByStep(clips, ['B', 'C'], 1);
    expect(stepRight.moved).toBe(true);
    expect(stepRight.clips.map((c) => c.id)).toEqual(['A', 'D', 'B', 'C', 'E']);
    expect(stepRight.deltaStartSec).toBeCloseTo(2.5, 3);
    expect(stepRight.clips[1].timelineStart).toBeCloseTo(2.0, 3);
    expect(stepRight.clips[2].timelineStart).toBeCloseTo(4.5, 3);

    // Move block [B, C] all the way to the end -> clears dangling transitionOut on new last clip
    const toEnd = reorderVideoClipBlock(clips, ['B', 'C'], 3);
    expect(toEnd.moved).toBe(true);
    expect(toEnd.clips.map((c) => c.id)).toEqual(['A', 'D', 'E', 'B', 'C']);
    expect(toEnd.clips[4].transitionOut).toBeUndefined();

    // Non-contiguous [B, D] gathered together leftward at B's position
    const gatherLeft = shiftVideoClipBlockByStep(clips, ['B', 'D'], -1);
    expect(gatherLeft.moved).toBe(true);
    expect(gatherLeft.clips.map((c) => c.id)).toEqual(['A', 'B', 'D', 'C', 'E']);

    // Non-contiguous [B, D] gathered together rightward at D's position
    const gatherRight = shiftVideoClipBlockByStep(clips, ['B', 'D'], 1);
    expect(gatherRight.moved).toBe(true);
    expect(gatherRight.clips.map((c) => c.id)).toEqual(['A', 'C', 'B', 'D', 'E']);
  });

  it('moves mixed free layers (overlay + adjustment + audio + text) rigidly with t=0 clamping and set snap exclusion', () => {
    const proj: Project = {
      id: 'p_blk',
      name: 'Block',
      createdAt: 0,
      updatedAt: 0,
      aspectRatio: '9:16',
      canvasBackground: createDefaultCanvasBackground(),
      clips: [makeClip('v1', 8)],
      overlayClips: [
        {
          id: 'ov1',
          mediaId: 'm_ov',
          kind: 'video',
          name: 'Ov',
          sourceDuration: 10,
          trimStart: 0,
          trimEnd: 2,
          timelineStart: 1.5,
          x: 0.5,
          y: 0.5,
          scale: 0.5,
          rotationDeg: 0,
          opacity: 1,
          blendMode: 'normal',
          mask: createDefaultMask('cutout'),
          volume: 1,
          muted: false,
        },
      ],
      adjustmentClips: [
        {
          id: 'adj1',
          name: 'Fx',
          timelineStart: 2.25,
          duration: 1.5,
          adjustments: createDefaultAdjustments(),
          effectPreset: 'cinema-glow',
          mask: createDefaultMask('adjustment'),
        },
        {
          id: 'adj_static',
          name: 'Other',
          timelineStart: 6.0,
          duration: 1.0,
          adjustments: createDefaultAdjustments(),
          effectPreset: 'none',
          mask: createDefaultMask('adjustment'),
        },
      ],
      audioClips: [
        {
          id: 'aud1',
          mediaId: 'm_aud',
          name: 'BGM',
          sourceDuration: 10,
          trimStart: 0,
          trimEnd: 3,
          timelineStart: 3.0,
          volume: 1,
          muted: false,
          fadeIn: 0,
          fadeOut: 0,
          beats: [],
          ducking: createDefaultAudioDucking(),
          volumeKeyframes: [],
        },
      ],
      textClips: [
        {
          id: 'txt1',
          text: 'Sub',
          timelineStart: 4.1,
          duration: 1.2,
          x: 0.5,
          y: 0.8,
          fontSize: 32,
          stylePreset: 'clean-white',
          fadeIn: 0,
          fadeOut: 0,
        },
      ],
      globalAdjustments: createDefaultAdjustments(),
      globalMask: createDefaultMask('adjustment'),
      hasGlobalAdjustmentLayer: false,
      globalMuted: false,
      exportSettings: { resolution: '1080p', fps: 60, bitratePreset: 'high', customBitrateMbps: 32 },
    };

    const items = [
      { kind: 'overlay' as const, id: 'ov1' },
      { kind: 'adjustment' as const, id: 'adj1' },
      { kind: 'audio' as const, id: 'aud1' },
      { kind: 'text' as const, id: 'txt1' },
    ];
    const bounds = computeFreeLayerBlockBounds(proj, items);
    expect(bounds).not.toBeNull();
    expect(bounds!.minStart).toBe(1.5);
    expect(bounds!.maxEnd).toBe(6.0);

    // Exclude moving block IDs from snap targets while keeping static sibling targets
    const targets = collectTimelineSnapTargets(proj, 5.5, new Set(['ov1', 'adj1', 'aud1', 'txt1']));
    expect(targets).toContain(6.0);
    expect(targets).not.toContain(2.25);
    expect(targets).not.toContain(4.1);

    // Try shifting left by -5.0s -> clamps cleanly to -1.5s so ov1 hits 0.0 and relative gaps stay 100% locked!
    const shiftedLeft = shiftFreeLayersByDelta(proj, items, bounds!.initStarts, -5.0);
    expect(shiftedLeft.appliedDeltaSec).toBeCloseTo(-1.5, 3);
    expect(shiftedLeft.project.overlayClips[0].timelineStart).toBeCloseTo(0, 3);
    expect(shiftedLeft.project.adjustmentClips[0].timelineStart).toBeCloseTo(0.75, 3);
    expect(shiftedLeft.project.audioClips[0].timelineStart).toBeCloseTo(1.5, 3);
    expect(shiftedLeft.project.textClips[0].timelineStart).toBeCloseTo(2.6, 3);
    // Unselected clip adj_static MUST stay untouched!
    expect(shiftedLeft.project.adjustmentClips[1].timelineStart).toBe(6.0);
  });
});

describe('Bake Adjustment / Effect Layer into Overlapped Clips (v1.15.0)', () => {
  const makeTestProject = (): Project => {
    const c1 = makeClip('c1', 3);
    c1.timelineStart = 0;
    c1.adjustments.brightness = 5;
    c1.adjustments.contrast = 10;
    const c2 = makeClip('c2', 3);
    c2.timelineStart = 3;
    const c3 = makeClip('c3', 3);
    c3.timelineStart = 6;

    const targetAdj = createDefaultAdjustments();
    targetAdj.brightness = 15;
    targetAdj.saturation = 22;
    targetAdj.temp = -12;
    const targetMask = {
      ...createDefaultMask('adjustment'),
      type: 'radial' as const,
      feather: 42,
    };

    const siblingAdj = createDefaultAdjustments();
    siblingAdj.vignette = -10;

    return {
      id: 'proj_bake',
      name: 'Bake Test',
      createdAt: 0,
      updatedAt: 0,
      aspectRatio: '16:9',
      canvasBackground: createDefaultCanvasBackground(),
      clips: [c1, c2, c3],
      overlayClips: [],
      adjustmentClips: [
        {
          id: 'adj_target',
          name: 'Brilho Cinema',
          timelineStart: 1.5,
          duration: 4.5, // overlaps c1 [1.5..3.0] and c2 [3.0..6.0], stops cleanly at c2/c3 edge
          adjustments: targetAdj,
          effectPreset: 'cinema-glow',
          mask: targetMask,
        },
        {
          id: 'adj_sibling',
          name: 'Vinheta Outra',
          timelineStart: 6.5,
          duration: 2.0,
          adjustments: siblingAdj,
          effectPreset: 'noir-grain',
          mask: createDefaultMask('adjustment'),
        },
      ],
      audioClips: [],
      textClips: [],
      globalAdjustments: createDefaultAdjustments(),
      globalMask: createDefaultMask('adjustment'),
      hasGlobalAdjustmentLayer: false,
      globalMuted: false,
      exportSettings: { resolution: '1080p', fps: 60, bitratePreset: 'high', customBitrateMbps: 32 },
    };
  };

  it('finds only strictly overlapped clips (>20ms) and ignores boundary-touching clips', () => {
    const proj = makeTestProject();
    const affected = findClipsAffectedByAdjustmentLayer(proj.clips, proj.adjustmentClips[0]);
    expect(affected.map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(affected.map((c) => c.id)).not.toContain('c3');

    const empty = findClipsAffectedByAdjustmentLayer(proj.clips, {
      ...proj.adjustmentClips[0],
      timelineStart: 15,
      duration: 2,
    });
    expect(empty).toEqual([]);
  });

  it('bakes adjustments, effectPreset, and selective mask into clips, removes only that layer, and preserves look after moving clips', () => {
    const proj = makeTestProject();
    const res = bakeAdjustmentLayerIntoClips(proj, 'adj_target');
    expect(res).not.toBeNull();
    expect(res!.affectedClipIds).toEqual(['c1', 'c2']);

    // ONLY adj_target is removed; adj_sibling remains intact
    expect(res!.updatedProject.adjustmentClips.map((a) => a.id)).toEqual(['adj_sibling']);

    const [b1, b2, b3] = res!.updatedProject.clips;
    // Merged color adjustments (c1 pre-existing brightness=5 + layer brightness=15 => 20)
    expect(b1.adjustments.brightness).toBe(20);
    expect(b1.adjustments.contrast).toBe(10);
    expect(b1.adjustments.saturation).toBe(22);
    expect(b1.adjustments.temp).toBe(-12);
    expect(b1.effectPresets).toEqual(['cinema-glow']);
    expect(b1.mask.type).toBe('radial');
    expect(b1.mask.feather).toBe(42);

    expect(b2.adjustments.brightness).toBe(15);
    expect(b2.adjustments.saturation).toBe(22);
    expect(b2.effectPresets).toEqual(['cinema-glow']);

    // c3 was NOT overlapped and must remain untouched
    expect(b3.adjustments.brightness).toBe(0);
    expect(b3.effectPresets || []).toEqual([]);

    // Reorder b1 to the very end (free movement) and verify getEffectiveAdjustmentsAtTime still preserves everything!
    const movedClips = reorderVideoClips(res!.updatedProject.clips, 0, 2);
    const movedProj = { ...res!.updatedProject, clips: movedClips };
    const movedB1 = movedProj.clips[2];
    expect(movedB1.id).toBe('c1');
    // Put outside sibling layer [6.0..6.5) -> c1 starts at 6.0 after c2(3s)+c3(3s)
    const eff = getEffectiveAdjustmentsAtTime(movedB1, movedProj, 6.2);
    expect(eff.adjustments.brightness).toBe(20);
    expect(eff.adjustments.temp).toBe(-12);
    expect(eff.effectPreset).toBe('cinema-glow');
    expect(eff.effectPresets).toEqual(['cinema-glow']);
    expect(eff.mask.type).toBe('radial');

    // Splitting a baked clip preserves its baked effectPresets & adjustments on both halves
    const splitRes = splitClipAtPlayhead(movedProj.clips, 'c1', 7.2, () => 'c1_right');
    expect(splitRes).not.toBeNull();
    const splitLeft = splitRes!.clips.find((c) => c.id === 'c1')!;
    const splitRight = splitRes!.clips.find((c) => c.id === 'c1_right')!;
    expect(splitLeft.effectPresets).toEqual(['cinema-glow']);
    expect(splitRight.effectPresets).toEqual(['cinema-glow']);
    expect(splitRight.adjustments.brightness).toBe(20);

    // Returns null safely if layer overlaps no clips
    const noHitProj: Project = {
      ...proj,
      adjustmentClips: [
        { ...proj.adjustmentClips[0], id: 'adj_far', timelineStart: 25, duration: 2 },
      ],
    };
    expect(bakeAdjustmentLayerIntoClips(noHitProj, 'adj_far')).toBeNull();
  });

  it('skips clips flagged as already baked when layer has ignoreBakedClips enabled (v1.16.0)', () => {
    const baseProj = makeTestProject();
    // Bake pure color layer (effectPreset: 'none') into c1 & c2 -> must flag hasBakedEffects = true
    baseProj.adjustmentClips[0] = {
      ...baseProj.adjustmentClips[0],
      effectPreset: 'none',
    };
    const baked = bakeAdjustmentLayerIntoClips(baseProj, 'adj_target');
    expect(baked).not.toBeNull();
    const [b1, b2, unbakedC3] = baked!.updatedProject.clips;
    expect(b1.hasBakedEffects).toBe(true);
    expect(isClipWithBakedEffects(b1)).toBe(true);
    expect(b2.hasBakedEffects).toBe(true);
    expect(isClipWithBakedEffects(unbakedC3)).toBe(false);

    // Add a full-timeline overlay effect layer with ignoreBakedClips = true
    const fullAdj = createDefaultAdjustments();
    fullAdj.brightness = 25;
    fullAdj.contrast = 20;
    const globalFxLayer = {
      id: 'adj_global_fx',
      name: 'Glitch Global',
      timelineStart: 0,
      duration: 9,
      adjustments: fullAdj,
      effectPreset: 'rgb-glitch' as const,
      mask: createDefaultMask('adjustment'),
      ignoreBakedClips: true,
    };
    const testProj: Project = {
      ...baked!.updatedProject,
      adjustmentClips: [globalFxLayer],
    };

    // Baked c1 (t=1.0) MUST skip adj_global_fx completely (no +25 brightness, no rgb-glitch)
    const effBaked = getEffectiveAdjustmentsAtTime(b1, testProj, 1.0);
    expect(effBaked.adjustments.brightness).toBe(20); // c1(5) + target(15) ONLY
    expect(effBaked.adjustments.contrast).toBe(10); // c1(10) ONLY
    expect(effBaked.effectPresets).toEqual([]);

    // Non-baked c3 (t=7.0) MUST still receive adj_global_fx normally!
    const effUnbaked = getEffectiveAdjustmentsAtTime(unbakedC3, testProj, 7.0);
    expect(effUnbaked.adjustments.brightness).toBe(25);
    expect(effUnbaked.adjustments.contrast).toBe(20);
    expect(effUnbaked.effectPresets).toEqual(['rgb-glitch']);

    // Turning ignoreBakedClips off makes it affect baked clips again
    const testProjAffectAll: Project = {
      ...testProj,
      adjustmentClips: [{ ...globalFxLayer, ignoreBakedClips: false }],
    };
    const effReenabled = getEffectiveAdjustmentsAtTime(b1, testProjAffectAll, 1.0);
    expect(effReenabled.adjustments.brightness).toBe(45); // 20 + 25
    expect(effReenabled.effectPresets).toEqual(['rgb-glitch']);

    // findClipsAffectedByAdjustmentLayer & bakeAdjustmentLayerIntoClips also skip baked clips when ignoreBakedClips = true
    expect(findClipsAffectedByAdjustmentLayer(testProj.clips, globalFxLayer).map((c) => c.id)).toEqual([
      'c3',
    ]);
    const bakedRemaining = bakeAdjustmentLayerIntoClips(testProj, 'adj_global_fx');
    expect(bakedRemaining!.affectedClipIds).toEqual(['c3']);
    // If all overlapped clips are already baked and ignoreBakedClips = true, bake returns null cleanly
    const c1OnlyLayer = { ...globalFxLayer, timelineStart: 0, duration: 2.5 };
    const projAllBakedUnder = { ...testProj, adjustmentClips: [c1OnlyLayer] };
    expect(bakeAdjustmentLayerIntoClips(projAllBakedUnder, 'adj_global_fx')).toBeNull();

    // Split preserves hasBakedEffects flag on both halves
    const splitBaked = splitClipAtPlayhead(testProj.clips, 'c1', 1.2, () => 'c1_half2');
    expect(splitBaked!.clips.find((c) => c.id === 'c1')?.hasBakedEffects).toBe(true);
    expect(splitBaked!.clips.find((c) => c.id === 'c1_half2')?.hasBakedEffects).toBe(true);
  });
});

describe('Web Audio External Audio Engine & Volume/Fade Controls (v1.17.0)', () => {
  const makeAudioClip = (patch: Partial<AudioTrackClip> = {}): AudioTrackClip => ({
    id: 'aud_1',
    mediaId: 'm_aud',
    name: 'BGM',
    sourceDuration: 10,
    trimStart: 0,
    trimEnd: 6,
    timelineStart: 2,
    volume: 1,
    muted: false,
    fadeIn: 0,
    fadeOut: 0,
    beats: [],
    ducking: createDefaultAudioDucking(),
    volumeKeyframes: [],
    ...patch,
  });

  it('computes accurate 0%..200% volume and Fade In / Fade Out ramps without muting deadlock', () => {
    const clip = makeAudioClip({
      timelineStart: 2,
      trimStart: 0,
      trimEnd: 6,
      volume: 1.5,
      fadeIn: 2.0,
      fadeOut: 2.0,
    });

    // Fade In: t=2.0 (local=0) -> 0, t=3.0 (local=1.0) -> 0.5 * 1.5 = 0.75, t=4.0 (local=2.0) -> 1.5
    expect(computeExternalAudioGain(clip, 2.0, false, null)).toBeCloseTo(0, 4);
    expect(computeExternalAudioGain(clip, 3.0, false, null)).toBeCloseTo(0.75, 4);
    expect(computeExternalAudioGain(clip, 4.0, false, null)).toBeCloseTo(1.5, 4);

    // Steady midpoint t=5.0 (local=3.0, rem=3.0) -> 1.5
    expect(computeExternalAudioGain(clip, 5.0, false, null)).toBeCloseTo(1.5, 4);

    // Fade Out: t=7.0 (rem=1.0) -> 0.5 * 1.5 = 0.75, t=8.0 (rem=0) -> 0
    expect(computeExternalAudioGain(clip, 7.0, false, null)).toBeCloseTo(0.75, 4);
    expect(computeExternalAudioGain(clip, 8.0, false, null)).toBeCloseTo(0, 4);

    // Muted clip or muted project yields 0 immediately
    expect(computeExternalAudioGain(clip, 5.0, true, null)).toBe(0);
    expect(computeExternalAudioGain(makeAudioClip({ muted: true, volume: 1.5 }), 5.0, false, null)).toBe(0);
  });

  it('avoids voice restart thrashing while adjusting volume/fade live and restarts only on seek or drift >160ms', () => {
    // Minor drift (0.04s <= 0.16s) must NOT restart voice so GainNode can ramp cleanly without clicks
    expect(shouldRestartExternalAudioVoice(3.04, 3.0, false, false, false)).toBe(false);
    // Significant drift (>0.16s), forceSeek, ended, or mediaChanged MUST restart voice
    expect(shouldRestartExternalAudioVoice(3.25, 3.0, false, false, false)).toBe(true);
    expect(shouldRestartExternalAudioVoice(3.0, 3.0, true, false, false)).toBe(true);
    expect(shouldRestartExternalAudioVoice(3.0, 3.0, false, true, false)).toBe(true);
    expect(shouldRestartExternalAudioVoice(3.0, 3.0, false, false, true)).toBe(true);
  });
});
