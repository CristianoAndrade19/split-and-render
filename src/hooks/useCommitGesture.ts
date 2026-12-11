import { useCallback, useEffect, useRef } from 'react';

/** Pointer cancel, lost capture, blur and unmount all keep the last live value undoable. */
export function useCommitGesture(onStart?: () => void, onEnd?: () => void) {
  const callbacks = useRef({ onStart, onEnd });
  callbacks.current = { onStart, onEnd };
  const active = useRef(false);
  const begin = useCallback(() => {
    if (active.current) return;
    active.current = true;
    callbacks.current.onStart?.();
  }, []);
  const finish = useCallback(() => {
    if (!active.current) return;
    active.current = false;
    callbacks.current.onEnd?.();
  }, []);
  useEffect(() => finish, [finish]);
  return { begin, finish, active };
}
