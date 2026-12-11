export type ProjectSaveStatus = 'saving' | 'saved' | 'unsaved';

interface SaveEntry<T> {
  pending: T | null;
  revision: number;
  status: ProjectSaveStatus;
  firstPendingAt: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  running: Promise<boolean> | null;
  cancelled: boolean;
}

/** Serializes writes per project and coalesces edits without copying project data.
 * Projects are immutable snapshots. Only the latest revision may report "saved".
 */
export function createProjectSaveQueue<T extends { id: string }>(options: {
  write: (snapshot: T) => Promise<void>;
  onStatus?: (projectId: string, status: ProjectSaveStatus) => void;
  delayMs?: number;
  maxWaitMs?: number;
}) {
  const entries = new Map<string, SaveEntry<T>>();
  const delay = options.delayMs ?? 650;
  const maxWait = options.maxWaitMs ?? 3000;

  function clearTimer(entry: SaveEntry<T>) {
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = null;
  }

  function status(id: string, entry: SaveEntry<T>, next: ProjectSaveStatus) {
    entry.status = next;
    if (!entry.cancelled) options.onStatus?.(id, next);
  }

  function flush(id: string): Promise<boolean> {
    const entry = entries.get(id);
    if (!entry || entry.cancelled) return Promise.resolve(true);
    clearTimer(entry);
    if (entry.running) {
      // A new edit can arrive after the async loop finished but before its
      // finally clears running. Chain another drain instead of losing its timer.
      return entry.running.then((saved) => (
        entry.pending && !entry.cancelled && entry.status !== 'unsaved' ? flush(id) : saved
      ));
    }
    if (!entry.pending) return Promise.resolve(entry.status === 'saved');
    // Defer the loop one microtask so running is assigned even if write throws.
    entry.running = Promise.resolve().then(async () => {
      while (entry.pending && !entry.cancelled) {
        clearTimer(entry);
        const snapshot = entry.pending;
        const revision = entry.revision;
        entry.firstPendingAt = null;
        try {
          await options.write(snapshot);
        } catch {
          if (entry.cancelled) return true;
          if (revision !== entry.revision) continue;
          status(id, entry, 'unsaved');
          return false; // Retain the latest snapshot for an explicit retry.
        }
        if (entry.cancelled) return true;
        if (revision === entry.revision) {
          entry.pending = null;
          status(id, entry, 'saved');
        }
      }
      return true;
    }).finally(() => { entry.running = null; });
    return entry.running;
  }

  function schedule(snapshot: T) {
    let entry = entries.get(snapshot.id);
    if (!entry) {
      entry = {
        pending: null, revision: 0, status: 'saved', firstPendingAt: null,
        timer: null, running: null, cancelled: false,
      };
      entries.set(snapshot.id, entry);
    }
    if (entry.cancelled) return;
    const alreadyWaiting = entry.pending !== null && entry.firstPendingAt !== null;
    entry.pending = snapshot;
    entry.revision++;
    if (!alreadyWaiting) entry.firstPendingAt = Date.now();
    status(snapshot.id, entry, 'saving');
    clearTimer(entry);
    const wait = Math.max(0, Math.min(delay, maxWait - (Date.now() - entry.firstPendingAt!)));
    entry.timer = setTimeout(() => { void flush(snapshot.id); }, wait);
  }

  return {
    schedule,
    flush,
    flushAll: () => Promise.all([...entries.keys()].map(flush)),
    getStatus: (id: string): ProjectSaveStatus => entries.get(id)?.status ?? 'saved',
    /** Drain an existing transaction before deleting a project, preventing resurrection. */
    cancel: async (id: string) => {
      const entry = entries.get(id);
      if (!entry) return;
      entry.cancelled = true;
      entry.pending = null;
      clearTimer(entry);
      await entry.running;
      // Keep a tombstone until the caller finishes its database deletion.
    },
    forget: (id: string) => { entries.delete(id); },
  };
}
