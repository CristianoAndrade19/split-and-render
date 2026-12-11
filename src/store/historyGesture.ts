import type { Project } from '../types/editor';

/** Groups live, autosaved edits into one undo action without replacing their first state. */
export function createProjectHistoryGesture(
  readProject: () => Project | null,
  commitSnapshot: (before: Project) => void,
) {
  let before: Project | null = null;

  const begin = () => {
    if (before) return;
    const current = readProject();
    if (current) before = structuredClone(current);
  };

  const finish = () => {
    const snapshot = before;
    before = null;
    const current = readProject();
    if (!snapshot || !current || current.id !== snapshot.id) return;
    // Store updates stamp updatedAt even when a control returns to its original value.
    if (JSON.stringify({ ...snapshot, updatedAt: 0 }) === JSON.stringify({ ...current, updatedAt: 0 })) return;
    commitSnapshot(snapshot);
  };

  return { begin, finish };
}
