import type { AudioTrackClip, MediaAsset, Project } from '../../types/editor';
import { getAudioClipDuration } from '../math/timelineOps';

/** Timeline geometry is indexed once; gain edits only replace the referenced clip objects. */
export class AudioTimelineIndex {
  private signature = '';
  private byId = new Map<string, AudioTrackClip>();
  private spans: Array<{ id: string; start: number; end: number; maxEnd: number }> = [];
  private queryVisits = 0;
  get lastQueryVisits(): number { return this.queryVisits; }
  update(clips: AudioTrackClip[]): boolean {
    this.byId = new Map(clips.map((clip) => [clip.id, clip]));
    const signature = clips.map((clip) => `${clip.id}:${clip.mediaId}:${clip.timelineStart}:${clip.trimStart}:${clip.trimEnd}`).join('|');
    if (signature === this.signature) return false;
    this.signature = signature;
    this.spans = clips.map((clip) => ({ id: clip.id, start: clip.timelineStart,
      end: clip.timelineStart + getAudioClipDuration(clip), maxEnd: 0 })).sort((a, b) => a.start - b.start);
    const indexSubtree = (lo: number, hi: number): number => {
      if (lo >= hi) return -Infinity;
      const mid = (lo + hi) >>> 1;
      const span = this.spans[mid];
      span.maxEnd = Math.max(span.end, indexSubtree(lo, mid), indexSubtree(mid + 1, hi));
      return span.maxEnd;
    };
    indexSubtree(0, this.spans.length);
    return true;
  }
  private upperBound(time: number): number {
    let lo = 0;
    let hi = this.spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.spans[mid].start <= time) lo = mid + 1; else hi = mid;
    }
    return lo;
  }
  activeAt(time: number): AudioTrackClip[] {
    const result: AudioTrackClip[] = [];
    this.queryVisits = 0;
    const visit = (lo: number, hi: number) => {
      if (lo >= hi) return;
      this.queryVisits++;
      const mid = (lo + hi) >>> 1;
      const span = this.spans[mid];
      if (span.maxEnd <= time + 0.01 || this.spans[lo].start > time + 0.02) return;
      visit(lo, mid);
      if (span.start <= time + 0.02 && span.end > time + 0.01) result.push(this.byId.get(span.id)!);
      if (span.start <= time + 0.02) visit(mid + 1, hi);
    };
    visit(0, this.spans.length);
    return result;
  }
  preloadAt(time: number, horizon = 8, upcomingLimit = 2): AudioTrackClip[] {
    const result = this.activeAt(time);
    let upcoming = 0;
    for (let i = this.upperBound(time + 0.02); i < this.spans.length && upcoming < upcomingLimit; i++) {
      const span = this.spans[i];
      if (span.start > time + horizon) break;
      result.push(this.byId.get(span.id)!);
      upcoming++;
    }
    return result;
  }
}

export function speechAnalysisSignature(project: Project, mediaMap: Record<string, MediaAsset>): string {
  return `${project.id}|${project.globalMuted}|` + project.clips.map((clip) =>
    `${clip.id}:${mediaMap[clip.mediaId]?.objectUrl}:${clip.timelineStart}:${clip.trimStart}:${clip.trimEnd}:${clip.speed}:${clip.reversed}:${clip.muted}:${clip.volume}:${JSON.stringify(clip.speedRamp)}`,
  ).join('|');
}

export function duckingSettingsSignature(project: Project): string {
  return (project.audioClips || []).filter((clip) => clip.ducking?.enabled)
    .map((clip) => `${clip.id}:${JSON.stringify(clip.ducking)}`).join('|');
}
