import type { VolumeKeyframe } from '../../types/editor';

// Store updates replace keyframe arrays; WeakMap entries disappear with old snapshots.
const orderedVolumeKeys = new WeakMap<VolumeKeyframe[], VolumeKeyframe[]>();

export function evaluateCachedVolumeKeyframes(baseVolume: number, keys: VolumeKeyframe[] | undefined, time: number): number {
  if (!keys?.length) return baseVolume;
  let sorted = orderedVolumeKeys.get(keys);
  if (!sorted) {
    sorted = [...keys].sort((a, b) => a.time - b.time);
    orderedVolumeKeys.set(keys, sorted);
  }
  if (sorted.length === 1 || time <= sorted[0].time) return sorted[0].volume;
  const last = sorted[sorted.length - 1];
  if (time >= last.time) return last.volume;
  let lo = 1;
  let hi = sorted.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid].time < time) lo = mid + 1; else hi = mid;
  }
  const before = sorted[lo - 1];
  const after = sorted[lo];
  return before.volume + (after.volume - before.volume) * ((time - before.time) / Math.max(1e-5, after.time - before.time));
}
