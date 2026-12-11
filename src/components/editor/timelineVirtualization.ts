export interface TimelineRenderWindow {
  start: number;
  end: number;
  refreshStart: number;
  refreshEnd: number;
  viewportWidth: number;
  pxPerSec: number;
}

/** A viewport of overscan on either side, refreshed only halfway into that buffer. */
export function resolveTimelineRenderWindow(
  previous: TimelineRenderWindow | null,
  time: number,
  viewportWidth: number,
  pxPerSec: number,
): TimelineRenderWindow {
  const width = Math.max(1, viewportWidth);
  const scale = Math.max(0.25, pxPerSec);
  if (
    previous && previous.viewportWidth === width && previous.pxPerSec === scale &&
    time >= previous.refreshStart && time <= previous.refreshEnd
  ) return previous;
  const halfViewport = width / scale / 2;
  const overscan = Math.max(256, width) / scale;
  return {
    start: time - halfViewport - overscan,
    end: time + halfViewport + overscan,
    refreshStart: time - overscan / 2,
    refreshEnd: time + overscan / 2,
    viewportWidth: width,
    pxPerSec: scale,
  };
}

export interface TimelineEntry<T> {
  item: T;
  index: number;
  start: number;
  end: number;
  lane: number;
}

interface IntervalNode<T> {
  entry: TimelineEntry<T>;
  maxEnd: number;
  left: IntervalNode<T> | null;
  right: IntervalNode<T> | null;
}

export interface TimelineLaneRange { first: number; last: number }

/** Index built when a track changes, not when playback advances. Original indices stay intact. */
export function createTimelineIntervalIndex<T extends { id: string; timelineStart: number }>(
  items: readonly T[],
  getDuration: (item: T) => number,
  laneById: Record<string, number> = {},
) {
  const byId = new Map<string, TimelineEntry<T>>();
  const lanes = new Map<number, TimelineEntry<T>[]>();
  items.forEach((item, index) => {
    const entry = {
      item, index, start: item.timelineStart,
      end: item.timelineStart + Math.max(0, getDuration(item)),
      lane: laneById[item.id] ?? 0,
    };
    byId.set(item.id, entry);
    const lane = lanes.get(entry.lane);
    if (lane) lane.push(entry);
    else lanes.set(entry.lane, [entry]);
  });
  const build = (entries: TimelineEntry<T>[], lo: number, hi: number): IntervalNode<T> | null => {
    if (lo >= hi) return null;
    const mid = (lo + hi) >>> 1;
    const left = build(entries, lo, mid);
    const right = build(entries, mid + 1, hi);
    return {
      entry: entries[mid], left, right,
      maxEnd: Math.max(entries[mid].end, left?.maxEnd ?? -Infinity, right?.maxEnd ?? -Infinity),
    };
  };
  const roots = new Map<number, IntervalNode<T> | null>();
  for (const [lane, entries] of lanes) {
    entries.sort((a, b) => a.start - b.start || a.index - b.index);
    roots.set(lane, build(entries, 0, entries.length));
  }
  return {
    query(start: number, end: number, laneRange: TimelineLaneRange, pinnedId?: string | null) {
      const found: TimelineEntry<T>[] = [];
      const visit = (node: IntervalNode<T> | null) => {
        if (!node || node.maxEnd < start) return;
        visit(node.left);
        if (node.entry.start > end) return;
        if (node.entry.end >= start) found.push(node.entry);
        visit(node.right);
      };
      for (let lane = laneRange.first; lane <= laneRange.last; lane++) {
        visit(roots.get(lane) ?? null);
      }
      const pinned = pinnedId ? byId.get(pinnedId) : undefined;
      // Pointer capture belongs to the element: keep its real node even beyond either viewport.
      if (pinned && !found.includes(pinned)) found.push(pinned);
      return found.sort((a, b) => a.index - b.index);
    },
  };
}

export function getVisibleTimelineLanes(
  trackTop: number,
  laneCount: number,
  viewportStart: number,
  viewportEnd: number,
): TimelineLaneRange {
  return {
    first: Math.max(0, Math.floor((viewportStart - trackTop - 28) / 32) + 1),
    last: Math.min(laneCount - 1, Math.floor((viewportEnd - trackTop) / 32)),
  };
}

export interface TimelineVisualCell { index: number; left: number; width: number }

/** Slice a filmstrip/waveform without allocating cells for the entire clip. */
export function getVisibleTimelineCells(
  clipLeft: number,
  clipWidth: number,
  cellCount: number,
  windowStart: number,
  windowEnd: number,
): TimelineVisualCell[] {
  if (clipWidth <= 0 || cellCount <= 0 || windowEnd < clipLeft || windowStart > clipLeft + clipWidth) {
    return [];
  }
  const cellWidth = clipWidth / cellCount;
  const first = Math.max(0, Math.floor((windowStart - clipLeft) / cellWidth));
  const last = Math.min(cellCount - 1, Math.floor((windowEnd - clipLeft) / cellWidth));
  const cells: TimelineVisualCell[] = [];
  for (let index = first; index <= last; index++) {
    cells.push({ index, left: index * cellWidth, width: cellWidth });
  }
  return cells;
}

/** Uniform reorder cards shift at most one slot; include that slot and the grabbed card. */
export function getVisibleReorderIndices(
  count: number,
  baseOffset: number,
  scrollX: number,
  stride: number,
  viewportWidth: number,
  pinnedIndex?: number,
): number[] {
  const first = Math.max(0, Math.floor((scrollX - baseOffset) / stride) - 2);
  const last = Math.min(count - 1, Math.ceil((scrollX - baseOffset + viewportWidth) / stride) + 2);
  const indices: number[] = [];
  for (let i = first; i <= last; i++) indices.push(i);
  if (pinnedIndex !== undefined && pinnedIndex >= 0 && pinnedIndex < count && !indices.includes(pinnedIndex)) {
    indices.push(pinnedIndex);
    indices.sort((a, b) => a - b);
  }
  return indices;
}
