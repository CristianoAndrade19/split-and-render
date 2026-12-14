/** Correct a small handoff phase error only as new media time arrives.
 * Exponential decay per RAF could subtract more time than the decoder advanced,
 * leaving the playhead stuck immediately after a cut, especially at slow speeds.
 */
export function settleCutClockOffset(offset: number, sourceAdvance: number): number {
  if (!Number.isFinite(offset)) return 0;
  const correction = Math.min(Math.abs(offset), Math.max(0, sourceAdvance) * 0.25);
  return offset - Math.sign(offset) * correction;
}

/** Keep elapsed time from a frame that crossed an internal cut. The last safe
 * source frame may precede the file's duration; EOF still ends the current clip.
 */
export function timeAtForwardCut(
  clipEnd: number, sourceTime: number, trimEnd: number, speed: number,
): number {
  const overshoot = Math.max(0, (sourceTime - trimEnd) / Math.max(0.05, speed));
  return clipEnd + Math.min(0.1, overshoot);
}

export interface PlaybackCutSample {
  from: string | null;
  to: string;
  route: 'continuous' | 'prepared' | 'cold';
  readyState: number;
  sourceErrorMs: number;
  seekAtCut: boolean;
  firstReadyMs: number | null;
  firstAdvanceMs: number | null;
}
