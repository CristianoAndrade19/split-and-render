import type { OverlayClip, Project, TimelineClip } from '../../types/editor';
import {
  findActiveTransitionAtTime, findClipAtTime, getClipDuration, getOverlayClipDuration,
  getEffectiveAdjustmentsAtTime, resolveClipSourceTime,
  type ActiveTransitionState,
} from '../math/timelineOps';

/** Snapshot index owned by the preview; the shared math helpers remain uncached. */
export class PreparedPreviewTimeline {
  private durations: number[];
  private ordered: boolean;
  private transitions: { index: number; start: number; end: number; duration: number }[] = [];
  private lastClipTime = Number.NaN;
  private lastClip: ReturnType<typeof findClipAtTime> = null;
  private lastTransitionTime = Number.NaN;
  private lastTransition: ActiveTransitionState | null = null;
  readonly duration: number;

  constructor(readonly clips: TimelineClip[]) {
    this.durations = clips.map(getClipDuration);
    this.ordered = clips.every((clip, index) => index === 0 ||
      clip.timelineStart >= clips[index - 1].timelineStart + this.durations[index - 1]);
    this.duration = clips.length ? clips[clips.length - 1].timelineStart + this.durations[clips.length - 1] : 0;
    for (let index = 0; index < clips.length - 1; index++) {
      const tr = clips[index].transitionOut;
      if (!tr || tr.type === 'none' || tr.duration <= 0.02) continue;
      const duration = Math.min(tr.duration, this.durations[index] * 0.9, this.durations[index + 1] * 0.9);
      if (duration <= 0.04) continue;
      const cut = clips[index].timelineStart + this.durations[index];
      this.transitions.push({ index, start: cut - duration * 0.5, end: cut + duration * 0.5, duration });
    }
  }

  findClip(time: number): ReturnType<typeof findClipAtTime> {
    if (time === this.lastClipTime) return this.lastClip;
    this.lastClipTime = time;
    if (!this.ordered) return (this.lastClip = findClipAtTime(this.clips, time));
    const clamped = Math.max(0, time);
    let low = 0;
    let high = this.clips.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.clips[mid].timelineStart <= clamped) low = mid + 1;
      else high = mid;
    }
    let index = low - 1;
    if (index < 0 || clamped >= this.clips[index].timelineStart + this.durations[index]) {
      // Match the evaluator's final-frame fallback, including small EOF overshoot/gaps.
      if (!this.clips.length || !(clamped <= this.duration + 0.05)) return (this.lastClip = null);
      index = this.clips.length - 1;
      const localTime = this.durations[index];
      return (this.lastClip = { clip: this.clips[index], index, localTime,
        ...resolveClipSourceTime(this.clips[index], localTime) });
    }
    const clip = this.clips[index];
    const localTime = Math.max(0, Math.min(this.durations[index], clamped - clip.timelineStart));
    return (this.lastClip = { clip, index, localTime, ...resolveClipSourceTime(clip, localTime) });
  }

  findTransition(time: number): ActiveTransitionState | null {
    if (time === this.lastTransitionTime) return this.lastTransition;
    this.lastTransitionTime = time;
    if (!this.ordered) return (this.lastTransition = findActiveTransitionAtTime(this.clips, time));
    let low = 0;
    let high = this.transitions.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.transitions[mid].end < time) low = mid + 1;
      else high = mid;
    }
    const window = this.transitions[low];
    if (!window || !(time >= window.start && time <= window.end)) return (this.lastTransition = null);
    const outgoingClip = this.clips[window.index];
    const incomingClip = this.clips[window.index + 1];
    const outgoingLocalTime = Math.max(0, Math.min(this.durations[window.index], time - outgoingClip.timelineStart));
    const incomingLocalTime = Math.max(0, Math.min(this.durations[window.index + 1], time - incomingClip.timelineStart));
    return (this.lastTransition = { outgoingClip, incomingClip, outgoingLocalTime, incomingLocalTime,
      outgoingSourceTime: resolveClipSourceTime(outgoingClip, outgoingLocalTime).sourceTime,
      incomingSourceTime: resolveClipSourceTime(incomingClip, incomingLocalTime).sourceTime,
      transition: { ...outgoingClip.transitionOut!, duration: window.duration },
      progress: Math.max(0, Math.min(1, (time - window.start) / window.duration)) });
  }
}

type OverlayFrame = { clip: OverlayClip; localTime: number; sourceTime: number };

/** Queries only intersecting overlays while preserving their original stacking order. */
export class PreparedPreviewOverlays {
  private entries: { clip: OverlayClip; index: number; end: number; duration: number }[];
  private videos: OverlayClip[];
  private maxEnd: Float64Array;
  private leafCount = 1;
  private lastTime = Number.NaN;
  private lastActive: OverlayFrame[] = [];
  private lastWindowTime = Number.NaN;
  private lastWindow: OverlayClip[] = [];

  constructor(readonly clips: OverlayClip[]) {
    this.entries = clips.map((clip, index) => ({ clip, index,
      duration: getOverlayClipDuration(clip), end: clip.timelineStart + getOverlayClipDuration(clip),
    })).sort((a, b) => a.clip.timelineStart - b.clip.timelineStart || a.index - b.index);
    this.videos = this.entries.filter(({ clip }) => clip.kind === 'video').map(({ clip }) => clip);
    while (this.leafCount < this.entries.length) this.leafCount *= 2;
    this.maxEnd = new Float64Array(this.leafCount * 2).fill(Number.NEGATIVE_INFINITY);
    this.entries.forEach((entry, index) => { this.maxEnd[this.leafCount + index] = entry.end; });
    for (let node = this.leafCount - 1; node > 0; node--) {
      this.maxEnd[node] = Math.max(this.maxEnd[node * 2], this.maxEnd[node * 2 + 1]);
    }
  }

  activeAt(time: number): OverlayFrame[] {
    if (time === this.lastTime) return this.lastActive;
    this.lastTime = time;
    if (!Number.isFinite(time)) return (this.lastActive = []);
    const active: typeof this.entries = [];
    const visit = (node: number, low: number, high: number) => {
      if (low >= this.entries.length || this.maxEnd[node] + 1e-4 < time ||
        this.entries[low].clip.timelineStart - 1e-4 > time) return;
      if (high - low === 1) { active.push(this.entries[low]); return; }
      const middle = (low + high) >>> 1;
      visit(node * 2, low, middle);
      visit(node * 2 + 1, middle, high);
    };
    visit(1, 0, this.leafCount);
    active.sort((a, b) => a.index - b.index);
    return (this.lastActive = active.map(({ clip, duration }) => {
      const localTime = Math.max(0, Math.min(duration, time - clip.timelineStart));
      return { clip, localTime,
        sourceTime: clip.kind === 'image' ? 0 : Math.min(clip.trimEnd, clip.trimStart + localTime) };
    }));
  }

  /** Keep every active layer, plus at most two future decoders within two seconds. */
  videosForWindow(time: number): OverlayClip[] {
    if (time === this.lastWindowTime) return this.lastWindow;
    this.lastWindowTime = time;
    const selected = this.activeAt(time).filter(({ clip }) => clip.kind === 'video').map(({ clip }) => clip);
    let low = 0;
    let high = this.videos.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.videos[mid].timelineStart - 1e-4 <= time) low = mid + 1;
      else high = mid;
    }
    for (let index = low; index < Math.min(low + 2, this.videos.length); index++) {
      if (this.videos[index].timelineStart > time + 2) break;
      selected.push(this.videos[index]);
    }
    return (this.lastWindow = selected);
  }
}

export function reconcilePreviewVideoPool<T>(
  pool: Map<string, T>, selected: OverlayClip[],
  createOrUpdate: (clip: OverlayClip, existing: T | undefined) => T | undefined,
  release: (entry: T) => void,
) {
  const wanted = new Set(selected.map((clip) => clip.id));
  for (const [id, entry] of pool) {
    if (!wanted.has(id)) { release(entry); pool.delete(id); }
  }
  for (const clip of selected) {
    const entry = createOrUpdate(clip, pool.get(clip.id));
    if (entry) pool.set(clip.id, entry);
    else {
      const previous = pool.get(clip.id);
      if (previous) release(previous);
      pool.delete(clip.id);
    }
  }
}

export type EffectivePreviewAdjustments = ReturnType<typeof getEffectiveAdjustmentsAtTime>;

/** Immutable projects keep the same grade until a timed adjustment layer starts/ends. */
export class PreviewAdjustmentCache {
  private project: Project | null = null;
  private boundaries: { time: number; exclusive: boolean }[] = [];
  private entries = new Map<string, { clip: TimelineClip; value: EffectivePreviewAdjustments }>();

  get(clip: TimelineClip, project: Project, time: number): EffectivePreviewAdjustments {
    const previous = this.project;
    // Audio controls and autosave replace Project without changing its grade.
    // Retain the references used by the GPU cache across those updates.
    if (!previous || previous.id !== project.id ||
      previous.adjustmentClips !== project.adjustmentClips ||
      previous.globalAdjustments !== project.globalAdjustments || previous.globalMask !== project.globalMask ||
      previous.hasGlobalAdjustmentLayer !== project.hasGlobalAdjustmentLayer) {
      this.entries.clear();
      this.boundaries = (project.adjustmentClips || []).flatMap((layer) => [
        { time: layer.timelineStart - 1e-4, exclusive: false },
        { time: layer.timelineStart + layer.duration + 1e-4, exclusive: true },
      ]).sort((a, b) => a.time - b.time || Number(a.exclusive) - Number(b.exclusive));
    }
    this.project = project;
    // The evaluator includes both layer endpoints. Enter at >= start, leave at > end.
    let low = 0;
    let high = this.boundaries.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const edge = this.boundaries[mid];
      if (time > edge.time || (time === edge.time && !edge.exclusive)) low = mid + 1;
      else high = mid;
    }
    const key = `${clip.id}:${low}`;
    const cached = this.entries.get(key);
    if (cached?.clip === clip) return cached.value;
    const value = getEffectiveAdjustmentsAtTime(clip, project, time);
    if (this.entries.size >= 32) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, { clip, value });
    return value;
  }

  clear() {
    this.project = null;
    this.entries.clear();
    this.boundaries = [];
  }
}

/** Fast degradation, slow recovery; frame timing includes pressure outside WebGL. */
export class AdaptivePreviewQuality {
  level: 0 | 1 | 2 = 0;
  private slowFrames = 0;
  private healthyFrames = 0;
  private changedAt = Number.NEGATIVE_INFINITY;
  private renderCost = 0;
  private nominalFrameGapMs = Number.POSITIVE_INFINITY;

  observe(renderMs: number, frameGapMs: number, now: number): boolean {
    if (!Number.isFinite(renderMs) || renderMs < 0 ||
      !Number.isFinite(frameGapMs) || frameGapMs <= 0 || frameGapMs > 250) return false;
    this.nominalFrameGapMs = Math.min(this.nominalFrameGapMs, Math.max(8, frameGapMs));
    this.renderCost = this.renderCost * 0.8 + renderMs * 0.2;
    const overloaded = this.renderCost > 13 || frameGapMs > Math.max(28, this.nominalFrameGapMs * 1.7);
    const healthy = this.renderCost < 8 && frameGapMs < Math.max(23, this.nominalFrameGapMs * 1.25);
    this.slowFrames = overloaded ? this.slowFrames + 1 : Math.max(0, this.slowFrames - 1);
    this.healthyFrames = healthy ? this.healthyFrames + 1 : 0;
    if (this.level < 2 && this.slowFrames >= 6 && now - this.changedAt >= 750) {
      this.level = (this.level + 1) as 1 | 2;
      this.changedAt = now;
      this.slowFrames = 0;
      this.healthyFrames = 0;
      return true;
    }
    if (this.level > 0 && this.healthyFrames >= 90 && now - this.changedAt >= 2500) {
      this.level = (this.level - 1) as 0 | 1;
      this.changedAt = now;
      this.slowFrames = 0;
      this.healthyFrames = 0;
      return true;
    }
    return false;
  }

  get minFrameIntervalMs() {
    return this.level === 2 || this.renderCost > 24 ? 1000 / 30 : 0;
  }
}

/** CPU render cost belongs inside the frame budget, not after its interval. */
export class PreviewFramePacer {
  private lastStartedAt = Number.NEGATIVE_INFINITY;

  shouldRender(now: number, minFrameIntervalMs: number) {
    return now - this.lastStartedAt >= minFrameIntervalMs - 2;
  }

  recordDraw(renderMs: number, finishedAt: number) {
    this.lastStartedAt = finishedAt - renderMs;
  }
}

/** A texture can be reused only if both its source and decoded frame are unchanged. */
export class PreviewTextureUploadCache<TTexture, TSource> {
  private entries = new Map<TTexture, { source: TSource; frame: number | string; width: number; height: number; mode: string }>();

  matches(texture: TTexture, source: TSource, frame: number | string | undefined, width: number, height: number, mode: string) {
    if (frame === undefined) return false;
    const entry = this.entries.get(texture);
    return Boolean(entry && entry.source === source && entry.frame === frame &&
      entry.width === width && entry.height === height && entry.mode === mode);
  }

  record(texture: TTexture, source: TSource, frame: number | string | undefined, width: number, height: number, mode: string) {
    if (frame === undefined) this.entries.delete(texture);
    else this.entries.set(texture, { source, frame, width, height, mode });
  }

  clear() { this.entries.clear(); }
}

export class PreviewTimingSamples {
  private render = new Float32Array(120);
  private raf = new Float32Array(120);
  private count = 0;
  private cursor = 0;

  record(renderMs: number, frameGapMs: number) {
    if (!Number.isFinite(renderMs) || !Number.isFinite(frameGapMs)) return;
    this.render[this.cursor] = renderMs;
    this.raf[this.cursor] = frameGapMs;
    this.cursor = (this.cursor + 1) % this.render.length;
    this.count = Math.min(this.render.length, this.count + 1);
  }

  summary() {
    const render = Array.from(this.render.subarray(0, this.count)).sort((a, b) => a - b);
    const raf = Array.from(this.raf.subarray(0, this.count)).sort((a, b) => a - b);
    const percentile = (values: number[], pct: number) =>
      Number((values[Math.max(0, Math.ceil(values.length * pct) - 1)] ?? 0).toFixed(2));
    return { samples: this.count, renderCpuP50Ms: percentile(render, 0.5),
      renderCpuP95Ms: percentile(render, 0.95), rafGapP95Ms: percentile(raf, 0.95) };
  }
}
