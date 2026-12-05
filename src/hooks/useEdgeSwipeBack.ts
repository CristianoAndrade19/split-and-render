import { useEffect, useRef } from 'react';
import { resolveBackAction, useEditorStore } from '../store/useEditorStore';

const EDGE_START_MAX_PX = 42;
const TIMELINE_EDGE_MAX_PX = 20;
const TRIGGER_DRAG_PX = 68;
const MAX_VISUAL_DRAG_PX = 104;

function isInteractiveControlTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      '.cc-slider-wrap, .cc-trim-handle, .cc-reorder-grip, input, textarea, select, [data-no-edge-back="true"]',
    ),
  );
}

/**
 * Enables native-feeling iOS left-edge swipe back throughout the app via TWO complementary mechanisms:
 * 1. Single-sentinel History API (`pushState` + `popstate`) so iOS Safari's native 0px glass-edge
 *    swipe back (and Android hardware back) steps back ONE level inside the editor instead of leaving the site!
 * 2. Direct 60fps in-app left-edge touch swipe (`relX <= 36px`, rightward `dx >= 68px`) with a sleek
 *    iOS-style peeking `‹` pill driven directly via DOM ref (0 React re-renders during drag),
 *    ideal for PWA standalone mode and comfortable thumb swipes inside the screen edge.
 */
export function useEdgeSwipeBack(
  shellRef: React.RefObject<HTMLElement | null>,
  pillRef: React.RefObject<HTMLDivElement | null>,
) {
  const canGoBack = useEditorStore((s) => resolveBackAction(s) !== null);
  const canGoBackRef = useRef(canGoBack);
  canGoBackRef.current = canGoBack;

  // 1. Native iOS Safari edge-swipe & browser Back interception via single-sentinel history guard
  useEffect(() => {
    if (typeof window === 'undefined' || !window.history?.pushState) return;
    if (canGoBack && window.history.state?.ccBackGuard !== true) {
      try {
        window.history.pushState({ ccBackGuard: true }, '');
      } catch {
        // ignore in restricted iframes
      }
    }
  }, [canGoBack]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      const store = useEditorStore.getState();
      if (resolveBackAction(store) === null) return;
      const handled = store.stepBack();
      if (handled) {
        // If there are STILL deeper levels left (e.g. closed drawer -> still inside editor),
        // re-arm the single sentinel so the next native iOS swipe steps back another level!
        const stillCanGoBack = resolveBackAction(useEditorStore.getState()) !== null;
        if (stillCanGoBack && window.history.state?.ccBackGuard !== true) {
          try {
            window.history.pushState({ ccBackGuard: true }, '');
          } catch {
            // ignore
          }
        }
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // 2. Direct in-app left-edge touch swipe gesture with 60fps visual indicator
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;

    let active = false;
    let locked = false;
    let startX = 0;
    let startY = 0;
    let lastDx = 0;

    const updatePill = (dx: number, visible: boolean) => {
      const pill = pillRef.current;
      if (!pill) return;
      if (!visible) {
        pill.style.opacity = '0';
        pill.style.transform = 'translate3d(-44px, -50%, 0) scale(0.85)';
        pill.style.background = 'rgba(28, 28, 34, 0.92)';
        pill.style.borderColor = 'rgba(255, 255, 255, 0.16)';
        pill.style.color = '#ffffff';
        return;
      }
      const clamped = Math.max(0, Math.min(MAX_VISUAL_DRAG_PX, dx));
      const progress = Math.min(1, clamped / TRIGGER_DRAG_PX);
      const ready = clamped >= TRIGGER_DRAG_PX;
      const translateX = -38 + clamped * 0.52;
      const scale = 0.88 + progress * 0.16;
      pill.style.opacity = Math.min(1, 0.25 + progress * 0.75).toFixed(3);
      pill.style.transform = `translate3d(${translateX.toFixed(1)}px, -50%, 0) scale(${scale.toFixed(3)})`;
      if (ready) {
        pill.style.background = 'rgba(0, 229, 223, 0.96)';
        pill.style.borderColor = '#00E5DF';
        pill.style.color = '#000000';
      } else {
        pill.style.background = 'rgba(28, 28, 34, 0.92)';
        pill.style.borderColor = 'rgba(255, 255, 255, 0.16)';
        pill.style.color = '#ffffff';
      }
    };

    const reset = () => {
      active = false;
      locked = false;
      lastDx = 0;
      updatePill(0, false);
    };

    const onTouchStart = (e: TouchEvent) => {
      if (!canGoBackRef.current || e.touches.length !== 1) return;
      if (isInteractiveControlTarget(e.target)) return;
      const touch = e.touches[0];
      const rect = shell.getBoundingClientRect();
      const relX = touch.clientX - rect.left;
      const inTimeline =
        e.target instanceof Element && Boolean(e.target.closest('.cc-timeline-container'));
      const maxEdge = inTimeline ? TIMELINE_EDGE_MAX_PX : EDGE_START_MAX_PX;
      if (relX < 0 || relX > maxEdge) return;
      active = true;
      locked = false;
      startX = touch.clientX;
      startY = touch.clientY;
      lastDx = 0;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!active || e.touches.length !== 1) return;
      const touch = e.touches[0];
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;

      if (!locked) {
        if (dx < -8 || Math.abs(dy) > 18) {
          reset();
          return;
        }
        if (dx >= 14 && dx > Math.abs(dy) * 1.35) {
          locked = true;
        } else {
          return;
        }
      }

      if (e.cancelable) e.preventDefault();
      lastDx = dx;
      updatePill(dx, true);
    };

    const onTouchEnd = () => {
      if (!active) return;
      const shouldBack = locked && lastDx >= TRIGGER_DRAG_PX;
      reset();
      if (shouldBack) {
        useEditorStore.getState().stepBack();
        try {
          if ('vibrate' in navigator) navigator.vibrate(8);
        } catch {
          // ignore
        }
      }
    };

    shell.addEventListener('touchstart', onTouchStart, { passive: true });
    shell.addEventListener('touchmove', onTouchMove, { passive: false });
    shell.addEventListener('touchend', onTouchEnd, { passive: true });
    shell.addEventListener('touchcancel', reset, { passive: true });

    return () => {
      shell.removeEventListener('touchstart', onTouchStart);
      shell.removeEventListener('touchmove', onTouchMove);
      shell.removeEventListener('touchend', onTouchEnd);
      shell.removeEventListener('touchcancel', reset);
    };
  }, [shellRef, pillRef]);
}
