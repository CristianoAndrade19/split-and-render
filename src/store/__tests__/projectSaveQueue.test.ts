import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProjectSaveQueue } from '../projectSaveQueue';

type Snapshot = { id: string; value: number };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => { vi.useRealTimers(); });

describe('revision-aware project saving', () => {
  it('coalesces a slider drag into the latest immutable revision', async () => {
    const write = vi.fn<(snapshot: Snapshot) => Promise<void>>().mockResolvedValue();
    const queue = createProjectSaveQueue({ write });
    for (let value = 0; value < 100; value++) queue.schedule({ id: 'a', value });
    await vi.advanceTimersByTimeAsync(650);
    expect(write.mock.calls.map(([snapshot]) => snapshot.value)).toEqual([99]);
    expect(queue.getStatus('a')).toBe('saved');
  });

  it('does not starve persistence during continuous editing', async () => {
    const write = vi.fn<(snapshot: Snapshot) => Promise<void>>().mockResolvedValue();
    const queue = createProjectSaveQueue({ write });
    for (let value = 0; value < 30; value++) {
      queue.schedule({ id: 'a', value });
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0].value).toBe(29);
  });

  it('serializes in-flight writes and never reports an old revision as saved', async () => {
    const first = deferred();
    const second = deferred();
    const onStatus = vi.fn();
    const write = vi.fn<(snapshot: Snapshot) => Promise<void>>()
      .mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const queue = createProjectSaveQueue({ write, onStatus });
    queue.schedule({ id: 'a', value: 1 });
    const flushing = queue.flush('a');
    await Promise.resolve();
    queue.schedule({ id: 'a', value: 2 });
    queue.schedule({ id: 'a', value: 3 });
    expect(write).toHaveBeenCalledTimes(1);
    first.resolve();
    await Promise.resolve();
    expect(queue.getStatus('a')).toBe('saving');
    expect(write.mock.calls.map(([snapshot]) => snapshot.value)).toEqual([1, 3]);
    second.resolve();
    expect(await flushing).toBe(true);
    expect(onStatus.mock.calls.filter(([, state]) => state === 'saved')).toEqual([['a', 'saved']]);
  });

  it('keeps independent pending saves when another project is opened', async () => {
    const write = vi.fn<(snapshot: Snapshot) => Promise<void>>().mockResolvedValue();
    const queue = createProjectSaveQueue({ write });
    queue.schedule({ id: 'a', value: 1 });
    queue.schedule({ id: 'b', value: 2 });
    await vi.advanceTimersByTimeAsync(650);
    expect(write.mock.calls.map(([snapshot]) => snapshot.id).sort()).toEqual(['a', 'b']);
  });

  it.each([1, 2, 3, 4])('drains a new edit during save completion after %i microtasks', async (microtasks) => {
    const write = vi.fn<(snapshot: Snapshot) => Promise<void>>().mockResolvedValue();
    const queue = createProjectSaveQueue({ write });
    queue.schedule({ id: 'a', value: 1 });
    const first = queue.flush('a');
    for (let i = 0; i < microtasks; i++) await Promise.resolve();
    queue.schedule({ id: 'a', value: 2 });
    const second = queue.flush('a');
    await Promise.all([first, second]);
    expect(write.mock.calls.map(([snapshot]) => snapshot.value)).toEqual([1, 2]);
    expect(queue.getStatus('a')).toBe('saved');
  });

  it('retains failed data for retry and does not loop on quota errors', async () => {
    const write = vi.fn<(snapshot: Snapshot) => Promise<void>>()
      .mockRejectedValueOnce(new Error('QuotaExceededError')).mockResolvedValue();
    const queue = createProjectSaveQueue({ write });
    queue.schedule({ id: 'a', value: 8 });
    expect(await queue.flush('a')).toBe(false);
    expect(queue.getStatus('a')).toBe('unsaved');
    await vi.advanceTimersByTimeAsync(10000);
    expect(write).toHaveBeenCalledTimes(1);
    expect(await queue.flush('a')).toBe(true);
    expect(queue.getStatus('a')).toBe('saved');
    expect(write.mock.calls.map(([snapshot]) => snapshot.value)).toEqual([8, 8]);
  });

  it('waits for active I/O and cancels newer saves before deletion', async () => {
    const first = deferred();
    const write = vi.fn<(snapshot: Snapshot) => Promise<void>>().mockReturnValue(first.promise);
    const onStatus = vi.fn();
    const queue = createProjectSaveQueue({ write, onStatus });
    queue.schedule({ id: 'a', value: 1 });
    void queue.flush('a');
    await Promise.resolve();
    queue.schedule({ id: 'a', value: 2 });
    const cancelled = queue.cancel('a');
    queue.schedule({ id: 'a', value: 3 });
    first.resolve();
    await cancelled;
    await vi.advanceTimersByTimeAsync(10000);
    expect(write).toHaveBeenCalledTimes(1);
    expect(onStatus.mock.calls.some(([, state]) => state === 'saved')).toBe(false);
  });
});
