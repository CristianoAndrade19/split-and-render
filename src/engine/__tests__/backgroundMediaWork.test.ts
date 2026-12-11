import { describe, expect, it } from 'vitest';
import { createBackgroundMediaScheduler } from '../media/backgroundMediaWork';

describe('background media scheduling', () => {
  it('uses only one decoder and continues after a task fails', async () => {
    const scheduler = createBackgroundMediaScheduler();
    let active = 0;
    let peak = 0;
    const jobs = Array.from({ length: 20 }, (_, i) => scheduler.enqueue(async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      if (i === 4) throw new Error('unreadable frame');
      return i;
    }));
    const results = await Promise.allSettled(jobs);
    expect(peak).toBe(1);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(19);
  });

  it('waits until playback and export both release their ownership', async () => {
    const scheduler = createBackgroundMediaScheduler();
    const playback = {};
    const exporting = {};
    const visited: number[] = [];
    scheduler.setBusy(playback, true);
    scheduler.setBusy(exporting, true);
    const job = scheduler.enqueue(async () => { visited.push(1); });
    await Promise.resolve();
    scheduler.setBusy(playback, false);
    await Promise.resolve();
    expect(visited).toEqual([]);
    scheduler.setBusy(exporting, false);
    await job;
    expect(visited).toEqual([1]);
  });

  it('can pause between frames without discarding completed thumbnails', async () => {
    const scheduler = createBackgroundMediaScheduler();
    const playback = {};
    const visited: number[] = [];
    let reached!: () => void;
    const firstFrame = new Promise<void>((resolve) => { reached = resolve; });
    const job = scheduler.enqueue(async () => {
      visited.push(1);
      scheduler.setBusy(playback, true);
      reached();
      await scheduler.waitForIdle();
      visited.push(2);
    });
    await firstFrame;
    expect(visited).toEqual([1]);
    scheduler.setBusy(playback, false);
    await job;
    expect(visited).toEqual([1, 2]);
  });
});
