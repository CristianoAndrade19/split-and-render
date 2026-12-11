import { useEffect, useRef } from 'react';
import { createProjectHistoryGesture } from '../store/historyGesture';
import { getActiveProjectFromStore, useEditorStore } from '../store/useEditorStore';

export function useProjectHistoryGesture(scope: string) {
  const gestureRef = useRef<ReturnType<typeof createProjectHistoryGesture> | null>(null);
  if (!gestureRef.current) {
    gestureRef.current = createProjectHistoryGesture(
      () => getActiveProjectFromStore(useEditorStore.getState()),
      (before) => useEditorStore.getState().commitHistorySnapshot(before),
    );
  }
  const gesture = gestureRef.current;
  // Drawers stay mounted while hidden, so changing the editing target also ends an edit.
  useEffect(() => () => gesture.finish(), [gesture, scope]);
  return gesture;
}
