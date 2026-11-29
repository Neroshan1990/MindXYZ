import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { dismissToast, getState, setState, useStore, type MenuItem } from '../store';
import { CloseIcon } from './icons';
import { registerOverlay } from './overlays';

export function openMenu(x: number, y: number, items: MenuItem[], title?: string) {
  setState({ menu: { x, y, items, title } });
}

const closeMenu = () => setState({ menu: null });

registerOverlay({
  priority: 20,
  isOpen: () => getState().menu !== null,
  close: closeMenu,
  subscribe: (listener) =>
    useStore.subscribe((s, prev) => {
      if (s.menu !== prev.menu) listener();
    }),
});

/** Floating menu on desktop; a bottom sheet on narrow screens (see styles.css). */
export function ContextMenu() {
  const menu = useStore((s) => s.menu);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!menu || !ref.current) return setPos(null);
    const { width, height } = ref.current.getBoundingClientRect();
    setPos({
      left: Math.max(4, Math.min(menu.x, window.innerWidth - width - 4)),
      top: Math.max(4, Math.min(menu.y, window.innerHeight - height - 4)),
    });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && closeMenu();
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', closeMenu);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', closeMenu);
    };
  }, [menu]);

  if (!menu) return null;
  return (
    <div
      className="menu-backdrop"
      onPointerDown={closeMenu}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div
        ref={ref}
        className="menu"
        role="menu"
        style={pos ? { left: pos.left, top: pos.top } : { visibility: 'hidden' }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        {menu.title && <div className="menu-title">{menu.title}</div>}
        {menu.items.map((item) => (
          <button
            key={item.label}
            role="menuitem"
            className={item.danger ? 'danger' : ''}
            disabled={item.disabled}
            onClick={() => {
              closeMenu();
              item.action();
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}${t.action ? ' has-action' : ''}`}>
          <span>{t.message}</span>
          {t.action && (
            <>
              <button
                className="toast-action"
                onClick={() => {
                  dismissToast(t.id);
                  t.action?.run();
                }}
              >
                {t.action.label}
              </button>
              <button
                className="toast-close"
                aria-label="Dismiss"
                onClick={() => dismissToast(t.id)}
              >
                <CloseIcon />
              </button>
            </>
          )}
        </div>
      ))}
    </div>
  );
}
