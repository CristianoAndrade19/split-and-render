/** A single thumbnail decoder, yielding between frames while editing playback is busy. */
export function createBackgroundMediaScheduler() {
  const busyOwners = new Set<object>();
  const waiting = new Set<() => void>();
  let tail: Promise<unknown> = Promise.resolve();

  const waitForIdle = async () => {
    while (busyOwners.size > 0) {
      await new Promise<void>((resolve) => { waiting.add(resolve); });
    }
  };

  return {
    waitForIdle,
    setBusy(owner: object, busy: boolean) {
      if (busy) busyOwners.add(owner);
      else busyOwners.delete(owner);
      if (busyOwners.size === 0) {
        const listeners = [...waiting];
        waiting.clear();
        for (const resume of listeners) resume();
      }
    },
    enqueue<T>(task: () => Promise<T>): Promise<T> {
      const result = tail.then(async () => {
        await waitForIdle();
        return task();
      });
      tail = result.catch(() => {});
      return result;
    },
  };
}

export const backgroundMediaWork = createBackgroundMediaScheduler();
