// Mobile sidebar drawer. Wraps the dashboard sidebar content in a slide-over
// panel triggered by a hamburger button in the header. Focus trap, Escape,
// scroll lock and focus restore come from useFocusTrap. The panel can also be
// dismissed by swiping left (issue #848); see mobileDrawerSwipe.ts for the rules.

'use client';

import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode, type TouchEvent } from 'react';
import { useFocusTrap } from '../dashboard/_lib/useFocusTrap';
import { clampDragOffset, lockAxis, shouldDismissSwipe } from './mobileDrawerSwipe';

interface Props {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  /** ARIA label for the drawer */
  ariaLabel?: string;
  /** Width of the drawer in pixels */
  width?: number;
}

interface TouchStart {
  x: number;
  y: number;
  t: number;
}

export function MobileDrawer({
  open,
  onClose,
  children,
  ariaLabel = 'Navigation drawer',
  width = 260,
}: Props) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const [dragX, setDragX] = useState(0);
  const [dragging, setDragging] = useState(false);
  const touchStartRef = useRef<TouchStart | null>(null);
  const axisRef = useRef<'x' | 'y' | null>(null);

  useFocusTrap({
    active: open,
    containerRef: panelRef,
    initialFocusRef: closeRef,
    onEscape: onClose,
    restoreFocus: true,
    lockScroll: true,
  });

  // Touch listeners that can call preventDefault must be non-passive. React's
  // touchmove listener is passive, so attach this one to the panel directly.
  // It stops the page scrolling sideways while the drawer is being dragged.
  useEffect(() => {
    const el = panelRef.current;
    if (!el || !open) return;
    function preventHorizontalScroll(e: globalThis.TouchEvent) {
      if (axisRef.current === 'x' && e.cancelable) e.preventDefault();
    }
    el.addEventListener('touchmove', preventHorizontalScroll, { passive: false });
    return () => el.removeEventListener('touchmove', preventHorizontalScroll);
  }, [open]);

  const handleTouchStart = useCallback(
    (e: TouchEvent<HTMLDivElement>) => {
      const touch = e.touches[0];
      if (!touch) return;
      touchStartRef.current = { x: touch.clientX, y: touch.clientY, t: Date.now() };
      axisRef.current = null;
      setDragging(true);
    },
    [],
  );

  const handleTouchMove = useCallback((e: TouchEvent<HTMLDivElement>) => {
    const start = touchStartRef.current;
    const touch = e.touches[0];
    if (!start || !touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (axisRef.current === null) axisRef.current = lockAxis(dx, dy);
    if (axisRef.current === 'x') setDragX(clampDragOffset(dx));
  }, []);

  const finishTouch = useCallback(
    (dismissAllowed: boolean) => {
      const start = touchStartRef.current;
      const wasHorizontal = axisRef.current === 'x';
      touchStartRef.current = null;
      axisRef.current = null;
      setDragging(false);
      setDragX(0);
      if (!start || !wasHorizontal || !dismissAllowed) return;
      const elapsed = Date.now() - start.t;
      // dragX was clamped to <= 0, so the distance dragged left is its negation.
      if (shouldDismissSwipe(-dragX, elapsed)) onClose();
    },
    [dragX, onClose],
  );

  const handleOverlayClick = useCallback(
    (e: MouseEvent) => {
      if (e.target === e.currentTarget) onClose();
    },
    [onClose],
  );

  const translate = open ? `translateX(${dragX}px)` : `translateX(-${width}px)`;

  return (
    <>
      {open && (
        <div
          aria-hidden="true"
          className="mobile-drawer-overlay"
          onClick={handleOverlayClick}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0, 0, 0, 0.6)',
            zIndex: 90,
            transition: 'opacity 300ms var(--ease-out)',
            opacity: open ? 1 : 0,
            backdropFilter: 'blur(2px)',
            WebkitBackdropFilter: 'blur(2px)',
          }}
        />
      )}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal={open ? 'true' : undefined}
        aria-label={ariaLabel}
        className={`mobile-drawer${open ? ' mobile-drawer--open' : ''}`}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={() => finishTouch(true)}
        onTouchCancel={() => finishTouch(false)}
        style={{
          position: 'fixed',
          top: 0,
          left: 0,
          bottom: 0,
          width,
          background: 'var(--bg)',
          borderRight: '1px solid var(--border)',
          zIndex: 91,
          transform: translate,
          // While the finger is down the panel tracks it exactly; the easing
          // applies only to the snap back or the close.
          transition: dragging ? 'none' : 'transform 300ms var(--ease-out)',
          // Horizontal drags belong to the drawer, not to the page.
          touchAction: 'pan-y',
          overflowY: 'auto',
          overscrollBehavior: 'contain',
          display: 'flex',
          flexDirection: 'column',
          visibility: open ? 'visible' : 'hidden',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0.75rem 0.5rem',
            borderBottom: '1px solid var(--border)',
            flexShrink: 0,
          }}
        >
          <span
            style={{
              fontSize: '0.68rem',
              fontWeight: 600,
              letterSpacing: '0.1em',
              textTransform: 'uppercase',
              color: 'var(--fg-dim)',
              padding: '0 0.75rem',
            }}
          >
            Navigation
          </span>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close navigation drawer"
            style={{
              width: 32,
              height: 32,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'transparent',
              border: 'none',
              borderRadius: 6,
              color: 'var(--fg-dim)',
              cursor: 'pointer',
              padding: 0,
            }}
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
              <path d="M1 1l12 12M13 1L1 13" />
            </svg>
          </button>
        </div>
        <div style={{ flex: 1, overflowY: 'auto', padding: '0.5rem 0' }}>{children}</div>
      </div>
    </>
  );
}
