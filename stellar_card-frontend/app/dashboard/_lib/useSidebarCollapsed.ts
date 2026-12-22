// React bindings for the collapsible sidebar (#846). The source of truth
// is the `data-sidebar` attribute on <html>, which the inline init script
// sets before first paint (see sidebarState.ts). Reading it through
// useSyncExternalStore means components agree with the CSS and React
// never reports a hydration mismatch: the server snapshot is "expanded",
// the client re-renders once after hydration if the attribute says
// otherwise, and the layout itself never moves because the width is CSS.

'use client';

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import {
  SIDEBAR_CHANGE_EVENT,
  SIDEBAR_COLLAPSED_KEY,
  applyCollapsedAttribute,
  isCollapsedAttribute,
  isSidebarToggleShortcut,
  readSidebarCollapsed,
  writeSidebarCollapsed,
} from './sidebarState';

function subscribe(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    // Another tab changed the preference: follow it.
    if (event.key === SIDEBAR_COLLAPSED_KEY || event.key === null) {
      applyCollapsedAttribute(document.documentElement, readSidebarCollapsed());
      onChange();
    }
  };
  window.addEventListener(SIDEBAR_CHANGE_EVENT, onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(SIDEBAR_CHANGE_EVENT, onChange);
    window.removeEventListener('storage', onStorage);
  };
}

const getSnapshot = () => isCollapsedAttribute(document.documentElement);
const getServerSnapshot = () => false;

/** Sets the collapsed state, persists it, and tells every subscriber. */
export function setSidebarCollapsed(collapsed: boolean): void {
  applyCollapsedAttribute(document.documentElement, collapsed);
  writeSidebarCollapsed(collapsed);
  window.dispatchEvent(new Event(SIDEBAR_CHANGE_EVENT));
}

export function toggleSidebarCollapsed(): void {
  setSidebarCollapsed(!isCollapsedAttribute(document.documentElement));
}

export function useSidebarCollapsed() {
  const collapsed = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const toggle = useCallback(() => toggleSidebarCollapsed(), []);
  return { collapsed, toggle, setCollapsed: setSidebarCollapsed };
}

/**
 * Mount exactly once (in the dashboard shell). Registers the Ctrl/Cmd+B
 * shortcut, and re-applies the stored preference if the init script did
 * not run (for example when a strict CSP blocked it), so the saved choice
 * is still honoured, just without the first-paint guarantee.
 */
export function useSidebarShortcut(): void {
  useEffect(() => {
    if (readSidebarCollapsed() !== isCollapsedAttribute(document.documentElement)) {
      applyCollapsedAttribute(document.documentElement, readSidebarCollapsed());
      window.dispatchEvent(new Event(SIDEBAR_CHANGE_EVENT));
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isSidebarToggleShortcut(event)) return;
      event.preventDefault();
      toggleSidebarCollapsed();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
