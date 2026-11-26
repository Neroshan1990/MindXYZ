import { useRef, type MouseEvent, type PointerEvent } from 'react';

/**
 * Right-click on desktop, long-press on touch (iOS Safari never fires `contextmenu`,
 * Android Chrome does; both paths end up calling `onMenu` once). Events stop propagating,
 * so a long-press on a nested element does not also open its container's menu.
 */
export function useLongPress(onMenu: (x: number, y: number) => void, delayMs = 500) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const firedAt = useRef(0);

  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    start.current = null;
  };

  const fire = (x: number, y: number) => {
    if (Date.now() - firedAt.current < 800) return;
    firedAt.current = Date.now();
    onMenu(x, y);
  };

  return {
    handlers: {
      onPointerDown: (e: PointerEvent) => {
        if (e.pointerType !== 'touch') return;
        e.stopPropagation();
        start.current = { x: e.clientX, y: e.clientY };
        timer.current = setTimeout(() => {
          const s = start.current;
          cancel();
          if (s) {
            navigator.vibrate?.(10);
            fire(s.x, s.y);
          }
        }, delayMs);
      },
      onPointerMove: (e: PointerEvent) => {
        const s = start.current;
        if (s && Math.hypot(e.clientX - s.x, e.clientY - s.y) > 8) cancel();
      },
      onPointerUp: cancel,
      onPointerCancel: cancel,
      onContextMenu: (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        fire(e.clientX, e.clientY);
      },
    },
    /** True right after a long-press fired, so the click that follows can be ignored. */
    justFired: () => Date.now() - firedAt.current < 800,
  };
}
